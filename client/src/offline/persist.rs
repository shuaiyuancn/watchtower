//! Disk persistence for offline enforcement state (`state.json`), used in
//! `--managed` mode and read by the Windows supervisor.

use std::env;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use tracing::warn;

use super::{validate_persisted_state, PersistedState};

const STATE_FILENAME: &str = "state.json";

/// Resolve `state.json` next to `--config`, falling back to the executable's
/// directory (or the current directory if neither is available).
pub fn resolve_state_path(explicit_config: Option<&str>) -> PathBuf {
    if let Some(cfg) = explicit_config.map(str::trim).filter(|s| !s.is_empty()) {
        let cfg_path = Path::new(cfg);
        if let Some(parent) = cfg_path.parent() {
            if !parent.as_os_str().is_empty() {
                return parent.join(STATE_FILENAME);
            }
        }
        return PathBuf::from(STATE_FILENAME);
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(parent) = exe.parent() {
            return parent.join(STATE_FILENAME);
        }
    }
    PathBuf::from(STATE_FILENAME)
}

/// Load `state.json` from `path`. A missing or corrupt file returns an empty
/// state (logging a warning when the file exists but cannot be parsed or fails
/// validation).
pub fn load_state_file(path: &Path) -> PersistedState {
    let raw = match fs::read_to_string(path) {
        Ok(content) => content,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return PersistedState::default();
        }
        Err(e) => {
            warn!("Could not read offline state '{}': {}", path.display(), e);
            return PersistedState::default();
        }
    };

    match serde_json::from_str::<PersistedState>(&raw) {
        Ok(state) if validate_persisted_state(&state) => state,
        Ok(_) => {
            warn!(
                "Offline state '{}' failed validation; starting with empty state",
                path.display()
            );
            PersistedState::default()
        }
        Err(e) => {
            warn!(
                "Offline state '{}' is corrupt ({}); starting with empty state",
                path.display(),
                e
            );
            PersistedState::default()
        }
    }
}

/// Atomically persist `state` to `path` by writing a sibling temporary file
/// (UTF-8 without BOM) and renaming it over `path`. Returns `true` on success.
pub fn save_state_file(path: &Path, state: &PersistedState) -> bool {
    let bytes = match serde_json::to_vec(state) {
        Ok(b) => b,
        Err(e) => {
            warn!("Failed to serialize offline state: {}", e);
            return false;
        }
    };

    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            if let Err(e) = fs::create_dir_all(parent) {
                warn!(
                    "Failed to create directory for offline state '{}': {}",
                    path.display(),
                    e
                );
                return false;
            }
        }
    }

    let mut tmp_os = path.as_os_str().to_os_string();
    tmp_os.push(format!(".tmp.{}", std::process::id()));
    let tmp_path = PathBuf::from(tmp_os);

    let write_res = (|| -> std::io::Result<()> {
        let mut f = fs::File::create(&tmp_path)?;
        f.write_all(&bytes)?;
        f.flush()?;
        Ok(())
    })();

    if let Err(e) = write_res {
        warn!(
            "Failed to write temporary offline state '{}': {}",
            tmp_path.display(),
            e
        );
        let _ = fs::remove_file(&tmp_path);
        return false;
    }

    if let Err(e) = fs::rename(&tmp_path, path) {
        warn!(
            "Failed to rename offline state '{}' -> '{}': {}",
            tmp_path.display(),
            path.display(),
            e
        );
        let _ = fs::remove_file(&tmp_path);
        return false;
    }

    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::offline::{
        OfflineCurfewWindow, OfflineDayAllowance, OfflineLockReason, OfflinePolicy, OfflineReport,
        OfflineReportDay, PendingDay,
    };

    fn temp_dir(name: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!(
            "watchtower-offline-persist-{}-{}",
            name,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn resolve_state_path_places_state_next_to_config() {
        let dir = env::temp_dir().join("watchtower-state-path-test");
        let cfg = dir.join("config.json");
        assert_eq!(resolve_state_path(cfg.to_str()), dir.join("state.json"));
        assert_eq!(
            resolve_state_path(Some("config.json")),
            PathBuf::from("state.json")
        );
    }

    #[test]
    fn save_and_load_round_trip_and_handle_missing_or_corrupt_files() {
        let dir = temp_dir("roundtrip");
        let path = dir.join("state.json");

        // Missing file -> empty state.
        assert_eq!(load_state_file(&path), PersistedState::default());

        // Full state round-trip.
        let state = PersistedState {
            policy: Some(OfflinePolicy {
                generated_at: 1_000,
                expires_at: 20_000,
                locked: Some(OfflineLockReason::ManualLock),
                curfews: vec![OfflineCurfewWindow {
                    from: 5_000,
                    until: 10_000,
                }],
                days: vec![OfflineDayAllowance {
                    from: 1_000,
                    until: 20_000,
                    remaining_seconds: Some(600),
                }],
            }),
            pending_days: vec![PendingDay {
                from: 1_000,
                until: 20_000,
                at: 2_000,
                seconds: 42,
            }],
            pending_report: Some(OfflineReport {
                id: "rep-1".to_string(),
                days: vec![OfflineReportDay {
                    at: 1_500,
                    seconds: 15,
                }],
            }),
            report_seq: 7,
        };

        assert!(save_state_file(&path, &state));
        let raw_bytes = fs::read(&path).unwrap();
        assert!(
            !raw_bytes.starts_with(&[0xEF, 0xBB, 0xBF]),
            "state.json must not have a UTF-8 BOM"
        );
        assert_eq!(load_state_file(&path), state);

        // Overwrite existing file cleanly via temp + rename.
        let updated = PersistedState {
            report_seq: 8,
            ..state.clone()
        };
        assert!(save_state_file(&path, &updated));
        assert_eq!(load_state_file(&path), updated);

        // Corrupt JSON -> empty state.
        fs::write(&path, "{not valid json").unwrap();
        assert_eq!(load_state_file(&path), PersistedState::default());

        // Semantically invalid policy (from >= until) -> empty state.
        fs::write(
            &path,
            r#"{"policy":{"generatedAt":100,"expiresAt":200,"locked":null,"curfews":[{"from":150,"until":150}],"days":[]}}"#,
        )
        .unwrap();
        assert_eq!(load_state_file(&path), PersistedState::default());

        // Minimal valid state.json (policy only, as written by smoke test) loads cleanly.
        fs::write(
            &path,
            r#"{"policy":{"generatedAt":100,"expiresAt":200,"locked":null,"curfews":[{"from":100,"until":200}],"days":[]}}"#,
        )
        .unwrap();
        let minimal = load_state_file(&path);
        assert!(minimal.policy.is_some());
        assert!(minimal.pending_days.is_empty());
        assert!(minimal.pending_report.is_none());

        let _ = fs::remove_dir_all(&dir);
    }
}
