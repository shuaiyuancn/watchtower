//! SYSTEM supervisor (`watchtower.exe --supervise --user-sid <SID> --config <path>`).
//!
//! Runs as SYSTEM in session 0, watches for signed-in sessions belonging to
//! `--user-sid`, and keeps exactly one managed client running as SYSTEM inside
//! each matching session. Each child is tracked by the process handle we
//! created and placed in a job object with KILL_ON_JOB_CLOSE so stopping the
//! supervisor stops its children.

use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::path::Path;
use std::thread;
use std::time::{Duration, Instant};
use tracing::{error, info, warn};
use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{
    LocalFree, HANDLE, HLOCAL, WAIT_TIMEOUT,
};
use windows::Win32::Security::Authorization::ConvertStringSidToSidW;
use windows::Win32::Security::{
    DuplicateTokenEx, EqualSid, GetTokenInformation, SecurityImpersonation, SetTokenInformation,
    TokenPrimary, TokenSessionId, TokenUser, PSID, TOKEN_ALL_ACCESS, TOKEN_DUPLICATE, TOKEN_QUERY,
    TOKEN_USER,
};
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
};
use windows::Win32::System::RemoteDesktop::{
    WTSActive, WTSConnected, WTSDisconnectSession, WTSDisconnected, WTSEnumerateSessionsW,
    WTSFreeMemory, WTSQueryUserToken, WTSShadow, WTS_CURRENT_SERVER_HANDLE, WTS_SESSION_INFOW,
};
use windows::Win32::System::Threading::{
    CreateProcessAsUserW, GetCurrentProcess, GetExitCodeProcess, OpenProcessToken, ResumeThread,
    TerminateProcess, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED,
    PROCESS_INFORMATION, STARTUPINFOW,
};

use crate::offline::{self, LockDueReason, PersistedState};

use super::foreground::is_session_locked;
use super::user_proc::{
    enable_privileges, quote_windows_arg, to_wide_null, OwnedHandle, SUPERVISOR_PRIVILEGES,
};

/// How often the supervisor checks sessions and child handles.
pub const POLL_INTERVAL: Duration = Duration::from_secs(2);

/// A child that exits sooner than this after starting counts as a rapid exit;
/// staying alive at least this long counts as healthy for fallback tracking.
pub const SHORT_RUN_THRESHOLD: Duration = Duration::from_secs(10);

/// How long a matching session can go without a client that stayed up for at
/// least `SHORT_RUN_THRESHOLD` before the supervisor enforces `state.json`
/// itself via `WTSDisconnectSession`.
pub const FALLBACK_UNHEALTHY_WINDOW: Duration = Duration::from_secs(20);

/// Minimum interval between `WTSDisconnectSession` calls for the same session.
pub const FALLBACK_DISCONNECT_COOLDOWN: Duration = Duration::from_secs(5);

/// Number of consecutive rapid exits before backoff begins.
pub const RAPID_EXIT_BACKOFF_THRESHOLD: u32 = 3;

/// Maximum delay between restart attempts.
pub const MAX_BACKOFF: Duration = Duration::from_secs(10);

// ---- Pure, unit-testable decision logic ----

/// Build the child command line: `"<exe>" --managed [--config "<path>"]`.
pub fn build_child_command_line(exe: &str, config: Option<&str>) -> String {
    match config {
        Some(cfg) if !cfg.is_empty() => {
            format!(
                "{} --managed --config {}",
                quote_windows_arg(exe),
                quote_windows_arg(cfg)
            )
        }
        _ => format!("{} --managed", quote_windows_arg(exe)),
    }
}

/// Delay before the next start attempt after `consecutive_rapid_exits` rapid
/// exits (or spawn failures) in a row. Zero for the first two exits so normal
/// kills restart immediately; ramps up to MAX_BACKOFF (10s) and never gives up.
pub fn backoff_delay(consecutive_rapid_exits: u32) -> Duration {
    if consecutive_rapid_exits < RAPID_EXIT_BACKOFF_THRESHOLD {
        Duration::ZERO
    } else {
        let shift = (consecutive_rapid_exits - RAPID_EXIT_BACKOFF_THRESHOLD).min(4);
        let secs = (4u64 << shift).min(MAX_BACKOFF.as_secs());
        Duration::from_secs(secs)
    }
}

/// Inputs for the pure supervisor fallback disconnect decision.
pub struct FallbackCheckInput<'a> {
    pub now_mono: Instant,
    pub now_utc_ms: u64,
    pub first_seen_at: Instant,
    pub last_healthy_at: Option<Instant>,
    pub last_disconnect_at: Option<Instant>,
    pub session_active: bool,
    pub session_locked: bool,
    pub state: &'a PersistedState,
}

/// True when `session` has had no client staying up for at least 10 seconds
/// during the last 20 seconds (anchored at `first_seen_at` on normal start,
/// update, or new sign-in so healthy startups never trigger it).
pub fn is_client_unhealthy(
    now_mono: Instant,
    first_seen_at: Instant,
    last_healthy_at: Option<Instant>,
) -> bool {
    let anchor = last_healthy_at.unwrap_or(first_seen_at);
    now_mono.saturating_duration_since(anchor) >= FALLBACK_UNHEALTHY_WINDOW
}

/// Pure decision for whether the supervisor should disconnect a session via
/// `WTSDisconnectSession` because its managed client cannot stay healthy and an
/// offline lock is due.
pub fn should_supervisor_disconnect(input: &FallbackCheckInput<'_>) -> Option<LockDueReason> {
    if !is_client_unhealthy(input.now_mono, input.first_seen_at, input.last_healthy_at) {
        return None;
    }
    if !input.session_active || input.session_locked {
        return None;
    }
    if let Some(last_disc) = input.last_disconnect_at {
        if input.now_mono.saturating_duration_since(last_disc) < FALLBACK_DISCONNECT_COOLDOWN {
            return None;
        }
    }
    input.state.lock_due(input.now_utc_ms)
}

struct RunningEntry<H> {
    handle: H,
    started_at: Instant,
}

struct SessionEntry<H> {
    first_seen_at: Instant,
    running: Option<RunningEntry<H>>,
    last_healthy_at: Option<Instant>,
    last_disconnect_at: Option<Instant>,
    consecutive_rapid_exits: u32,
    next_start_allowed: Option<Instant>,
}

impl<H> SessionEntry<H> {
    fn new(now: Instant) -> Self {
        Self {
            first_seen_at: now,
            running: None,
            last_healthy_at: None,
            last_disconnect_at: None,
            consecutive_rapid_exits: 0,
            next_start_allowed: None,
        }
    }
}

/// Pure reconciliation state machine tracking one child handle per matching session.
pub struct SupervisorState<H> {
    sessions: HashMap<u32, SessionEntry<H>>,
}

impl<H> Default for SupervisorState<H> {
    fn default() -> Self {
        Self {
            sessions: HashMap::new(),
        }
    }
}

impl<H> SupervisorState<H> {
    pub fn new() -> Self {
        Self::default()
    }

    /// Reconcile tracked sessions against the currently active matching
    /// `active_sessions` at `now`.
    ///
    /// - Drops handles for sessions that have ended.
    /// - Checks running handles via `is_alive`; marks clients that have stayed
    ///   up for at least `SHORT_RUN_THRESHOLD` as healthy, and drops exited
    ///   handles while updating rapid-exit backoff counters.
    /// - Returns the sorted list of session IDs that need a child started now.
    pub fn reconcile<F>(&mut self, now: Instant, active_sessions: &[u32], mut is_alive: F) -> Vec<u32>
    where
        F: FnMut(&H) -> bool,
    {
        let active_set: HashSet<u32> = active_sessions.iter().copied().collect();

        // Drop ended sessions (and their child/job handles).
        self.sessions.retain(|sid, _| active_set.contains(sid));

        let mut to_start = Vec::new();
        let mut sorted_active: Vec<u32> = active_set.into_iter().collect();
        sorted_active.sort_unstable();

        for session_id in sorted_active {
            let entry = self
                .sessions
                .entry(session_id)
                .or_insert_with(|| SessionEntry::new(now));

            if let Some(running) = entry.running.as_ref() {
                if is_alive(&running.handle) {
                    if now.saturating_duration_since(running.started_at) >= SHORT_RUN_THRESHOLD {
                        entry.last_healthy_at = Some(now);
                    }
                    continue;
                }
                let runtime = now.saturating_duration_since(running.started_at);
                entry.running = None;
                if runtime < SHORT_RUN_THRESHOLD {
                    entry.consecutive_rapid_exits = entry.consecutive_rapid_exits.saturating_add(1);
                } else {
                    entry.consecutive_rapid_exits = 0;
                }
                let delay = backoff_delay(entry.consecutive_rapid_exits);
                entry.next_start_allowed = if delay.is_zero() {
                    None
                } else {
                    Some(now + delay)
                };
            }

            let allowed = entry
                .next_start_allowed
                .map(|at| now >= at)
                .unwrap_or(true);
            if allowed {
                to_start.push(session_id);
            }
        }

        to_start
    }

    /// Record a newly spawned child handle for `session_id`.
    pub fn record_started(&mut self, session_id: u32, handle: H, now: Instant) {
        let entry = self
            .sessions
            .entry(session_id)
            .or_insert_with(|| SessionEntry::new(now));
        entry.running = Some(RunningEntry {
            handle,
            started_at: now,
        });
        entry.next_start_allowed = None;
    }

    /// Record that spawning a child for `session_id` failed; applies the same
    /// rapid-exit backoff (capped at MAX_BACKOFF) and never stops retrying.
    pub fn record_spawn_failure(&mut self, session_id: u32, now: Instant) {
        let entry = self
            .sessions
            .entry(session_id)
            .or_insert_with(|| SessionEntry::new(now));
        entry.running = None;
        entry.consecutive_rapid_exits = entry.consecutive_rapid_exits.saturating_add(1);
        let delay = backoff_delay(entry.consecutive_rapid_exits);
        entry.next_start_allowed = if delay.is_zero() {
            None
        } else {
            Some(now + delay)
        };
    }

    /// Sorted list of tracked session IDs whose client has been unhealthy long
    /// enough to require fallback checking against `state.json`.
    pub fn unhealthy_sessions(&self, now: Instant) -> Vec<u32> {
        let mut sids: Vec<u32> = self
            .sessions
            .iter()
            .filter(|(_, entry)| {
                is_client_unhealthy(now, entry.first_seen_at, entry.last_healthy_at)
            })
            .map(|(&sid, _)| sid)
            .collect();
        sids.sort_unstable();
        sids
    }

    /// Evaluate the pure fallback disconnect decision for a tracked session.
    pub fn fallback_decision(
        &self,
        session_id: u32,
        now_mono: Instant,
        now_utc_ms: u64,
        session_active: bool,
        session_locked: bool,
        persisted: &PersistedState,
    ) -> Option<LockDueReason> {
        let entry = self.sessions.get(&session_id)?;
        should_supervisor_disconnect(&FallbackCheckInput {
            now_mono,
            now_utc_ms,
            first_seen_at: entry.first_seen_at,
            last_healthy_at: entry.last_healthy_at,
            last_disconnect_at: entry.last_disconnect_at,
            session_active,
            session_locked,
            state: persisted,
        })
    }

    /// Record that the supervisor attempted `WTSDisconnectSession` for `session_id`.
    pub fn record_disconnected(&mut self, session_id: u32, now: Instant) {
        if let Some(entry) = self.sessions.get_mut(&session_id) {
            entry.last_disconnect_at = Some(now);
        }
    }

    #[cfg(test)]
    fn tracked_count(&self) -> usize {
        self.sessions.len()
    }
}

// ---- Win32 session enumeration and child process lifecycle ----

/// RAII wrapper for a `PSID` allocated by `ConvertStringSidToSidW`.
struct ParsedSid(PSID);

impl ParsedSid {
    fn parse(sid_str: &str) -> Result<Self, String> {
        let wide = to_wide_null(sid_str);
        let mut psid = PSID::default();
        unsafe {
            ConvertStringSidToSidW(PCWSTR(wide.as_ptr()), &mut psid)
                .map_err(|e| format!("Invalid SID '{}': {:?}", sid_str, e))?;
        }
        if psid.is_invalid() {
            return Err(format!("ConvertStringSidToSidW returned null for '{}'", sid_str));
        }
        Ok(Self(psid))
    }

    fn raw(&self) -> PSID {
        self.0
    }
}

impl Drop for ParsedSid {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = LocalFree(HLOCAL(self.0 .0));
            }
        }
    }
}

/// RAII wrapper for a buffer allocated by `WTSEnumerateSessionsW`.
struct WtsSessionList(*mut WTS_SESSION_INFOW);

impl Drop for WtsSessionList {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                WTSFreeMemory(self.0 as *mut c_void);
            }
        }
    }
}

/// A live managed client child tracked by its own process handle and job object.
struct ManagedChild {
    pid: u32,
    process: OwnedHandle,
    // Kept alive for the lifetime of the child; closing the job terminates the child.
    _job: OwnedHandle,
}

impl ManagedChild {
    fn is_alive(&self) -> bool {
        let wait = unsafe { WaitForSingleObject(self.process.raw(), 0) };
        if wait == WAIT_TIMEOUT {
            true
        } else {
            let mut code = 0u32;
            let got_code = unsafe { GetExitCodeProcess(self.process.raw(), &mut code).is_ok() };
            if got_code {
                warn!("Managed client PID {} exited with code {}", self.pid, code);
            } else {
                warn!("Managed client PID {} is no longer running", self.pid);
            }
            false
        }
    }
}

struct MatchedSession {
    session_id: u32,
    is_active: bool,
}

/// Enumerate WTS sessions whose logged-in user SID equals `target_sid`.
fn find_matching_sessions(target_sid: PSID) -> Vec<MatchedSession> {
    let mut matches = Vec::new();
    unsafe {
        let mut list_ptr: *mut WTS_SESSION_INFOW = std::ptr::null_mut();
        let mut count = 0u32;
        if let Err(e) =
            WTSEnumerateSessionsW(WTS_CURRENT_SERVER_HANDLE, 0, 1, &mut list_ptr, &mut count)
        {
            warn!("WTSEnumerateSessionsW failed: {:?}", e);
            return matches;
        }
        if list_ptr.is_null() || count == 0 {
            return matches;
        }
        let _guard = WtsSessionList(list_ptr);
        let slice = std::slice::from_raw_parts(list_ptr, count as usize);

        for info in slice {
            let session_id = info.SessionId;
            if session_id == 0 {
                continue;
            }
            if info.State != WTSActive
                && info.State != WTSConnected
                && info.State != WTSDisconnected
                && info.State != WTSShadow
            {
                continue;
            }
            if session_matches_sid(session_id, target_sid) {
                matches.push(MatchedSession {
                    session_id,
                    is_active: info.State == WTSActive,
                });
            }
        }
    }
    matches
}

unsafe fn session_matches_sid(session_id: u32, target_sid: PSID) -> bool {
    let mut raw_token = HANDLE::default();
    if WTSQueryUserToken(session_id, &mut raw_token).is_err() {
        return false;
    }
    let Some(token) = OwnedHandle::new(raw_token) else {
        return false;
    };

    let mut needed = 0u32;
    let _ = GetTokenInformation(token.raw(), TokenUser, None, 0, &mut needed);
    if needed == 0 {
        return false;
    }

    // u64 backing guarantees pointer alignment for TOKEN_USER.
    let mut buf = vec![0u64; (needed as usize).div_ceil(std::mem::size_of::<u64>())];
    if GetTokenInformation(
        token.raw(),
        TokenUser,
        Some(buf.as_mut_ptr() as *mut c_void),
        needed,
        &mut needed,
    )
    .is_err()
    {
        return false;
    }

    let token_user = &*(buf.as_ptr() as *const TOKEN_USER);
    EqualSid(target_sid, token_user.User.Sid).is_ok()
}

/// Create a job object that terminates the assigned child when the job handle
/// closes, while allowing any child processes spawned by the client to break
/// away so they are not tied to the supervisor's lifetime.
unsafe fn create_child_job() -> Result<OwnedHandle, String> {
    let raw_job = CreateJobObjectW(None, PCWSTR::null())
        .map_err(|e| format!("CreateJobObjectW failed: {:?}", e))?;
    let job = OwnedHandle::new(raw_job)
        .ok_or_else(|| "CreateJobObjectW returned invalid handle".to_string())?;

    let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    info.BasicLimitInformation.LimitFlags =
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;

    SetInformationJobObject(
        job.raw(),
        JobObjectExtendedLimitInformation,
        &info as *const _ as *const c_void,
        std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
    )
    .map_err(|e| format!("SetInformationJobObject failed: {:?}", e))?;

    Ok(job)
}

/// Spawn `exe --managed [--config <path>]` using the supervisor's own SYSTEM
/// token retargeted to `session_id`, assigned to a kill-on-close job object.
fn spawn_managed_child(
    exe: &Path,
    config: Option<&str>,
    session_id: u32,
) -> Result<ManagedChild, String> {
    let exe_str = exe.to_string_lossy();
    let cmd_line = build_child_command_line(&exe_str, config);
    let cwd_str = exe
        .parent()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| r"C:\ProgramData\Watchtower".to_string());

    let app_wide = to_wide_null(&exe_str);
    let mut cmd_wide = to_wide_null(&cmd_line);
    let cwd_wide = to_wide_null(&cwd_str);
    let mut desktop_wide = to_wide_null(r"winsta0\default");

    unsafe {
        let mut raw_self_token = HANDLE::default();
        OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_DUPLICATE | TOKEN_QUERY,
            &mut raw_self_token,
        )
        .map_err(|e| format!("OpenProcessToken(self) failed: {:?}", e))?;
        let self_token = OwnedHandle::new(raw_self_token)
            .ok_or_else(|| "OpenProcessToken(self) returned invalid handle".to_string())?;

        let mut raw_dup_token = HANDLE::default();
        DuplicateTokenEx(
            self_token.raw(),
            TOKEN_ALL_ACCESS,
            None,
            SecurityImpersonation,
            TokenPrimary,
            &mut raw_dup_token,
        )
        .map_err(|e| format!("DuplicateTokenEx failed: {:?}", e))?;
        let dup_token = OwnedHandle::new(raw_dup_token)
            .ok_or_else(|| "DuplicateTokenEx returned invalid handle".to_string())?;

        let sid_val = session_id;
        SetTokenInformation(
            dup_token.raw(),
            TokenSessionId,
            &sid_val as *const u32 as *const c_void,
            std::mem::size_of::<u32>() as u32,
        )
        .map_err(|e| format!("SetTokenInformation(TokenSessionId={}) failed: {:?}", session_id, e))?;

        let job = create_child_job()?;

        let startup = STARTUPINFOW {
            cb: std::mem::size_of::<STARTUPINFOW>() as u32,
            lpDesktop: PWSTR(desktop_wide.as_mut_ptr()),
            ..Default::default()
        };
        let mut proc_info = PROCESS_INFORMATION::default();

        CreateProcessAsUserW(
            dup_token.raw(),
            PCWSTR(app_wide.as_ptr()),
            PWSTR(cmd_wide.as_mut_ptr()),
            None,
            None,
            false,
            CREATE_NO_WINDOW | CREATE_SUSPENDED,
            None,
            PCWSTR(cwd_wide.as_ptr()),
            &startup,
            &mut proc_info,
        )
        .map_err(|e| format!("CreateProcessAsUserW(session {}) failed: {:?}", session_id, e))?;

        let process = OwnedHandle::new(proc_info.hProcess)
            .ok_or_else(|| "CreateProcessAsUserW returned invalid process handle".to_string())?;
        let thread = OwnedHandle::new(proc_info.hThread)
            .ok_or_else(|| "CreateProcessAsUserW returned invalid thread handle".to_string())?;

        if let Err(e) = AssignProcessToJobObject(job.raw(), process.raw()) {
            let _ = TerminateProcess(process.raw(), 1);
            return Err(format!(
                "AssignProcessToJobObject(PID {}) failed: {:?}",
                proc_info.dwProcessId, e
            ));
        }

        if ResumeThread(thread.raw()) == u32::MAX {
            let _ = TerminateProcess(process.raw(), 1);
            return Err(format!(
                "ResumeThread(PID {}) failed",
                proc_info.dwProcessId
            ));
        }

        Ok(ManagedChild {
            pid: proc_info.dwProcessId,
            process,
            _job: job,
        })
    }
}

/// Entry point for `--supervise --user-sid <SID> [--config <path>]`.
pub fn run_supervisor(user_sid: &str, config: Option<&str>) -> Result<(), String> {
    let parsed_sid = ParsedSid::parse(user_sid)?;
    let exe_path = std::env::current_exe()
        .map_err(|e| format!("Failed to resolve current executable path: {}", e))?;

    enable_privileges(SUPERVISOR_PRIVILEGES);

    info!(
        "Watchtower supervisor started for SID {} (exe={}, config={})",
        user_sid,
        exe_path.display(),
        config.unwrap_or("<default>")
    );

    let state_path = offline::resolve_state_path(config);
    let mut state: SupervisorState<ManagedChild> = SupervisorState::new();

    loop {
        let now = Instant::now();
        let matched = find_matching_sessions(parsed_sid.raw());
        let matched_ids: Vec<u32> = matched.iter().map(|s| s.session_id).collect();
        let to_start = state.reconcile(now, &matched_ids, |child| child.is_alive());

        for session_id in to_start {
            match spawn_managed_child(&exe_path, config, session_id) {
                Ok(child) => {
                    info!(
                        "Started managed Watchtower client PID {} in session {}",
                        child.pid, session_id
                    );
                    state.record_started(session_id, child, now);
                }
                Err(e) => {
                    error!(
                        "Failed to start managed client in session {}: {}",
                        session_id, e
                    );
                    state.record_spawn_failure(session_id, now);
                }
            }
        }

        let unhealthy = state.unhealthy_sessions(now);
        if !unhealthy.is_empty() {
            let persisted = offline::load_state_file(&state_path);
            let now_ms = offline::now_utc_ms();
            let active_by_sid: HashMap<u32, bool> = matched
                .iter()
                .map(|s| (s.session_id, s.is_active))
                .collect();

            for session_id in unhealthy {
                let is_active = active_by_sid.get(&session_id).copied().unwrap_or(false);
                let is_locked = if is_active {
                    is_session_locked(session_id)
                } else {
                    false
                };
                if let Some(reason) = state.fallback_decision(
                    session_id,
                    now,
                    now_ms,
                    is_active,
                    is_locked,
                    &persisted,
                ) {
                    warn!(
                        "Supervisor fallback: session {} has had no healthy client for {:?} and lock is due ({:?}); disconnecting session via WTSDisconnectSession.",
                        session_id, FALLBACK_UNHEALTHY_WINDOW, reason
                    );
                    unsafe {
                        if let Err(e) =
                            WTSDisconnectSession(WTS_CURRENT_SERVER_HANDLE, session_id, false)
                        {
                            error!(
                                "Supervisor WTSDisconnectSession(session {}) failed: {:?}",
                                session_id, e
                            );
                        }
                    }
                    state.record_disconnected(session_id, now);
                }
            }
        }

        thread::sleep(POLL_INTERVAL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::rc::Rc;

    #[derive(Clone)]
    struct MockChild {
        alive: Rc<Cell<bool>>,
        dropped: Rc<Cell<bool>>,
    }

    impl MockChild {
        fn new() -> (Self, Rc<Cell<bool>>, Rc<Cell<bool>>) {
            let alive = Rc::new(Cell::new(true));
            let dropped = Rc::new(Cell::new(false));
            (
                Self {
                    alive: Rc::clone(&alive),
                    dropped: Rc::clone(&dropped),
                },
                alive,
                dropped,
            )
        }
    }

    impl Drop for MockChild {
        fn drop(&mut self) {
            self.dropped.set(true);
        }
    }

    #[test]
    fn build_child_command_line_quotes_exe_and_config() {
        assert_eq!(
            build_child_command_line(
                r"C:\ProgramData\Watchtower\watchtower.exe",
                Some(r"C:\ProgramData\Watchtower\config.json")
            ),
            r#""C:\ProgramData\Watchtower\watchtower.exe" --managed --config "C:\ProgramData\Watchtower\config.json""#
        );
        assert_eq!(
            build_child_command_line(
                r"C:\Program Files\Watch Tower\watchtower.exe",
                Some(r"C:\My Configs\kid's pc\config.json")
            ),
            r#""C:\Program Files\Watch Tower\watchtower.exe" --managed --config "C:\My Configs\kid's pc\config.json""#
        );
        assert_eq!(
            build_child_command_line(r"C:\ProgramData\Watchtower\watchtower.exe", None),
            r#""C:\ProgramData\Watchtower\watchtower.exe" --managed"#
        );
        assert_eq!(
            build_child_command_line(r"C:\ProgramData\Watchtower\watchtower.exe", Some("")),
            r#""C:\ProgramData\Watchtower\watchtower.exe" --managed"#
        );
    }

    #[test]
    fn backoff_delay_starts_after_three_rapid_exits_and_caps_at_ten_seconds() {
        assert_eq!(backoff_delay(0), Duration::ZERO);
        assert_eq!(backoff_delay(1), Duration::ZERO);
        assert_eq!(backoff_delay(2), Duration::ZERO);
        assert_eq!(backoff_delay(3), Duration::from_secs(4));
        assert_eq!(backoff_delay(4), Duration::from_secs(8));
        assert_eq!(backoff_delay(5), Duration::from_secs(10));
        assert_eq!(backoff_delay(50), Duration::from_secs(10));
    }

    #[test]
    fn reconcile_starts_one_child_per_matching_session_and_drops_ended_sessions() {
        let t0 = Instant::now();
        let mut state: SupervisorState<MockChild> = SupervisorState::new();

        // Session 1 and 2 appear.
        assert_eq!(state.reconcile(t0, &[2, 1], |c| c.alive.get()), vec![1, 2]);
        let (c1, _a1, d1) = MockChild::new();
        let (c2, _a2, d2) = MockChild::new();
        state.record_started(1, c1, t0);
        state.record_started(2, c2, t0);
        assert_eq!(state.tracked_count(), 2);

        // Both alive -> nothing to start.
        assert!(state
            .reconcile(t0 + Duration::from_secs(2), &[1, 2], |c| c.alive.get())
            .is_empty());

        // Session 2 ends -> handle dropped immediately.
        assert!(state
            .reconcile(t0 + Duration::from_secs(4), &[1], |c| c.alive.get())
            .is_empty());
        assert_eq!(state.tracked_count(), 1);
        assert!(!d1.get());
        assert!(d2.get());
    }

    #[test]
    fn rapid_exits_back_off_and_never_stop_trying_then_reset_after_healthy_run() {
        let t0 = Instant::now();
        let mut state: SupervisorState<MockChild> = SupervisorState::new();

        // Initial start at t=0.
        assert_eq!(state.reconcile(t0, &[1], |c| c.alive.get()), vec![1]);
        let (c, alive, _) = MockChild::new();
        state.record_started(1, c, t0);

        // Rapid exit #1 at t=2s -> immediate restart (delay 0).
        alive.set(false);
        assert_eq!(
            state.reconcile(t0 + Duration::from_secs(2), &[1], |c| c.alive.get()),
            vec![1]
        );
        let (c, alive, _) = MockChild::new();
        state.record_started(1, c, t0 + Duration::from_secs(2));

        // Rapid exit #2 at t=4s -> immediate restart (delay 0).
        alive.set(false);
        assert_eq!(
            state.reconcile(t0 + Duration::from_secs(4), &[1], |c| c.alive.get()),
            vec![1]
        );
        let (c, alive, _) = MockChild::new();
        state.record_started(1, c, t0 + Duration::from_secs(4));

        // Rapid exit #3 at t=6s -> 4s backoff (next allowed at t=10s).
        alive.set(false);
        assert!(state
            .reconcile(t0 + Duration::from_secs(6), &[1], |c| c.alive.get())
            .is_empty());
        assert!(state
            .reconcile(t0 + Duration::from_secs(8), &[1], |c| c.alive.get())
            .is_empty());
        assert_eq!(
            state.reconcile(t0 + Duration::from_secs(10), &[1], |c| c.alive.get()),
            vec![1]
        );
        let (c, alive, _) = MockChild::new();
        state.record_started(1, c, t0 + Duration::from_secs(10));

        // Rapid exit #4 at t=12s -> 8s backoff (next allowed at t=20s).
        alive.set(false);
        assert!(state
            .reconcile(t0 + Duration::from_secs(12), &[1], |c| c.alive.get())
            .is_empty());
        assert!(state
            .reconcile(t0 + Duration::from_secs(18), &[1], |c| c.alive.get())
            .is_empty());
        assert_eq!(
            state.reconcile(t0 + Duration::from_secs(20), &[1], |c| c.alive.get()),
            vec![1]
        );
        let (c, alive, _) = MockChild::new();
        state.record_started(1, c, t0 + Duration::from_secs(20));

        // Rapid exit #5 at t=22s -> capped at 10s backoff (next allowed at t=32s).
        alive.set(false);
        assert!(state
            .reconcile(t0 + Duration::from_secs(22), &[1], |c| c.alive.get())
            .is_empty());
        assert!(state
            .reconcile(t0 + Duration::from_secs(30), &[1], |c| c.alive.get())
            .is_empty());
        assert_eq!(
            state.reconcile(t0 + Duration::from_secs(32), &[1], |c| c.alive.get()),
            vec![1]
        );
        let (c, alive, _) = MockChild::new();
        state.record_started(1, c, t0 + Duration::from_secs(32));

        // Runs healthy for 15s, then exits at t=47s -> backoff resets to 0!
        alive.set(false);
        assert_eq!(
            state.reconcile(t0 + Duration::from_secs(47), &[1], |c| c.alive.get()),
            vec![1]
        );
    }

    #[test]
    fn spawn_failures_back_off_and_retry() {
        let t0 = Instant::now();
        let mut state: SupervisorState<MockChild> = SupervisorState::new();

        for i in 0..3 {
            let t = t0 + Duration::from_secs(i * 2);
            assert_eq!(state.reconcile(t, &[1], |c| c.alive.get()), vec![1]);
            state.record_spawn_failure(1, t);
        }
        // After 3rd failure at t=4s, backed off for 4s (until t=8s).
        assert!(state
            .reconcile(t0 + Duration::from_secs(6), &[1], |c| c.alive.get())
            .is_empty());
        assert_eq!(
            state.reconcile(t0 + Duration::from_secs(8), &[1], |c| c.alive.get()),
            vec![1]
        );
    }

    fn curfew_state(now_utc_ms: u64) -> PersistedState {
        use crate::offline::{OfflineCurfewWindow, OfflinePolicy};
        PersistedState {
            policy: Some(OfflinePolicy {
                generated_at: now_utc_ms.saturating_sub(1_000),
                expires_at: now_utc_ms + 60_000,
                locked: None,
                curfews: vec![OfflineCurfewWindow {
                    from: now_utc_ms.saturating_sub(1_000),
                    until: now_utc_ms + 60_000,
                }],
                days: vec![],
            }),
            ..Default::default()
        }
    }

    #[test]
    fn fallback_never_triggers_on_normal_start_or_update_when_client_stays_up() {
        let t0 = Instant::now();
        let utc = 1_800_000_000_000;
        let persisted = curfew_state(utc);
        let mut state: SupervisorState<MockChild> = SupervisorState::new();

        // New sign-in / supervisor start at t=0; client starts and stays alive.
        assert_eq!(state.reconcile(t0, &[1], |c| c.alive.get()), vec![1]);
        let (c, alive, _) = MockChild::new();
        state.record_started(1, c, t0);

        for s in (2..=40).step_by(2) {
            let t = t0 + Duration::from_secs(s);
            assert!(state.reconcile(t, &[1], |c| c.alive.get()).is_empty());
            assert!(
                state.unhealthy_sessions(t).is_empty(),
                "healthy client must never be flagged unhealthy at t={}s",
                s
            );
            assert_eq!(
                state.fallback_decision(1, t, utc, true, false, &persisted),
                None
            );
        }

        // Simulate a single update restart at t=42s: replacement stays up -> still never triggers.
        alive.set(false);
        let t_restart = t0 + Duration::from_secs(42);
        assert_eq!(state.reconcile(t_restart, &[1], |c| c.alive.get()), vec![1]);
        let (c2, _alive2, _) = MockChild::new();
        state.record_started(1, c2, t_restart);

        for s in (44..=70).step_by(2) {
            let t = t0 + Duration::from_secs(s);
            assert!(state.reconcile(t, &[1], |c| c.alive.get()).is_empty());
            assert_eq!(
                state.fallback_decision(1, t, utc, true, false, &persisted),
                None,
                "normal restart must not trigger fallback at t={}s",
                s
            );
        }
    }

    #[test]
    fn fallback_disconnects_after_20s_without_healthy_client_rate_limited_and_guarded() {
        let t0 = Instant::now();
        let utc = 1_800_000_000_000;
        let persisted = curfew_state(utc);
        let empty = PersistedState::default();
        let mut state: SupervisorState<MockChild> = SupervisorState::new();

        // Client keeps failing to spawn from t=0..18s -> still within 20s startup grace.
        for s in (0..20).step_by(2) {
            let t = t0 + Duration::from_secs(s);
            let starts = state.reconcile(t, &[1], |c| c.alive.get());
            if starts.contains(&1) {
                state.record_spawn_failure(1, t);
            }
            assert!(state.unhealthy_sessions(t).is_empty());
            assert_eq!(
                state.fallback_decision(1, t, utc, true, false, &persisted),
                None
            );
        }

        // At t=20s: 20s without a 10s-healthy client -> triggers when active, unlocked, and lock due.
        let t20 = t0 + Duration::from_secs(20);
        let _ = state.reconcile(t20, &[1], |c| c.alive.get());
        assert_eq!(state.unhealthy_sessions(t20), vec![1]);

        // Inactive or already locked or no lock due -> None.
        assert_eq!(
            state.fallback_decision(1, t20, utc, false, false, &persisted),
            None
        );
        assert_eq!(
            state.fallback_decision(1, t20, utc, true, true, &persisted),
            None
        );
        assert_eq!(
            state.fallback_decision(1, t20, utc, true, false, &empty),
            None
        );

        // Active + unlocked + lock due -> BedtimeCurfew!
        assert_eq!(
            state.fallback_decision(1, t20, utc, true, false, &persisted),
            Some(LockDueReason::BedtimeCurfew)
        );
        state.record_disconnected(1, t20);

        // Cooldown: suppressed for < 5s, allowed again at +5s.
        assert_eq!(
            state.fallback_decision(1, t0 + Duration::from_secs(24), utc, true, false, &persisted),
            None
        );
        assert_eq!(
            state.fallback_decision(1, t0 + Duration::from_secs(25), utc, true, false, &persisted),
            Some(LockDueReason::BedtimeCurfew)
        );

        // Recovery: a new client starts at t=26s and stays up for 10s (until t=36s) -> fallback stops.
        let (c, _alive, _) = MockChild::new();
        state.record_started(1, c, t0 + Duration::from_secs(26));
        // At t=34s (only 8s uptime), still unhealthy.
        let _ = state.reconcile(t0 + Duration::from_secs(34), &[1], |c| c.alive.get());
        assert_eq!(state.unhealthy_sessions(t0 + Duration::from_secs(34)), vec![1]);
        // At t=36s (10s uptime), becomes healthy and fallback clears!
        let _ = state.reconcile(t0 + Duration::from_secs(36), &[1], |c| c.alive.get());
        assert!(state.unhealthy_sessions(t0 + Duration::from_secs(36)).is_empty());
        assert_eq!(
            state.fallback_decision(1, t0 + Duration::from_secs(36), utc, true, false, &persisted),
            None
        );
    }

    #[test]
    fn fallback_triggers_when_previously_healthy_client_enters_short_crash_loop() {
        let t0 = Instant::now();
        let utc = 1_800_000_000_000;
        let persisted = curfew_state(utc);
        let mut state: SupervisorState<MockChild> = SupervisorState::new();

        // Healthy run up to t=12s (last_healthy_at = 12s).
        assert_eq!(state.reconcile(t0, &[1], |c| c.alive.get()), vec![1]);
        let (c, alive, _) = MockChild::new();
        state.record_started(1, c, t0);
        assert!(state
            .reconcile(t0 + Duration::from_secs(12), &[1], |c| c.alive.get())
            .is_empty());

        // Dies at t=14s, then every restarted child dies after 4s (< 10s).
        alive.set(false);
        let mut cur_alive = alive;
        for s in (14..=32).step_by(2) {
            let t = t0 + Duration::from_secs(s);
            let starts = state.reconcile(t, &[1], |c| c.alive.get());
            if starts.contains(&1) {
                let (nc, na, _) = MockChild::new();
                state.record_started(1, nc, t);
                cur_alive = na;
            }
            if s % 4 == 0 {
                cur_alive.set(false);
            }
            if s < 32 {
                assert_eq!(
                    state.fallback_decision(1, t, utc, true, false, &persisted),
                    None,
                    "should not trigger before 20s since last healthy at t={}s",
                    s
                );
            }
        }
        // At t=32s (12s + 20s): triggers!
        assert_eq!(
            state.fallback_decision(1, t0 + Duration::from_secs(32), utc, true, false, &persisted),
            Some(LockDueReason::BedtimeCurfew)
        );
    }
}
