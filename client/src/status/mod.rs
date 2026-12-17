//! Platform-neutral screen-time status types and tray formatting.
//!
//! The server computes all quotas, curfews, and category remaining times in
//! the child's time zone and sends them on `HEARTBEAT_ACK`. This module parses
//! that payload and formats it into a `TrayView` consumed by the Windows tray
//! and macOS menu bar.

use serde::Deserialize;

use crate::types::truncate_utf16;

/// Maximum UTF-16 length of a Windows `NOTIFYICONDATAW.szTip` string
/// (128 u16s minus the terminating NUL).
pub const MAX_TOOLTIP_UTF16: usize = 127;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct CurfewStatus {
    pub start: String,
    pub end: String,
    pub active: bool,
    #[serde(rename = "startsInDays")]
    pub starts_in_days: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct CategoryLimitStatus {
    pub category: String,
    #[serde(rename = "limitSeconds")]
    pub limit_seconds: Option<u64>,
    #[serde(rename = "remainingSeconds")]
    pub remaining_seconds: Option<u64>,
    #[serde(rename = "weekendOnly", default)]
    pub weekend_only: bool,
    #[serde(rename = "blockedToday", default)]
    pub blocked_today: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ScreenTimeStatus {
    pub linked: bool,
    #[serde(rename = "lockReason")]
    pub lock_reason: Option<String>,
    #[serde(rename = "limitSeconds")]
    pub limit_seconds: Option<u64>,
    #[serde(rename = "remainingSeconds")]
    pub remaining_seconds: Option<u64>,
    pub curfew: Option<CurfewStatus>,
    #[serde(default)]
    pub categories: Vec<CategoryLimitStatus>,
}

/// Platform-neutral presentation of the child's current screen-time status.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayView {
    /// Short badge text (at most 3 characters) drawn on the Windows tray icon,
    /// or empty when there is no daily limit, the device is unlinked, or the
    /// client is not connected.
    pub badge: String,
    /// Hover tooltip, truncated to at most 127 UTF-16 code units.
    pub tooltip: String,
    /// Informational lines shown in the tray / menu bar popup menu.
    pub lines: Vec<String>,
}

impl TrayView {
    /// Short text for the macOS menu bar: the time left today (e.g. `"1h 20m"`),
    /// or `"⏱"` when there is no limit, the device is unlinked, or disconnected.
    #[allow(dead_code)] // used by the macOS platform and unit tests
    pub fn menu_bar_title(&self) -> &str {
        for line in &self.lines {
            if let Some(rest) = line.strip_prefix("Time left today: ") {
                if let Some((left, _)) = rest.split_once(" of ") {
                    return left;
                }
            }
        }
        "⏱"
    }
}

/// Parse a `ScreenTimeStatus` from a raw JSON value, returning `None` if it is
/// malformed so a bad status payload never breaks enforcement.
pub fn parse_status(value: serde_json::Value) -> Option<ScreenTimeStatus> {
    serde_json::from_value(value).ok()
}

/// Format a duration in seconds, rounding minutes up:
/// `"1h 20m"`, `"45m"`, `"2h"`, `"0m"`.
pub fn format_duration(seconds: u64) -> String {
    let total_mins = seconds.div_ceil(60);
    let hours = total_mins / 60;
    let mins = total_mins % 60;
    match (hours, mins) {
        (0, m) => format!("{}m", m),
        (h, 0) => format!("{}h", h),
        (h, m) => format!("{}h {}m", h, m),
    }
}

/// Format the short icon badge (at most 3 characters):
/// whole hours with `"h"` when >= 60 minutes left (rounded down), minutes
/// otherwise, `"0"` when none, empty when there is no limit.
pub fn format_badge(remaining_seconds: Option<u64>) -> String {
    let Some(secs) = remaining_seconds else {
        return String::new();
    };
    if secs == 0 {
        return "0".to_string();
    }
    let mins = secs.div_ceil(60);
    if mins >= 60 {
        let hours = (mins / 60).min(99);
        format!("{}h", hours)
    } else {
        format!("{}", mins)
    }
}

fn format_lock_reason(reason: &str) -> &'static str {
    match reason {
        "EMERGENCY_LOCK" | "MANUAL_LOCK" => "Locked by your parent",
        "BEDTIME_CURFEW" => "Locked: curfew",
        "GLOBAL_LIMIT_EXHAUSTED" => "Locked: time is up",
        _ => "Locked",
    }
}

/// Build the `TrayView` for a status snapshot (`None` means not connected).
pub fn build_tray_view(status: Option<&ScreenTimeStatus>) -> TrayView {
    let Some(status) = status else {
        let text = "Not connected to Watchtower".to_string();
        return TrayView {
            badge: String::new(),
            tooltip: truncate_utf16(&text, MAX_TOOLTIP_UTF16),
            lines: vec![text],
        };
    };

    if !status.linked {
        let mut lines = Vec::new();
        let mut tip_parts = Vec::new();
        if let Some(ref reason) = status.lock_reason {
            let label = format_lock_reason(reason);
            lines.push(label.to_string());
            tip_parts.push(label.to_string());
        }
        lines.push("No limits on this device".to_string());
        tip_parts.push("No limits on this device".to_string());
        return TrayView {
            badge: String::new(),
            tooltip: truncate_utf16(&tip_parts.join(" · "), MAX_TOOLTIP_UTF16),
            lines,
        };
    }

    let badge = if status.limit_seconds.is_some() {
        format_badge(status.remaining_seconds)
    } else {
        String::new()
    };

    let mut lines = Vec::new();
    let mut tip_parts = Vec::new();

    if let Some(ref reason) = status.lock_reason {
        let label = format_lock_reason(reason);
        lines.push(label.to_string());
        tip_parts.push(label.to_string());
    }

    match (status.limit_seconds, status.remaining_seconds) {
        (Some(limit), Some(rem)) => {
            let rem_str = format_duration(rem);
            let lim_str = format_duration(limit);
            lines.push(format!("Time left today: {} of {}", rem_str, lim_str));
            tip_parts.push(format!("{} left today", rem_str));
        }
        _ => {
            lines.push("Time left today: no limit".to_string());
            tip_parts.push("No daily limit".to_string());
        }
    }

    match status.curfew {
        None => {
            lines.push("Curfew: none".to_string());
        }
        Some(ref c) if c.active => {
            lines.push(format!("Curfew: on now, until {}", c.end));
            tip_parts.push(format!("Curfew until {}", c.end));
        }
        Some(ref c) if c.starts_in_days == 0 => {
            lines.push(format!("Curfew: today {}-{}", c.start, c.end));
            tip_parts.push(format!("Curfew {}-{}", c.start, c.end));
        }
        Some(ref c) if c.starts_in_days == 1 => {
            lines.push(format!("Curfew: tomorrow {}-{}", c.start, c.end));
            tip_parts.push(format!("Curfew tomorrow {}-{}", c.start, c.end));
        }
        Some(ref c) => {
            lines.push(format!(
                "Curfew: in {} days {}-{}",
                c.starts_in_days, c.start, c.end
            ));
            tip_parts.push(format!(
                "Curfew in {}d {}-{}",
                c.starts_in_days, c.start, c.end
            ));
        }
    }

    if status.categories.is_empty() {
        lines.push("Category limits: none".to_string());
    } else {
        lines.push("Category limits".to_string());
        for cat in &status.categories {
            let entry = match (cat.weekend_only, cat.remaining_seconds, cat.limit_seconds) {
                _ if cat.blocked_today => format!("{}: weekends only", cat.category),
                (true, Some(rem), Some(lim)) => format!(
                    "{}: weekends only, {} left of {}",
                    cat.category,
                    format_duration(rem),
                    format_duration(lim)
                ),
                (true, _, _) => format!("{}: weekends only", cat.category),
                (false, Some(rem), Some(lim)) => format!(
                    "{}: {} left of {}",
                    cat.category,
                    format_duration(rem),
                    format_duration(lim)
                ),
                (false, _, _) => format!("{}: no limit", cat.category),
            };
            lines.push(entry);
        }
    }

    TrayView {
        badge,
        tooltip: truncate_utf16(&tip_parts.join(" · "), MAX_TOOLTIP_UTF16),
        lines,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_duration_rounds_minutes_up() {
        assert_eq!(format_duration(0), "0m");
        assert_eq!(format_duration(1), "1m");
        assert_eq!(format_duration(60), "1m");
        assert_eq!(format_duration(61), "2m");
        assert_eq!(format_duration(2700), "45m");
        assert_eq!(format_duration(3600), "1h");
        assert_eq!(format_duration(4800), "1h 20m");
        assert_eq!(format_duration(7200), "2h");
    }

    #[test]
    fn format_badge_stays_within_three_chars() {
        assert_eq!(format_badge(None), "");
        assert_eq!(format_badge(Some(0)), "0");
        assert_eq!(format_badge(Some(1)), "1");
        assert_eq!(format_badge(Some(2700)), "45");
        assert_eq!(format_badge(Some(3599)), "1h");
        assert_eq!(format_badge(Some(3600)), "1h");
        assert_eq!(format_badge(Some(5400)), "1h"); // rounded down
        assert_eq!(format_badge(Some(7200)), "2h");
        assert_eq!(format_badge(Some(86340)), "23h");
        assert!(format_badge(Some(999_999)).len() <= 3);
    }

    #[test]
    fn not_connected_view() {
        let view = build_tray_view(None);
        assert_eq!(view.badge, "");
        assert_eq!(view.tooltip, "Not connected to Watchtower");
        assert_eq!(view.lines, vec!["Not connected to Watchtower"]);
        assert_eq!(view.menu_bar_title(), "⏱");
    }

    #[test]
    fn unlinked_view_with_and_without_manual_lock() {
        let unlinked = ScreenTimeStatus {
            linked: false,
            lock_reason: None,
            limit_seconds: None,
            remaining_seconds: None,
            curfew: None,
            categories: vec![],
        };
        let view = build_tray_view(Some(&unlinked));
        assert_eq!(view.badge, "");
        assert_eq!(view.lines, vec!["No limits on this device"]);
        assert_eq!(view.menu_bar_title(), "⏱");

        let locked = ScreenTimeStatus {
            lock_reason: Some("MANUAL_LOCK".into()),
            ..unlinked
        };
        let view = build_tray_view(Some(&locked));
        assert_eq!(
            view.lines,
            vec!["Locked by your parent", "No limits on this device"]
        );
    }

    #[test]
    fn linked_view_formats_time_curfew_and_categories() {
        let status = ScreenTimeStatus {
            linked: true,
            lock_reason: None,
            limit_seconds: Some(14400),
            remaining_seconds: Some(4800),
            curfew: Some(CurfewStatus {
                start: "21:00".into(),
                end: "07:00".into(),
                active: false,
                starts_in_days: 0,
            }),
            categories: vec![
                CategoryLimitStatus {
                    category: "Games".into(),
                    limit_seconds: Some(7200),
                    remaining_seconds: Some(1800),
                    weekend_only: false,
                    blocked_today: false,
                },
                CategoryLimitStatus {
                    category: "Social".into(),
                    limit_seconds: None,
                    remaining_seconds: None,
                    weekend_only: true,
                    blocked_today: true,
                },
                CategoryLimitStatus {
                    category: "Media".into(),
                    limit_seconds: Some(7200),
                    remaining_seconds: Some(1800),
                    weekend_only: true,
                    blocked_today: false,
                },
            ],
        };
        let view = build_tray_view(Some(&status));
        assert_eq!(view.badge, "1h");
        assert_eq!(view.tooltip, "1h 20m left today · Curfew 21:00-07:00");
        assert_eq!(view.menu_bar_title(), "1h 20m");
        assert_eq!(
            view.lines,
            vec![
                "Time left today: 1h 20m of 4h",
                "Curfew: today 21:00-07:00",
                "Category limits",
                "Games: 30m left of 2h",
                "Social: weekends only",
                "Media: weekends only, 30m left of 2h",
            ]
        );
    }

    #[test]
    fn curfew_variants_and_lock_reasons() {
        let base = ScreenTimeStatus {
            linked: true,
            lock_reason: Some("BEDTIME_CURFEW".into()),
            limit_seconds: None,
            remaining_seconds: None,
            curfew: Some(CurfewStatus {
                start: "21:00".into(),
                end: "07:00".into(),
                active: true,
                starts_in_days: 0,
            }),
            categories: vec![],
        };
        let active = build_tray_view(Some(&base));
        assert_eq!(active.badge, "");
        assert_eq!(active.menu_bar_title(), "⏱");
        assert_eq!(
            active.lines,
            vec![
                "Locked: curfew",
                "Time left today: no limit",
                "Curfew: on now, until 07:00",
                "Category limits: none",
            ]
        );

        let tomorrow = build_tray_view(Some(&ScreenTimeStatus {
            lock_reason: Some("GLOBAL_LIMIT_EXHAUSTED".into()),
            curfew: Some(CurfewStatus {
                start: "22:00".into(),
                end: "08:00".into(),
                active: false,
                starts_in_days: 1,
            }),
            ..base.clone()
        }));
        assert_eq!(tomorrow.lines[0], "Locked: time is up");
        assert_eq!(tomorrow.lines[2], "Curfew: tomorrow 22:00-08:00");

        let in_3_days = build_tray_view(Some(&ScreenTimeStatus {
            lock_reason: Some("EMERGENCY_LOCK".into()),
            curfew: Some(CurfewStatus {
                start: "21:00".into(),
                end: "07:00".into(),
                active: false,
                starts_in_days: 3,
            }),
            ..base.clone()
        }));
        assert_eq!(in_3_days.lines[0], "Locked by your parent");
        assert_eq!(in_3_days.lines[2], "Curfew: in 3 days 21:00-07:00");

        let no_curfew = build_tray_view(Some(&ScreenTimeStatus {
            lock_reason: None,
            curfew: None,
            ..base
        }));
        assert_eq!(no_curfew.lines[1], "Curfew: none");
    }

    #[test]
    fn tooltip_is_truncated_to_127_utf16_units() {
        let status = ScreenTimeStatus {
            linked: true,
            lock_reason: Some("EMERGENCY_LOCK".into()),
            limit_seconds: Some(14400),
            remaining_seconds: Some(4800),
            curfew: Some(CurfewStatus {
                start: "21:00".into(),
                end: "0".repeat(200),
                active: false,
                starts_in_days: 2,
            }),
            categories: vec![],
        };
        let view = build_tray_view(Some(&status));
        assert!(view.tooltip.encode_utf16().count() <= MAX_TOOLTIP_UTF16);
    }

    #[test]
    fn parse_status_rejects_malformed_json_cleanly() {
        assert!(parse_status(serde_json::json!("not an object")).is_none());
        assert!(parse_status(serde_json::json!({ "linked": "yes" })).is_none());
        let ok = parse_status(serde_json::json!({
            "linked": true,
            "lockReason": null,
            "limitSeconds": 7200,
            "remainingSeconds": 3600,
            "curfew": null,
            "categories": []
        }));
        assert!(ok.is_some());
    }
}
