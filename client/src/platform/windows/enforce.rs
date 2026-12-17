//! Quitting an app and locking the device on Windows.

use std::os::windows::process::CommandExt;
use std::process::Command;
use tracing::{error, info, warn};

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

/// Force-quit every process whose executable name is `app_id`.
/// Refuses our own executable name so Watchtower can never kill itself.
pub fn quit_app(app_id: &str) -> bool {
    if app_id.trim().is_empty() || is_own_executable(app_id) {
        warn!("Refusing to terminate protected/self executable '{}'", app_id);
        return false;
    }

    let mut cmd = Command::new("taskkill");
    cmd.args(["/F", "/IM", app_id]);
    cmd.creation_flags(0x08000000);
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

/// Lock the workstation (open apps and windows stay as they are). Returns
/// true if LockWorkStation succeeded or the rundll32 fallback was started.
pub fn lock_device() -> bool {
    info!("Executing immediate Windows workstation lock (preserving open apps/windows)...");
    let api_ok = unsafe { windows::Win32::System::Shutdown::LockWorkStation().is_ok() };

    // Secondary fallback
    let fallback_ok = Command::new("rundll32.exe")
        .args(["user32.dll,LockWorkStation"])
        .spawn()
        .is_ok();

    api_ok || fallback_ok
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quit_app_refuses_own_executable_and_empty_name() {
        assert!(!quit_app(""));
        assert!(!quit_app("   "));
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
}
