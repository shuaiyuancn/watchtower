//! Win32 helpers shared by the supervisor and managed client: RAII handles,
//! privilege enabling, Windows command-line quoting, absolute System32 paths,
//! and spawning child processes under the interactive session user's token.

use std::ffi::c_void;
use std::path::{Path, PathBuf};
use tracing::warn;
use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_NOT_ALL_ASSIGNED, HANDLE, LUID, WAIT_OBJECT_0,
};
use windows::Win32::Security::{
    AdjustTokenPrivileges, LookupPrivilegeValueW, LUID_AND_ATTRIBUTES, SE_PRIVILEGE_ENABLED,
    TOKEN_ADJUST_PRIVILEGES, TOKEN_PRIVILEGES, TOKEN_QUERY,
};
use windows::Win32::System::Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock};
use windows::Win32::System::RemoteDesktop::{ProcessIdToSessionId, WTSQueryUserToken};
use windows::Win32::System::SystemInformation::GetSystemDirectoryW;
use windows::Win32::System::Threading::{
    CreateProcessAsUserW, GetCurrentProcess, GetCurrentProcessId, GetExitCodeProcess,
    OpenProcessToken, WaitForSingleObject, CREATE_NO_WINDOW,
    CREATE_UNICODE_ENVIRONMENT, PROCESS_INFORMATION, STARTUPINFOW,
};

/// Privileges needed by SYSTEM processes that query session tokens and launch
/// processes across sessions or under another user's token.
pub const SUPERVISOR_PRIVILEGES: &[&str] = &[
    "SeTcbPrivilege",
    "SeAssignPrimaryTokenPrivilege",
    "SeIncreaseQuotaPrivilege",
];

/// RAII wrapper that closes a Win32 `HANDLE` on drop.
pub struct OwnedHandle(HANDLE);

impl OwnedHandle {
    pub fn new(handle: HANDLE) -> Option<Self> {
        if handle.is_invalid() {
            None
        } else {
            Some(Self(handle))
        }
    }

    pub fn raw(&self) -> HANDLE {
        self.0
    }
}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

/// RAII wrapper for an environment block allocated by `CreateEnvironmentBlock`.
struct EnvBlockGuard(*mut c_void);

impl Drop for EnvBlockGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _ = DestroyEnvironmentBlock(self.0);
            }
        }
    }
}

/// Encode a Rust string as a NUL-terminated UTF-16 buffer.
pub fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Quote a single argument according to Windows `CommandLineToArgvW` rules.
/// Always wraps in double quotes so empty strings, spaces, and tabs are safe.
pub fn quote_windows_arg(arg: &str) -> String {
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        match ch {
            '\\' => {
                backslashes += 1;
            }
            '"' => {
                for _ in 0..(backslashes * 2 + 1) {
                    out.push('\\');
                }
                out.push('"');
                backslashes = 0;
            }
            _ => {
                for _ in 0..backslashes {
                    out.push('\\');
                }
                backslashes = 0;
                out.push(ch);
            }
        }
    }
    // Trailing backslashes immediately precede the closing quote and must be doubled.
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

/// Quote `arg` for Windows `CommandLineToArgvW` only when necessary (empty or
/// containing characters outside a small safe set). Avoids over-quoting flags
/// and `rundll32.exe`'s `dll,EntryPoint` argument, while safely quoting paths
/// with spaces, quotes, or hostile strings.
pub fn quote_windows_arg_if_needed(arg: &str) -> String {
    let is_simple = !arg.is_empty()
        && arg.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(b, b'.' | b'_' | b'-' | b',' | b'/' | b':' | b'+' | b'=')
        });
    if is_simple {
        arg.to_string()
    } else {
        quote_windows_arg(arg)
    }
}

/// Resolve the Windows System32 directory, falling back to `C:\Windows\System32`.
pub fn system32_dir() -> PathBuf {
    let mut buf = [0u16; 260];
    let len = unsafe { GetSystemDirectoryW(Some(&mut buf)) } as usize;
    if len > 0 && len < buf.len() {
        PathBuf::from(String::from_utf16_lossy(&buf[..len]))
    } else {
        PathBuf::from(r"C:\Windows\System32")
    }
}

/// Build an absolute path under System32 (for example `taskkill.exe` or
/// `WindowsPowerShell\v1.0\powershell.exe`).
pub fn system32_exe(relative: &str) -> PathBuf {
    system32_dir().join(relative)
}

/// Enable the listed privileges on the current process token. Logs a warning
/// for any privilege that cannot be looked up or enabled.
pub fn enable_privileges(names: &[&str]) {
    unsafe {
        let mut raw_token = HANDLE::default();
        if let Err(e) = OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY,
            &mut raw_token,
        ) {
            warn!("OpenProcessToken failed while enabling privileges: {:?}", e);
            return;
        }
        let Some(token) = OwnedHandle::new(raw_token) else {
            return;
        };

        for name in names {
            let wide = to_wide_null(name);
            let mut luid = LUID::default();
            if let Err(e) = LookupPrivilegeValueW(PCWSTR::null(), PCWSTR(wide.as_ptr()), &mut luid)
            {
                warn!("LookupPrivilegeValueW({}) failed: {:?}", name, e);
                continue;
            }
            let tp = TOKEN_PRIVILEGES {
                PrivilegeCount: 1,
                Privileges: [LUID_AND_ATTRIBUTES {
                    Luid: luid,
                    Attributes: SE_PRIVILEGE_ENABLED,
                }],
            };
            if let Err(e) = AdjustTokenPrivileges(token.raw(), false, Some(&tp), 0, None, None) {
                warn!("AdjustTokenPrivileges({}) failed: {:?}", name, e);
                continue;
            }
            if GetLastError() == ERROR_NOT_ALL_ASSIGNED {
                warn!("Privilege {} is not held by this process token", name);
            }
        }
    }
}

/// Return the Windows Terminal Services session ID for the current process.
pub fn current_session_id() -> Option<u32> {
    let mut session_id = 0u32;
    let ok = unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut session_id).is_ok() };
    if ok {
        Some(session_id)
    } else {
        None
    }
}

/// Launch `exe` with `args` under the interactive session user's token (never
/// as SYSTEM). Returns `Ok(Some(exit_code))` if `wait_timeout_ms` was provided
/// and the process exited before the timeout, `Ok(None)` if fire-and-forget or
/// timed out, and `Err` if the user token or process creation failed.
pub fn spawn_as_session_user(
    exe: &Path,
    args: &[&str],
    wait_timeout_ms: Option<u32>,
) -> Result<Option<u32>, String> {
    let session_id = current_session_id()
        .ok_or_else(|| "ProcessIdToSessionId failed for current process".to_string())?;
    if session_id == 0 {
        return Err("Current process is in session 0; no interactive session user".to_string());
    }

    let exe_str = exe.to_string_lossy();
    let mut cmd_line = quote_windows_arg(&exe_str);
    for arg in args {
        cmd_line.push(' ');
        cmd_line.push_str(&quote_windows_arg_if_needed(arg));
    }

    let app_wide = to_wide_null(&exe_str);
    let mut cmd_wide = to_wide_null(&cmd_line);
    let cwd_wide = to_wide_null(&system32_dir().to_string_lossy());
    let mut desktop_wide = to_wide_null(r"winsta0\default");

    unsafe {
        let mut raw_token = HANDLE::default();
        WTSQueryUserToken(session_id, &mut raw_token)
            .map_err(|e| format!("WTSQueryUserToken(session {}) failed: {:?}", session_id, e))?;
        let user_token = OwnedHandle::new(raw_token)
            .ok_or_else(|| "WTSQueryUserToken returned an invalid handle".to_string())?;

        let mut env_ptr: *mut c_void = std::ptr::null_mut();
        CreateEnvironmentBlock(&mut env_ptr, user_token.raw(), false)
            .map_err(|e| format!("CreateEnvironmentBlock failed: {:?}", e))?;
        let _env_guard = EnvBlockGuard(env_ptr);

        let startup = STARTUPINFOW {
            cb: std::mem::size_of::<STARTUPINFOW>() as u32,
            lpDesktop: PWSTR(desktop_wide.as_mut_ptr()),
            ..Default::default()
        };
        let mut proc_info = PROCESS_INFORMATION::default();

        CreateProcessAsUserW(
            user_token.raw(),
            PCWSTR(app_wide.as_ptr()),
            PWSTR(cmd_wide.as_mut_ptr()),
            None,
            None,
            false,
            CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
            Some(env_ptr as *const c_void),
            PCWSTR(cwd_wide.as_ptr()),
            &startup,
            &mut proc_info,
        )
        .map_err(|e| format!("CreateProcessAsUserW({}) failed: {:?}", exe_str, e))?;

        let proc_handle = OwnedHandle::new(proc_info.hProcess);
        let _thread_handle = OwnedHandle::new(proc_info.hThread);

        if let (Some(timeout_ms), Some(ph)) = (wait_timeout_ms, proc_handle) {
            if WaitForSingleObject(ph.raw(), timeout_ms) == WAIT_OBJECT_0 {
                let mut code = 1u32;
                if GetExitCodeProcess(ph.raw(), &mut code).is_ok() {
                    return Ok(Some(code));
                }
            }
            return Ok(None);
        }

        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quote_windows_arg_handles_plain_spaces_quotes_and_backslashes() {
        assert_eq!(
            quote_windows_arg(r"C:\ProgramData\Watchtower\watchtower.exe"),
            r#""C:\ProgramData\Watchtower\watchtower.exe""#
        );
        assert_eq!(
            quote_windows_arg(r"C:\My Folder\config.json"),
            r#""C:\My Folder\config.json""#
        );
        assert_eq!(quote_windows_arg(r"C:\Folder\"), r#""C:\Folder\\""#);
        assert_eq!(quote_windows_arg(r#"say "hi""#), r#""say \"hi\"""#);
        assert_eq!(quote_windows_arg(r#"a\"b"#), r#""a\\\"b""#);
        assert_eq!(quote_windows_arg(""), r#""""#);
    }

    #[test]
    fn quote_windows_arg_if_needed_leaves_simple_flags_and_rundll_unquoted() {
        assert_eq!(
            quote_windows_arg_if_needed("user32.dll,LockWorkStation"),
            "user32.dll,LockWorkStation"
        );
        assert_eq!(quote_windows_arg_if_needed("/F"), "/F");
        assert_eq!(quote_windows_arg_if_needed("-EncodedCommand"), "-EncodedCommand");
        assert_eq!(quote_windows_arg_if_needed("My Game.exe"), r#""My Game.exe""#);
        assert_eq!(quote_windows_arg_if_needed(""), r#""""#);
    }

    #[test]
    fn system32_paths_are_absolute() {
        let tk = system32_exe("taskkill.exe");
        assert!(tk.is_absolute());
        assert!(tk.to_string_lossy().to_ascii_lowercase().ends_with(r"\taskkill.exe"));
    }
}
