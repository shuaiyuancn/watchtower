#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::env;
use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tracing::{error, info};
use tracing_subscriber::fmt::MakeWriter;
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

mod config;
mod notifier;
mod offline;
mod platform;
mod status;
mod sync;
mod telemetry;
mod tracker;
mod types;
mod updater;

const MAX_LOG_BYTES: u64 = 1024 * 1024;

#[derive(Clone)]
struct SharedFileWriter(Arc<Mutex<File>>);

impl io::Write for SharedFileWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if let Ok(mut file) = self.0.lock() {
            file.write(buf)
        } else {
            Ok(buf.len())
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        if let Ok(mut file) = self.0.lock() {
            file.flush()
        } else {
            Ok(())
        }
    }
}

impl<'a> MakeWriter<'a> for SharedFileWriter {
    type Writer = SharedFileWriter;

    fn make_writer(&'a self) -> Self::Writer {
        self.clone()
    }
}

fn flag_value<'a>(args: &'a [String], name: &str) -> Option<&'a str> {
    let prefix = format!("{}=", name);
    args.iter()
        .position(|a| a == name)
        .and_then(|idx| args.get(idx + 1))
        .map(|s| s.as_str())
        .or_else(|| {
            args.iter()
                .find(|a| a.starts_with(&prefix))
                .and_then(|a| a.split_once('=').map(|(_, v)| v))
        })
}

/// Resolve the log file path next to `--config`, falling back to the
/// executable's directory (or the current directory if neither is available).
fn resolve_log_path(explicit_config: Option<&str>, filename: &str) -> PathBuf {
    if let Some(cfg) = explicit_config {
        if let Some(parent) = Path::new(cfg).parent() {
            if !parent.as_os_str().is_empty() {
                return parent.join(filename);
            }
        }
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(parent) = exe.parent() {
            return parent.join(filename);
        }
    }
    PathBuf::from(filename)
}

/// Open `path` for appending, rotating to `<path>.old` (replacing any previous
/// `.old`) first if `path` exceeds `max_bytes`. Returns `None` on any I/O error
/// so the caller can carry on without file logging.
fn open_rotated_log_file(path: &Path, max_bytes: u64) -> Option<File> {
    if let Ok(meta) = fs::metadata(path) {
        if meta.len() > max_bytes {
            let mut old_os = path.as_os_str().to_os_string();
            old_os.push(".old");
            let old_path = PathBuf::from(old_os);
            let _ = fs::remove_file(&old_path);
            let _ = fs::rename(path, &old_path);
        }
    }
    OpenOptions::new().create(true).append(true).open(path).ok()
}

fn init_logging(log_file: Option<PathBuf>) {
    let console_layer = tracing_subscriber::fmt::layer()
        .with_ansi(false)
        .with_target(false)
        .compact();

    let file_layer = log_file
        .and_then(|p| open_rotated_log_file(&p, MAX_LOG_BYTES))
        .map(|file| {
            tracing_subscriber::fmt::layer()
                .with_ansi(false)
                .with_target(false)
                .compact()
                .with_writer(SharedFileWriter(Arc::new(Mutex::new(file))))
        });

    tracing_subscriber::registry()
        .with(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,watchtower_client=debug".into()),
        )
        .with(console_layer)
        .with(file_layer)
        .init();
}

fn run_supervise_mode(args: &[String]) {
    let is_foreground = args.iter().any(|a| a == "--foreground" || a == "--debug");
    if !is_foreground {
        platform::hide_console();
    }
    let explicit_config = flag_value(args, "--config");
    init_logging(Some(resolve_log_path(explicit_config, "supervisor.log")));

    let user_sid = match flag_value(args, "--user-sid").map(str::trim).filter(|s| !s.is_empty()) {
        Some(sid) => sid,
        None => {
            error!("--supervise requires --user-sid <SID>");
            std::process::exit(1);
        }
    };

    if let Err(e) = platform::run_supervisor(user_sid, explicit_config) {
        error!("Supervisor failed: {}", e);
        std::process::exit(1);
    }
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.iter().any(|a| a == "--supervise") {
        run_supervise_mode(&args);
        return;
    }

    // The platform owns the main thread; the client itself runs on a tokio
    // runtime built the same way #[tokio::main] builds one.
    platform::run_main_thread(|| {
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("Failed building the Runtime")
            .block_on(run_client());
    });
}

async fn run_client() {
    let args: Vec<String> = env::args().collect();
    let is_foreground = args.iter().any(|a| a == "--foreground" || a == "--debug");
    let is_managed = args.iter().any(|a| a == "--managed");
    let explicit_config = flag_value(&args, "--config");

    if !is_foreground {
        platform::hide_console();
    }

    let log_file = if is_managed {
        Some(resolve_log_path(explicit_config, "client.log"))
    } else {
        None
    };
    init_logging(log_file);

    platform::set_managed_mode(is_managed);

    // In --managed mode the SYSTEM supervisor guarantees one child per session
    // via its own process handle and job object. Skipping the single-instance
    // mutex prevents a standard user from pre-creating Global\... to block us.
    let _single_instance_guard = if is_managed {
        info!("Running in managed mode; skipping single-instance mutex.");
        None
    } else {
        // A freshly-updated process (relaunched by the updater) may briefly race the
        // outgoing instance for the single-instance mutex; retry a few times.
        let post_update = args.iter().any(|a| a == updater::UPDATED_ARG);
        let attempts = if post_update { 20 } else { 1 };
        let mut guard = None;
        for i in 0..attempts {
            if let Some(g) = platform::acquire_single_instance() {
                guard = Some(g);
                break;
            }
            if i + 1 < attempts {
                tokio::time::sleep(std::time::Duration::from_millis(400)).await;
            }
        }
        match guard {
            Some(g) => Some(g),
            None => {
                info!("Another instance of Watchtower is already running. Exiting cleanly.");
                return;
            }
        }
    };

    if platform::PLATFORM_NAME == "macos" {
        info!("🛡️ Starting Project Watchtower macOS Client v{}", env!("CARGO_PKG_VERSION"));
    } else {
        info!("🛡️ Starting Project Watchtower Windows 11 Client Daemon v0.1.0");
    }

    let client_config = config::load_or_create_config(explicit_config);
    info!("Loaded config: Device ID='{}', Server='{}'", client_config.device_id, client_config.server_url);

    // Initialize System Tray Icon
    platform::start_tray(client_config.device_id.clone());

    // Periodic self-update from the published GitHub release. Where the
    // platform or supervisor handles updates outside the client (macOS root
    // helper or Windows SYSTEM updater task in --managed mode), the loop does
    // not run; the heartbeat still reports `autoUpdate` from config.
    if !platform::SELF_UPDATE_SUPPORTED || is_managed {
        info!("[update] self-update is handled outside the client on this platform.");
    } else if client_config.auto_update {
        let update_cfg = client_config.clone();
        tokio::spawn(async move {
            updater::run_update_loop(update_cfg).await;
        });
    }

    // Offline enforcement & usage state. Persisted to state.json next to the
    // config file in --managed mode only; kept in memory otherwise.
    let state_path = if is_managed {
        Some(offline::resolve_state_path(explicit_config))
    } else {
        None
    };
    let initial_offline = state_path
        .as_deref()
        .map(offline::load_state_file)
        .unwrap_or_default();
    let offline_state = Arc::new(Mutex::new(offline::OfflineState::new(
        initial_offline,
        std::time::Instant::now(),
        client_config.heartbeat_interval_secs,
    )));

    // Run offline enforcement in its own task so a hanging connect_async never
    // delays offline locks or offline time accounting.
    {
        let offline_task_state = Arc::clone(&offline_state);
        let offline_task_path = state_path.clone();
        let interval_secs = client_config.heartbeat_interval_secs;
        tokio::spawn(async move {
            offline::run_offline_loop(offline_task_state, offline_task_path, interval_secs).await;
        });
    }

    // Run sync loop
    sync::run_sync_loop(client_config, offline_state, state_path).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn flag_value_parses_separate_and_equals_forms() {
        let args = vec![
            "watchtower.exe".to_string(),
            "--supervise".to_string(),
            "--user-sid".to_string(),
            "S-1-5-21-1-2-3-1001".to_string(),
            "--config=C:\\ProgramData\\Watchtower\\config.json".to_string(),
        ];
        assert_eq!(flag_value(&args, "--user-sid"), Some("S-1-5-21-1-2-3-1001"));
        assert_eq!(
            flag_value(&args, "--config"),
            Some("C:\\ProgramData\\Watchtower\\config.json")
        );
        assert_eq!(flag_value(&args, "--missing"), None);
    }

    #[test]
    fn resolve_log_path_places_log_next_to_config() {
        let dir = env::temp_dir().join("watchtower-log-path-test");
        let cfg = dir.join("config.json");
        let p = resolve_log_path(cfg.to_str(), "client.log");
        assert_eq!(p, dir.join("client.log"));
    }

    #[test]
    fn open_rotated_log_file_rotates_when_over_limit_and_handles_errors() {
        let dir = env::temp_dir().join(format!(
            "watchtower-log-rotate-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let log_path = dir.join("supervisor.log");
        let old_path = dir.join("supervisor.log.old");

        // Under limit: appends without rotating.
        fs::write(&log_path, "small\n").unwrap();
        {
            let mut f = open_rotated_log_file(&log_path, 16).expect("should open");
            writeln!(f, "more").unwrap();
        }
        assert!(!old_path.exists());
        assert_eq!(fs::read_to_string(&log_path).unwrap(), "small\nmore\n");

        // Over limit: rotates to .old (replacing any previous .old) and starts fresh.
        fs::write(&old_path, "ancient\n").unwrap();
        fs::write(&log_path, "01234567890123456789\n").unwrap();
        {
            let mut f = open_rotated_log_file(&log_path, 16).expect("should rotate and open");
            writeln!(f, "fresh").unwrap();
        }
        assert_eq!(fs::read_to_string(&old_path).unwrap(), "01234567890123456789\n");
        assert_eq!(fs::read_to_string(&log_path).unwrap(), "fresh\n");

        // Unopenable path (nonexistent parent directory): returns None cleanly.
        let missing = dir.join("no-such-subdir").join("client.log");
        assert!(open_rotated_log_file(&missing, 16).is_none());

        let _ = fs::remove_dir_all(&dir);
    }
}
