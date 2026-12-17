//! Showing a warning to the child as a Windows toast notification.
//!
//! Title and message may contain hostile text from the child's session (such
//! as executable names or window titles) or from the server. They are passed
//! as Base64 of UTF-8, decoded and XML-escaped inside the PowerShell script,
//! and the script itself is passed via `-EncodedCommand` (UTF-16LE Base64).
//! In `--managed` mode, PowerShell runs under the interactive session user's
//! token (never as SYSTEM).

use std::os::windows::process::CommandExt;
use std::process::Command;
use tracing::warn;

use super::is_managed_mode;
use super::user_proc::{spawn_as_session_user, system32_exe};

const CREATE_NO_WINDOW: u32 = 0x08000000;
const B64_TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Standard RFC 4648 Base64 encoding.
pub(crate) fn base64_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;

        out.push(B64_TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(B64_TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(B64_TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(B64_TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// Encode a PowerShell script for `-EncodedCommand` (Base64 of UTF-16LE bytes).
pub(crate) fn encode_utf16le_base64(script: &str) -> String {
    let mut bytes = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    base64_encode(&bytes)
}

/// Remove ASCII control characters that XML 1.0 rejects (everything below 0x20
/// except tab, LF, and CR).
fn strip_invalid_xml_control_chars(s: &str) -> String {
    s.chars()
        .filter(|&c| {
            let code = c as u32;
            code >= 0x20 || c == '\t' || c == '\n' || c == '\r'
        })
        .collect()
}

/// Build the PowerShell toast script with title and message embedded only as
/// Base64 of UTF-8 inside single-quoted literals.
pub(crate) fn build_toast_script(title: &str, message: &str) -> String {
    let clean_title = strip_invalid_xml_control_chars(title);
    let clean_message = strip_invalid_xml_control_chars(message);
    let title_b64 = base64_encode(clean_title.as_bytes());
    let msg_b64 = base64_encode(clean_message.as_bytes());

    format!(
        "$t = [System.Security.SecurityElement]::Escape([System.Text.Encoding]::UTF8.GetString([byte[]][System.Convert]::FromBase64String('{title_b64}')));\n\
$m = [System.Security.SecurityElement]::Escape([System.Text.Encoding]::UTF8.GetString([byte[]][System.Convert]::FromBase64String('{msg_b64}')));\n\
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null;\n\
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null;\n\
$xml = '<toast><visual><binding template=\"ToastGeneric\"><text>' + $t + '</text><text>' + $m + '</text></binding></visual></toast>';\n\
$doc = New-Object Windows.Data.Xml.Dom.XmlDocument;\n\
$doc.LoadXml($xml);\n\
$toast = [Windows.UI.Notifications.ToastNotification]::new($doc);\n\
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Watchtower').Show($toast);"
    )
}

/// Build the `-EncodedCommand` payload for showing a toast notification.
pub(crate) fn build_encoded_command(title: &str, message: &str) -> String {
    let script = build_toast_script(title, message);
    encode_utf16le_base64(&script)
}

pub fn show_warning(title: &str, message: &str) {
    let encoded = build_encoded_command(title, message);
    let ps_exe = system32_exe(r"WindowsPowerShell\v1.0\powershell.exe");
    let args = [
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-EncodedCommand",
        &encoded,
    ];

    if is_managed_mode() {
        // Strictly run as the interactive session user; never fall back to SYSTEM.
        if let Err(e) = spawn_as_session_user(&ps_exe, &args, None) {
            warn!("Skipping warning toast in managed mode (user token unavailable): {}", e);
        }
        return;
    }

    let mut cmd = Command::new(&ps_exe);
    cmd.args(args);
    cmd.creation_flags(CREATE_NO_WINDOW);
    let _ = cmd.spawn();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base64_decode(s: &str) -> Vec<u8> {
        let mut out = Vec::new();
        let vals: Vec<u8> = s
            .bytes()
            .filter(|&b| b != b'=')
            .map(|b| match b {
                b'A'..=b'Z' => b - b'A',
                b'a'..=b'z' => b - b'a' + 26,
                b'0'..=b'9' => b - b'0' + 52,
                b'+' => 62,
                b'/' => 63,
                other => panic!("unexpected base64 byte: {}", other),
            })
            .collect();
        for chunk in vals.chunks(4) {
            if chunk.len() >= 2 {
                out.push((chunk[0] << 2) | (chunk[1] >> 4));
            }
            if chunk.len() >= 3 {
                out.push((chunk[1] << 4) | (chunk[2] >> 2));
            }
            if chunk.len() == 4 {
                out.push((chunk[2] << 6) | chunk[3]);
            }
        }
        out
    }

    fn decode_utf16le_base64(encoded: &str) -> String {
        let bytes = base64_decode(encoded);
        assert_eq!(bytes.len() % 2, 0);
        let units: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16(&units).expect("valid UTF-16LE")
    }

    fn extract_b64_arg(script: &str, var_prefix: &str) -> String {
        let line = script
            .lines()
            .find(|l| l.starts_with(var_prefix))
            .expect("variable line present");
        let start = line.find("FromBase64String('").unwrap() + "FromBase64String('".len();
        let end = line[start..].find("')").unwrap() + start;
        line[start..end].to_string()
    }

    #[test]
    fn base64_encode_matches_rfc4648() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn hostile_payloads_never_appear_raw_in_script_and_round_trip_utf8() {
        let cases = [
            ("$(calc.exe)", "Blocked $(whoami) & `$(Start-Process notepad)`"),
            ("Quotes 'single' \"double\"", "Here-string closer \"@ and '@ inside"),
            ("XML <tag> & \"attr\" 'q'", "<toast><text>injected & broken</text></toast>"),
            ("Backticks `n`t`$`\"", "Emoji 🔥🛡️⚠️ and CJK 中文"),
            ("", ""),
        ];

        for (title, message) in cases {
            let script = build_toast_script(title, message);

            // Must not use expandable here-strings or raw interpolation of hostile text.
            assert!(!script.contains("@\""));
            assert!(!script.contains("\"@"));
            assert!(!script.contains("$("));
            assert!(!script.contains('`'));
            assert!(script.contains("SecurityElement]::Escape"));

            // Base64 payloads contain only safe alphabet characters and decode losslessly.
            let t_b64 = extract_b64_arg(&script, "$t = ");
            let m_b64 = extract_b64_arg(&script, "$m = ");
            assert!(t_b64
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'='));
            assert!(m_b64
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'='));
            assert_eq!(String::from_utf8(base64_decode(&t_b64)).unwrap(), title);
            assert_eq!(String::from_utf8(base64_decode(&m_b64)).unwrap(), message);

            // -EncodedCommand round-trips back to the exact script via UTF-16LE.
            let encoded = build_encoded_command(title, message);
            assert_eq!(decode_utf16le_base64(&encoded), script);
        }
    }

    #[test]
    fn control_chars_invalid_in_xml_are_stripped() {
        let script = build_toast_script("a\x00b\x07c", "line1\n\tline2\x1b");
        let t_b64 = extract_b64_arg(&script, "$t = ");
        let m_b64 = extract_b64_arg(&script, "$m = ");
        assert_eq!(String::from_utf8(base64_decode(&t_b64)).unwrap(), "abc");
        assert_eq!(
            String::from_utf8(base64_decode(&m_b64)).unwrap(),
            "line1\n\tline2"
        );
    }
}
