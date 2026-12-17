//! Quitting an app and locking the device on Windows.
//!
//! In `--managed` mode (running as SYSTEM in the child's session):
//! - Child processes (`taskkill.exe`, `rundll32.exe`) are strictly launched
//!   under the session user's token via `CreateProcessAsUserW` using absolute
//!   System32 paths, never as SYSTEM.
//! - `lock_device` tries `LockWorkStation` (and user-token `rundll32.exe`),
//!   and schedules a non-piling 2-second check that calls
//!   `WTSDisconnectSession` if the session is still unlocked.

use std::os::windows::process::CommandExt;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::Duration;
use tracing::{error, info, warn};
use windows::Win32::System::RemoteDesktop::{
    WTSDisconnectSession, WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION,
};

use super::foreground::is_locked;
use super::is_managed_mode;
use super::user_proc::{spawn_as_session_user, system32_exe};

const CREATE_NO_WINDOW: u32 = 0x08000000;
const TASKKILL_WAIT_MS: u32 = 5_000;
const DISCONNECT_FALLBACK_DELAY: Duration = Duration::from_secs(2);

static DISCONNECT_SCHEDULER: DisconnectScheduler = DisconnectScheduler::new();

/// Ensures at most one delayed lock-check thread is in flight at a time so
/// repeated lock requests every 3 seconds never pile up threads or timers.
struct DisconnectScheduler {
    pending: AtomicBool,
}

impl DisconnectScheduler {
    const fn new() -> Self {
        Self {
            pending: AtomicBool::new(false),
        }
    }

    /// Schedule one delayed check. Returns `true` if a new check was started,
    /// or `false` if one is already pending.
    fn schedule<L, D>(&'static self, delay: Duration, check_locked: L, disconnect: D) -> bool
    where
        L: FnOnce() -> bool + Send + 'static,
        D: FnOnce() + Send + 'static,
    {
        if self
            .pending
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return false;
        }

        thread::spawn(move || {
            struct ClearOnDrop(&'static AtomicBool);
            impl Drop for ClearOnDrop {
                fn drop(&mut self) {
                    self.0.store(false, Ordering::SeqCst);
                }
            }
            let _guard = ClearOnDrop(&self.pending);

            thread::sleep(delay);
            if !check_locked() {
                disconnect();
            }
        });
        true
    }
}

fn is_own_executable(app_id: &str) -> bool {
    let target = app_id.trim();
    if target.is_empty() {
        return false;
    }
    std::env::current_exe()
        .ok()
        .and_then(|p| p.file_name().map(|f| f.to_string_lossy().into_owned()))
        .map(|own| own.eq_ignore_ascii_case(target))
        .unwrap_or(false)
}

/// Validate an app identifier before passing it to `taskkill /IM`.
/// Rejects empty strings, wildcards (`*`, `?`), path separators, control
/// characters, and our own executable name.
fn is_valid_kill_target(app_id: &str) -> bool {
    let target = app_id.trim();
    if target.is_empty() || is_own_executable(target) {
        return false;
    }
    if target.starts_with('/') || target.starts_with('-') {
        return false;
    }
    !target
        .chars()
        .any(|c| (c as u32) < 0x20 || matches!(c, '\\' | '/' | '*' | '?'))
}

/// Force-quit every process whose executable name is `app_id`.
/// Refuses our own executable name and invalid/wildcard names so Watchtower
/// can never kill itself or unintended processes.
pub fn quit_app(app_id: &str) -> bool {
    if !is_valid_kill_target(app_id) {
        warn!("Refusing to terminate protected/invalid executable '{}'", app_id);
        return false;
    }

    let taskkill_exe = system32_exe("taskkill.exe");

    if is_managed_mode() {
        // Strictly run under the interactive session user's token; never as SYSTEM.
        match spawn_as_session_user(&taskkill_exe, &["/F", "/IM", app_id], Some(TASKKILL_WAIT_MS)) {
            Ok(Some(0)) => {
                info!("Terminated {} via user-token taskkill /IM", app_id);
                true
            }
            Ok(Some(code)) => {
                warn!("taskkill /IM {} exited with code {}", app_id, code);
                false
            }
            Ok(None) => {
                warn!("taskkill /IM {} did not finish within {}ms", app_id, TASKKILL_WAIT_MS);
                false
            }
            Err(e) => {
                warn!("Skipping taskkill for {} in managed mode (user token unavailable): {}", app_id, e);
                false
            }
        }
    } else {
        let mut cmd = Command::new(&taskkill_exe);
        cmd.args(["/F", "/IM", app_id]);
        cmd.creation_flags(CREATE_NO_WINDOW);
        let status = cmd.output();

        match status {
            Ok(output) if output.status.success() => {
                info!("Terminated {} via taskkill /IM", app_id);
                true
            }
            _ => {
                error!("Failed to terminate process by name {}", app_id);
                false
            }
        }
    }
}

fn disconnect_current_session() {
    warn!("Session still unlocked ~2s after lock request; disconnecting session via WTSDisconnectSession.");
    unsafe {
        if let Err(e) =
            WTSDisconnectSession(WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION, false)
        {
            error!("WTSDisconnectSession failed: {:?}", e);
        }
    }
}

/// Lock the workstation (open apps and windows stay as they are). Returns
/// true if LockWorkStation succeeded or a fallback lock action was started.
pub fn lock_device() -> bool {
    info!("Executing immediate Windows workstation lock (preserving open apps/windows)...");

    if is_managed_mode() {
        if is_locked() {
            return true;
        }

        let api_ok = unsafe { windows::Win32::System::Shutdown::LockWorkStation().is_ok() };

        // Secondary fallback under the interactive session user's token (never SYSTEM).
        let rundll_exe = system32_exe("rundll32.exe");
        let fallback_ok = match spawn_as_session_user(
            &rundll_exe,
            &["user32.dll,LockWorkStation"],
            None,
        ) {
            Ok(_) => true,
            Err(e) => {
                warn!("Skipping rundll32 lock fallback in managed mode (user token unavailable): {}", e);
                false
            }
        };

        // If the session is still unlocked ~2 seconds later, disconnect it
        // without blocking the async loop or piling up threads.
        let scheduled = DISCONNECT_SCHEDULER.schedule(
            DISCONNECT_FALLBACK_DELAY,
            is_locked,
            disconnect_current_session,
        );

        return api_ok || fallback_ok || scheduled;
    }

    let api_ok = unsafe { windows::Win32::System::Shutdown::LockWorkStation().is_ok() };

    // Secondary fallback (non-managed mode)
    let fallback_ok = Command::new(system32_exe("rundll32.exe"))
        .args(["user32.dll,LockWorkStation"])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .is_ok();

    api_ok || fallback_ok
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use std::sync::Arc;

    #[test]
    fn quit_app_refuses_own_executable_empty_wildcards_and_paths() {
        assert!(!is_valid_kill_target(""));
        assert!(!is_valid_kill_target("   "));
        assert!(!is_valid_kill_target("*"));
        assert!(!is_valid_kill_target("*.exe"));
        assert!(!is_valid_kill_target("foo?.exe"));
        assert!(!is_valid_kill_target(r"..\cmd.exe"));
        assert!(!is_valid_kill_target("a/b.exe"));
        assert!(!is_valid_kill_target("/PID"));
        assert!(!is_valid_kill_target("-PID"));
        assert!(!is_valid_kill_target("bad\0name.exe"));
        assert!(is_valid_kill_target("chrome.exe"));
        assert!(is_valid_kill_target("My Game.exe"));

        assert!(!quit_app(""));
        assert!(!quit_app("   "));
        assert!(!quit_app("*"));
        let own = std::env::current_exe()
            .unwrap()
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert!(is_own_executable(&own));
        assert!(is_own_executable(&own.to_uppercase()));
        assert!(!quit_app(&own));
    }

    #[test]
    fn disconnect_scheduler_does_not_pile_up_and_skips_when_locked() {
        static SCHED_UNLOCKED: DisconnectScheduler = DisconnectScheduler::new();
        static SCHED_LOCKED: DisconnectScheduler = DisconnectScheduler::new();

        let calls = Arc::new(AtomicUsize::new(0));
        let mut started = 0usize;
        for _ in 0..10 {
            let c = Arc::clone(&calls);
            if SCHED_UNLOCKED.schedule(
                Duration::from_millis(40),
                || false,
                move || {
                    c.fetch_add(1, Ordering::SeqCst);
                },
            ) {
                started += 1;
            }
        }
        assert_eq!(started, 1, "burst should only schedule a single check");
        thread::sleep(Duration::from_millis(120));
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Once finished, a subsequent call can schedule again.
        let c = Arc::clone(&calls);
        assert!(SCHED_UNLOCKED.schedule(
            Duration::from_millis(20),
            || false,
            move || {
                c.fetch_add(1, Ordering::SeqCst);
            },
        ));
        thread::sleep(Duration::from_millis(80));
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        // When already locked at check time, disconnect callback is not called.
        let locked_calls = Arc::new(AtomicUsize::new(0));
        let lc = Arc::clone(&locked_calls);
        assert!(SCHED_LOCKED.schedule(
            Duration::from_millis(20),
            || true,
            move || {
                lc.fetch_add(1, Ordering::SeqCst);
            },
        ));
        thread::sleep(Duration::from_millis(80));
        assert_eq!(locked_calls.load(Ordering::SeqCst), 0);
    }
}
