//! Platform-neutral offline enforcement and screen-time accounting.
//!
//! All decision and accounting logic lives in pure functions/methods that take
//! their clocks (`Instant` for monotonic intervals and UTC epoch milliseconds
//! for schedule evaluation) as parameters. The async loop `run_offline_loop`
//! drives this state on its own tokio task, independent of the WebSocket loop,
//! and never holds the state mutex across an `.await`, platform call, or disk
//! write.

mod persist;

use serde::{Deserialize, Serialize};
use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tracing::warn;

use crate::notifier::show_warning;
use crate::platform;
use crate::tracker::counts_as_idle;

pub use persist::{load_state_file, resolve_state_path, save_state_file};

/// Duration without a valid `HEARTBEAT_ACK` (or since process start before any
/// ACK) after which the client considers itself offline.
pub const OFFLINE_TIMEOUT: Duration = Duration::from_secs(15);

/// Minimum interval between disk writes caused by offline active-time counting.
pub const COUNTING_SAVE_INTERVAL: Duration = Duration::from_secs(15);

/// Minimum interval between disk writes caused by routine policy refreshes.
pub const POLICY_SAVE_INTERVAL: Duration = Duration::from_secs(30);

/// Show a single warning toast when remaining time today is at or below this.
pub const WARNING_THRESHOLD_SECS: u64 = 300;

const DAY_MS: u64 = 24 * 60 * 60 * 1_000;

/// Pending offline days older than this are dropped before reporting.
pub const MAX_PENDING_AGE_MS: u64 = 14 * DAY_MS;

const MAX_REPORT_DAYS: usize = 14;
const MAX_SECONDS_PER_DAY: u64 = 86_400;
const MAX_CURFEW_WINDOWS: usize = 256;
const MAX_POLICY_DAYS: usize = 64;

/// Current wall-clock time as UTC epoch milliseconds.
pub fn now_utc_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum OfflineLockReason {
    #[serde(rename = "EMERGENCY_LOCK")]
    EmergencyLock,
    #[serde(rename = "MANUAL_LOCK")]
    ManualLock,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct OfflineCurfewWindow {
    pub from: u64,
    pub until: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct OfflineDayAllowance {
    pub from: u64,
    pub until: u64,
    #[serde(rename = "remainingSeconds")]
    pub remaining_seconds: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OfflinePolicy {
    #[serde(rename = "generatedAt")]
    pub generated_at: u64,
    #[serde(rename = "expiresAt")]
    pub expires_at: u64,
    pub locked: Option<OfflineLockReason>,
    pub curfews: Vec<OfflineCurfewWindow>,
    pub days: Vec<OfflineDayAllowance>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OfflineReportDay {
    pub at: u64,
    pub seconds: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OfflineReport {
    pub id: String,
    pub days: Vec<OfflineReportDay>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingDay {
    pub from: u64,
    pub until: u64,
    /// An observed UTC epoch ms instant inside `[from, until)` (used as `at`
    /// when frozen into an `OfflineReport`).
    pub at: u64,
    pub seconds: u64,
}

/// Reason a lock is due under offline rule 2.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LockDueReason {
    EmergencyLock,
    ManualLock,
    BedtimeCurfew,
    GlobalLimitExhausted,
}

impl LockDueReason {
    /// Warning wording matching `backend/src/ledger/rules.ts`.
    pub fn toast_message(self, device_noun: &str) -> String {
        match self {
            Self::EmergencyLock => "Screen time is currently locked by your parent.".to_string(),
            Self::ManualLock => "This device is currently locked by your parent.".to_string(),
            Self::BedtimeCurfew => {
                format!("Bedtime curfew is active. {} is locked.", device_noun)
            }
            Self::GlobalLimitExhausted => {
                format!(
                    "Daily screen time limit reached! Locking {}...",
                    device_noun
                )
            }
        }
    }
}

/// Snapshot persisted to `state.json` in `--managed` mode and read by the
/// Windows supervisor.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PersistedState {
    #[serde(default)]
    pub policy: Option<OfflinePolicy>,
    #[serde(default, rename = "pendingDays")]
    pub pending_days: Vec<PendingDay>,
    #[serde(default, rename = "pendingReport")]
    pub pending_report: Option<OfflineReport>,
    #[serde(default, rename = "reportSeq")]
    pub report_seq: u64,
}

/// Check that a report id matches the backend's `/^[A-Za-z0-9-]{1,64}$/`.
pub fn is_valid_report_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// Structural invariant check on an `OfflinePolicy`.
pub fn validate_offline_policy(policy: &OfflinePolicy) -> bool {
    if policy.expires_at == 0 || policy.expires_at < policy.generated_at {
        return false;
    }
    if policy.curfews.len() > MAX_CURFEW_WINDOWS || policy.days.len() > MAX_POLICY_DAYS {
        return false;
    }
    if policy.curfews.iter().any(|w| w.from >= w.until) {
        return false;
    }
    if policy.days.iter().any(|d| d.from >= d.until) {
        return false;
    }
    true
}

/// Validate a deserialized `PersistedState` loaded from disk.
pub fn validate_persisted_state(state: &PersistedState) -> bool {
    if let Some(ref p) = state.policy {
        if !validate_offline_policy(p) {
            return false;
        }
    }
    if state
        .pending_days
        .iter()
        .any(|d| d.from >= d.until || d.at < d.from || d.at >= d.until || d.seconds > MAX_SECONDS_PER_DAY)
    {
        return false;
    }
    if let Some(ref r) = state.pending_report {
        if !is_valid_report_id(&r.id) || r.days.len() > MAX_REPORT_DAYS {
            return false;
        }
        if r.days.iter().any(|d| d.seconds > MAX_SECONDS_PER_DAY) {
            return false;
        }
    }
    true
}

/// Parse an `OfflinePolicy` from untrusted JSON. Returns `None` if the JSON is
/// malformed or violates structural invariants.
pub fn parse_offline_policy(value: serde_json::Value) -> Option<OfflinePolicy> {
    let parsed: OfflinePolicy = serde_json::from_value(value).ok()?;
    if validate_offline_policy(&parsed) {
        Some(parsed)
    } else {
        None
    }
}

impl PersistedState {
    /// Total unaccepted offline seconds (both unsubmitted pending days and any
    /// in-flight frozen report) whose recorded instant falls in `[from, until)`.
    pub fn offline_seconds_in(&self, from: u64, until: u64) -> u64 {
        let pending: u64 = self
            .pending_days
            .iter()
            .filter(|d| d.at >= from && d.at < until)
            .map(|d| d.seconds)
            .sum();
        let in_flight: u64 = self
            .pending_report
            .as_ref()
            .map(|r| {
                r.days
                    .iter()
                    .filter(|d| d.at >= from && d.at < until)
                    .map(|d| d.seconds)
                    .sum()
            })
            .unwrap_or(0);
        pending.saturating_add(in_flight)
    }

    /// Remaining screen-time seconds for the day containing `now_utc_ms`,
    /// subtracting unaccepted offline seconds. Returns `(day_from, remaining)`
    /// or `None` when there is no policy, the policy has expired, `now_utc_ms`
    /// is outside the policy's days, or that day has a null limit.
    pub fn effective_remaining_seconds(&self, now_utc_ms: u64) -> Option<(u64, u64)> {
        let policy = self.policy.as_ref()?;
        if now_utc_ms >= policy.expires_at {
            return None;
        }
        let day = policy
            .days
            .iter()
            .find(|d| now_utc_ms >= d.from && now_utc_ms < d.until)?;
        let rem = day.remaining_seconds?;
        let used = self.offline_seconds_in(day.from, day.until);
        Some((day.from, rem.saturating_sub(used)))
    }

    /// Evaluate rule 2 at `now_utc_ms` (UTC epoch ms):
    /// lock is due when `locked` is set, or `now_utc_ms` is inside a curfew
    /// `[from, until)`, or the day containing `now_utc_ms` has a non-null
    /// `remainingSeconds` and offline seconds counted for that day are `>=` it.
    /// After `expiresAt` (`now_utc_ms >= expires_at`), or with no policy,
    /// nothing is due.
    pub fn lock_due(&self, now_utc_ms: u64) -> Option<LockDueReason> {
        let policy = self.policy.as_ref()?;
        if now_utc_ms >= policy.expires_at {
            return None;
        }
        if let Some(locked) = policy.locked {
            return Some(match locked {
                OfflineLockReason::EmergencyLock => LockDueReason::EmergencyLock,
                OfflineLockReason::ManualLock => LockDueReason::ManualLock,
            });
        }
        if policy
            .curfews
            .iter()
            .any(|w| now_utc_ms >= w.from && now_utc_ms < w.until)
        {
            return Some(LockDueReason::BedtimeCurfew);
        }
        if let Some(day) = policy
            .days
            .iter()
            .find(|d| now_utc_ms >= d.from && now_utc_ms < d.until)
        {
            if let Some(rem) = day.remaining_seconds {
                if self.offline_seconds_in(day.from, day.until) >= rem {
                    return Some(LockDueReason::GlobalLimitExhausted);
                }
            }
        }
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum SaveUrgency {
    PolicyUpdate = 1,
    Counting = 2,
    Immediate = 3,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedHeartbeat {
    pub elapsed_active_delta_seconds: u64,
    pub offline_report: Option<OfflineReport>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OfflineTickOutcome {
    pub is_offline: bool,
    pub counted_seconds: u64,
    pub lock_due: Option<LockDueReason>,
    pub lock_toast: Option<String>,
    pub warning_toast: Option<String>,
}

fn generate_report_id(now_utc_ms: u64, seq: u64) -> String {
    let rand_bits = RandomState::new().build_hasher().finish();
    format!("{:x}-{:x}-{:x}", now_utc_ms, seq, rand_bits)
}

/// In-memory controller combining the persisted offline state with monotonic
/// online/offline timing, active-time accounting, toast edge detection, and
/// disk write throttling.
pub struct OfflineState {
    data: PersistedState,
    interval_secs: u64,
    started_at_mono: Instant,
    last_ack_mono: Option<Instant>,
    /// Shared active-time watermark so no interval is ever counted both in a
    /// heartbeat and offline.
    last_active_mono: Instant,
    /// Last tick of the offline loop (updated even while online so the first
    /// offline tick measures only one interval).
    last_offline_tick_mono: Option<Instant>,
    /// Last offline lock reason seen, for showing one toast when a lock starts.
    last_offline_lock_due: Option<LockDueReason>,
    /// Day `from` timestamp for which the <=5-minute warning was already shown.
    warned_day_from: Option<u64>,
    last_saved_mono: Option<Instant>,
    dirty_urgency: Option<SaveUrgency>,
}

impl OfflineState {
    pub fn new(initial: PersistedState, now_mono: Instant, interval_secs: u64) -> Self {
        Self {
            data: initial,
            interval_secs: interval_secs.max(1),
            started_at_mono: now_mono,
            last_ack_mono: None,
            last_active_mono: now_mono,
            last_offline_tick_mono: None,
            last_offline_lock_due: None,
            warned_day_from: None,
            last_saved_mono: None,
            dirty_urgency: None,
        }
    }

    /// True when no valid `HEARTBEAT_ACK` has arrived for at least 15 seconds,
    /// counted from process start if none has arrived yet.
    pub fn is_offline(&self, now_mono: Instant) -> bool {
        let reference = self.last_ack_mono.unwrap_or(self.started_at_mono);
        now_mono.saturating_duration_since(reference) >= OFFLINE_TIMEOUT
    }

    /// Reset the active-time watermark after a system sleep/resume gap.
    pub fn reset_active_clock(&mut self, now_mono: Instant) {
        self.last_active_mono = now_mono;
        self.last_offline_tick_mono = Some(now_mono);
    }

    fn mark_dirty(&mut self, urgency: SaveUrgency) {
        self.dirty_urgency = Some(match self.dirty_urgency {
            Some(existing) => existing.max(urgency),
            None => urgency,
        });
    }

    fn prune_old_days(&mut self, now_utc_ms: u64) {
        let before_pending = self.data.pending_days.len();
        self.data.pending_days.retain(|d| {
            d.seconds > 0 && now_utc_ms.saturating_sub(d.at) <= MAX_PENDING_AGE_MS
        });
        if self.data.pending_days.len() != before_pending {
            self.mark_dirty(SaveUrgency::Counting);
        }

        if let Some(ref report) = self.data.pending_report {
            let all_stale = report.days.is_empty()
                || report
                    .days
                    .iter()
                    .all(|d| now_utc_ms.saturating_sub(d.at) > MAX_PENDING_AGE_MS);
            if all_stale {
                self.data.pending_report = None;
                self.mark_dirty(SaveUrgency::Immediate);
            }
        }
    }

    fn add_offline_seconds(&mut self, now_utc_ms: u64, delta: u64) {
        if delta == 0 {
            return;
        }

        let (from, until) = self
            .data
            .policy
            .as_ref()
            .filter(|p| now_utc_ms < p.expires_at)
            .and_then(|p| {
                p.days
                    .iter()
                    .find(|d| now_utc_ms >= d.from && now_utc_ms < d.until)
                    .map(|d| (d.from, d.until))
            })
            .unwrap_or_else(|| {
                let start = now_utc_ms - (now_utc_ms % DAY_MS);
                (start, start.saturating_add(DAY_MS))
            });

        if let Some(existing) = self
            .data
            .pending_days
            .iter_mut()
            .find(|d| d.from == from && d.until == until)
        {
            existing.seconds = existing
                .seconds
                .saturating_add(delta)
                .min(MAX_SECONDS_PER_DAY);
            existing.at = now_utc_ms;
        } else {
            self.data.pending_days.push(PendingDay {
                from,
                until,
                at: now_utc_ms,
                seconds: delta.min(MAX_SECONDS_PER_DAY),
            });
        }

        self.prune_old_days(now_utc_ms);
        self.mark_dirty(SaveUrgency::Counting);
    }

    fn freeze_report_if_needed(&mut self, now_utc_ms: u64) {
        self.prune_old_days(now_utc_ms);
        if self.data.pending_report.is_some() || self.data.pending_days.is_empty() {
            return;
        }

        self.data.pending_days.sort_by_key(|d| d.at);
        if self.data.pending_days.len() > MAX_REPORT_DAYS {
            let drop_count = self.data.pending_days.len() - MAX_REPORT_DAYS;
            self.data.pending_days.drain(0..drop_count);
        }

        let days: Vec<OfflineReportDay> = self
            .data
            .pending_days
            .drain(..)
            .map(|d| OfflineReportDay {
                at: d.at,
                seconds: d.seconds,
            })
            .collect();

        if days.is_empty() {
            return;
        }

        self.data.report_seq = self.data.report_seq.wrapping_add(1);
        let id = generate_report_id(now_utc_ms, self.data.report_seq);
        self.data.pending_report = Some(OfflineReport { id, days });
        self.mark_dirty(SaveUrgency::Immediate);
    }

    /// Called by the WebSocket loop right before sending a `HEARTBEAT`.
    ///
    /// While online, claims active delta since `last_active_mono` (capped at
    /// `2 * interval_secs`). While offline (e.g. first heartbeat after
    /// reconnecting, before any ACK has arrived), sends `0` active delta so
    /// the offline loop stays the sole accountant until an ACK confirms we are
    /// back online. Freezes any pending offline seconds into a report if none
    /// is currently in flight, and returns a clone of the active report to
    /// attach to the heartbeat.
    pub fn prepare_heartbeat(
        &mut self,
        now_mono: Instant,
        now_utc_ms: u64,
        is_idle: bool,
    ) -> PreparedHeartbeat {
        let elapsed_delta = if self.is_offline(now_mono) {
            0
        } else {
            let delta = if is_idle {
                0
            } else {
                now_mono
                    .saturating_duration_since(self.last_active_mono)
                    .as_secs()
                    .min(self.interval_secs.saturating_mul(2))
            };
            self.last_active_mono = now_mono;
            delta
        };

        self.freeze_report_if_needed(now_utc_ms);

        PreparedHeartbeat {
            elapsed_active_delta_seconds: elapsed_delta,
            offline_report: self.data.pending_report.clone(),
        }
    }

    /// Called by the WebSocket loop when a valid `HEARTBEAT_ACK` arrives.
    ///
    /// Applies `offlineReportAccepted` and `offlinePolicy` in one step so
    /// accepted seconds are neither double-counted nor dropped before the new
    /// policy takes effect. A malformed `offlinePolicy` is ignored with a
    /// warning and leaves the previous policy intact.
    pub fn on_heartbeat_ack(
        &mut self,
        now_mono: Instant,
        now_utc_ms: u64,
        raw_policy: Option<serde_json::Value>,
        accepted_report_id: Option<&str>,
    ) {
        self.last_ack_mono = Some(now_mono);
        self.last_offline_lock_due = None;

        let new_policy = match raw_policy {
            Some(val) => match parse_offline_policy(val) {
                Some(p) => Some(p),
                None => {
                    warn!("Ignoring malformed offlinePolicy payload in HEARTBEAT_ACK");
                    None
                }
            },
            None => None,
        };

        let accepted_match = match (accepted_report_id, self.data.pending_report.as_ref()) {
            (Some(ack_id), Some(pending)) if ack_id == pending.id => true,
            _ => false,
        };

        let prev_locked = self.data.policy.as_ref().and_then(|p| p.locked);

        if accepted_match {
            let accepted = self.data.pending_report.take().unwrap();
            self.mark_dirty(SaveUrgency::Immediate);

            if let Some(p) = new_policy {
                self.data.policy = Some(p);
            } else if let Some(ref mut cached) = self.data.policy {
                for entry in &accepted.days {
                    if let Some(day) = cached
                        .days
                        .iter_mut()
                        .find(|d| entry.at >= d.from && entry.at < d.until)
                    {
                        if let Some(ref mut rem) = day.remaining_seconds {
                            *rem = rem.saturating_sub(entry.seconds);
                        }
                    }
                }
            }
        } else if let Some(p) = new_policy {
            let urgency = if p.locked != prev_locked {
                SaveUrgency::Immediate
            } else {
                SaveUrgency::PolicyUpdate
            };
            self.data.policy = Some(p);
            self.mark_dirty(urgency);
        }

        if let Some((day_from, rem)) = self.data.effective_remaining_seconds(now_utc_ms) {
            if rem > WARNING_THRESHOLD_SECS && self.warned_day_from == Some(day_from) {
                self.warned_day_from = None;
            }
        }

        self.prune_old_days(now_utc_ms);
    }

    /// Called by the independent offline task every `heartbeat_interval_secs`.
    ///
    /// While online, updates only the offline tick timestamp and does nothing.
    /// While offline, counts active seconds (with the same idle and 2x-interval
    /// cap rules as heartbeats) and evaluates lock and 5-minute warning rules.
    pub fn on_offline_tick(
        &mut self,
        now_mono: Instant,
        now_utc_ms: u64,
        is_idle: bool,
        device_noun: &str,
    ) -> OfflineTickOutcome {
        if !self.is_offline(now_mono) {
            self.last_offline_tick_mono = Some(now_mono);
            self.last_offline_lock_due = None;
            return OfflineTickOutcome {
                is_offline: false,
                counted_seconds: 0,
                lock_due: None,
                lock_toast: None,
                warning_toast: None,
            };
        }

        let prev = self
            .last_active_mono
            .max(self.last_offline_tick_mono.unwrap_or(self.started_at_mono));
        let delta = if is_idle {
            0
        } else {
            now_mono
                .saturating_duration_since(prev)
                .as_secs()
                .min(self.interval_secs.saturating_mul(2))
        };
        self.last_active_mono = now_mono;
        self.last_offline_tick_mono = Some(now_mono);

        if delta > 0 {
            self.add_offline_seconds(now_utc_ms, delta);
        } else {
            self.prune_old_days(now_utc_ms);
        }

        let lock_due = self.data.lock_due(now_utc_ms);
        let lock_toast = match (self.last_offline_lock_due, lock_due) {
            (None, Some(reason)) => {
                self.mark_dirty(SaveUrgency::Immediate);
                Some(reason.toast_message(device_noun))
            }
            (Some(prev_reason), Some(new_reason)) if prev_reason != new_reason => {
                self.mark_dirty(SaveUrgency::Immediate);
                Some(new_reason.toast_message(device_noun))
            }
            _ => None,
        };
        self.last_offline_lock_due = lock_due;

        let mut warning_toast = None;
        if lock_due.is_none() {
            if let Some((day_from, rem)) = self.data.effective_remaining_seconds(now_utc_ms) {
                if rem > 0
                    && rem <= WARNING_THRESHOLD_SECS
                    && self.warned_day_from != Some(day_from)
                {
                    self.warned_day_from = Some(day_from);
                    let mins_left = rem.div_ceil(60);
                    warning_toast = Some(format!(
                        "Warning: You have {} minute{} of screen time remaining!",
                        mins_left,
                        if mins_left > 1 { "s" } else { "" }
                    ));
                }
            }
        }

        OfflineTickOutcome {
            is_offline: true,
            counted_seconds: delta,
            lock_due,
            lock_toast,
            warning_toast,
        }
    }

    /// If a disk write is due at `now_mono` according to the throttle rules
    /// (immediate on lock state or report changes, 15s while counting, 30s for
    /// policy updates), clears the dirty flag and returns a snapshot to write
    /// outside the mutex.
    pub fn take_save_snapshot(&mut self, now_mono: Instant) -> Option<PersistedState> {
        let urgency = self.dirty_urgency?;
        let due = match urgency {
            SaveUrgency::Immediate => true,
            SaveUrgency::Counting => self
                .last_saved_mono
                .map(|t| now_mono.saturating_duration_since(t) >= COUNTING_SAVE_INTERVAL)
                .unwrap_or(true),
            SaveUrgency::PolicyUpdate => self
                .last_saved_mono
                .map(|t| now_mono.saturating_duration_since(t) >= POLICY_SAVE_INTERVAL)
                .unwrap_or(true),
        };
        if !due {
            return None;
        }
        self.dirty_urgency = None;
        self.last_saved_mono = Some(now_mono);
        Some(self.data.clone())
    }

    #[cfg(test)]
    pub fn persisted(&self) -> &PersistedState {
        &self.data
    }
}

/// Independent tokio task enforcing offline policy and counting offline active
/// time every `interval_secs`. Never holds the mutex across an `.await`, a
/// platform call, or a disk write.
pub async fn run_offline_loop(
    state: Arc<Mutex<OfflineState>>,
    state_path: Option<PathBuf>,
    interval_secs: u64,
) {
    let mut interval = tokio::time::interval(Duration::from_secs(interval_secs.max(1)));
    // Consume the immediate first tick so the first real check runs one interval after start.
    interval.tick().await;

    loop {
        interval.tick().await;

        let locked_now = platform::is_locked();
        let idle_secs = platform::idle_seconds();
        let is_idle = counts_as_idle(idle_secs, locked_now);

        let now_mono = Instant::now();
        let now_ms = now_utc_ms();

        let (outcome, snapshot) = {
            let mut guard = match state.lock() {
                Ok(g) => g,
                Err(poisoned) => poisoned.into_inner(),
            };
            let out = guard.on_offline_tick(now_mono, now_ms, is_idle, platform::DEVICE_NOUN);
            let snap = if state_path.is_some() {
                guard.take_save_snapshot(now_mono)
            } else {
                None
            };
            (out, snap)
        };

        if let (Some(path), Some(snap)) = (state_path.as_deref(), snapshot) {
            save_state_file(path, &snap);
        }

        if !outcome.is_offline {
            continue;
        }

        if let Some(ref msg) = outcome.warning_toast {
            show_warning("Watchtower Alert", msg);
        }

        if let Some(reason) = outcome.lock_due {
            if let Some(ref msg) = outcome.lock_toast {
                show_warning("Watchtower Alert", msg);
            }
            if !locked_now {
                warn!(
                    "Offline enforcement: lock due ({:?}). Locking workstation!",
                    reason
                );
                platform::lock_device();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const T0_UTC: u64 = 1_800_000_000_000;

    fn sample_policy() -> OfflinePolicy {
        OfflinePolicy {
            generated_at: T0_UTC,
            expires_at: T0_UTC + 2 * DAY_MS,
            locked: None,
            curfews: vec![OfflineCurfewWindow {
                from: T0_UTC + 10_000,
                until: T0_UTC + 20_000,
            }],
            days: vec![
                OfflineDayAllowance {
                    from: T0_UTC,
                    until: T0_UTC + DAY_MS,
                    remaining_seconds: Some(600),
                },
                OfflineDayAllowance {
                    from: T0_UTC + DAY_MS,
                    until: T0_UTC + 2 * DAY_MS,
                    remaining_seconds: Some(3600),
                },
            ],
        }
    }

    fn secs(n: u64) -> Duration {
        Duration::from_secs(n)
    }

    #[test]
    fn curfew_edges_are_half_open() {
        let state = PersistedState {
            policy: Some(sample_policy()),
            ..Default::default()
        };
        assert_eq!(state.lock_due(T0_UTC + 9_999), None);
        assert_eq!(
            state.lock_due(T0_UTC + 10_000),
            Some(LockDueReason::BedtimeCurfew)
        );
        assert_eq!(
            state.lock_due(T0_UTC + 19_999),
            Some(LockDueReason::BedtimeCurfew)
        );
        assert_eq!(state.lock_due(T0_UTC + 20_000), None);
    }

    #[test]
    fn lock_precedence_and_expiry_and_no_policy() {
        // No policy -> nothing due.
        assert_eq!(PersistedState::default().lock_due(T0_UTC), None);

        // Emergency lock overrides curfew and limit, until expiresAt.
        let mut pol = sample_policy();
        pol.locked = Some(OfflineLockReason::EmergencyLock);
        let state = PersistedState {
            policy: Some(pol.clone()),
            ..Default::default()
        };
        assert_eq!(
            state.lock_due(T0_UTC + 15_000),
            Some(LockDueReason::EmergencyLock)
        );
        // At expiresAt - 1 still active; at expiresAt and after, nothing is due.
        assert_eq!(
            state.lock_due(pol.expires_at - 1),
            Some(LockDueReason::EmergencyLock)
        );
        assert_eq!(state.lock_due(pol.expires_at), None);
        assert_eq!(state.lock_due(pol.expires_at + 10_000), None);

        // Manual lock.
        pol.locked = Some(OfflineLockReason::ManualLock);
        let state = PersistedState {
            policy: Some(pol),
            ..Default::default()
        };
        assert_eq!(
            state.lock_due(T0_UTC + 15_000),
            Some(LockDueReason::ManualLock)
        );
    }

    #[test]
    fn limits_reached_offline_null_limits_and_day_rollover_at_until() {
        // Day 0 has 10s remaining, Day 1 has null (unlimited).
        let pol = OfflinePolicy {
            generated_at: T0_UTC,
            expires_at: T0_UTC + 2 * DAY_MS,
            locked: None,
            curfews: vec![],
            days: vec![
                OfflineDayAllowance {
                    from: T0_UTC,
                    until: T0_UTC + DAY_MS,
                    remaining_seconds: Some(10),
                },
                OfflineDayAllowance {
                    from: T0_UTC + DAY_MS,
                    until: T0_UTC + 2 * DAY_MS,
                    remaining_seconds: None,
                },
            ],
        };

        let mut st = PersistedState {
            policy: Some(pol),
            ..Default::default()
        };
        assert_eq!(st.lock_due(T0_UTC + 1_000), None);

        st.pending_days.push(PendingDay {
            from: T0_UTC,
            until: T0_UTC + DAY_MS,
            at: T0_UTC + 5_000,
            seconds: 9,
        });
        assert_eq!(st.lock_due(T0_UTC + 5_000), None);

        // Reaching 10s hits the limit on day 0.
        st.pending_days[0].seconds = 10;
        assert_eq!(
            st.lock_due(T0_UTC + DAY_MS - 1),
            Some(LockDueReason::GlobalLimitExhausted)
        );

        // At day0.until, day rolls over to day 1 (null limit -> never locks).
        assert_eq!(st.lock_due(T0_UTC + DAY_MS), None);
        st.pending_days.push(PendingDay {
            from: T0_UTC + DAY_MS,
            until: T0_UTC + 2 * DAY_MS,
            at: T0_UTC + DAY_MS + 1_000,
            seconds: 50_000,
        });
        assert_eq!(st.lock_due(T0_UTC + DAY_MS + 1_000), None);

        // Zero remainingSeconds locks immediately with 0 offline seconds.
        let zero_pol = OfflinePolicy {
            generated_at: T0_UTC,
            expires_at: T0_UTC + DAY_MS,
            locked: None,
            curfews: vec![],
            days: vec![OfflineDayAllowance {
                from: T0_UTC,
                until: T0_UTC + DAY_MS,
                remaining_seconds: Some(0),
            }],
        };
        let zero_st = PersistedState {
            policy: Some(zero_pol),
            ..Default::default()
        };
        assert_eq!(
            zero_st.lock_due(T0_UTC + 100),
            Some(LockDueReason::GlobalLimitExhausted)
        );
    }

    #[test]
    fn malformed_policy_is_ignored_and_keeps_previous_policy() {
        let t0 = Instant::now();
        let mut ctrl = OfflineState::new(PersistedState::default(), t0, 3);

        let valid_val = serde_json::to_value(sample_policy()).unwrap();
        ctrl.on_heartbeat_ack(t0 + secs(1), T0_UTC, Some(valid_val), None);
        assert_eq!(ctrl.persisted().policy, Some(sample_policy()));

        let malformed_cases = vec![
            json!("not-an-object"),
            json!({ "generatedAt": 100 }),
            json!({ "generatedAt": 100, "expiresAt": 50, "locked": null, "curfews": [], "days": [] }),
            json!({ "generatedAt": 100, "expiresAt": 200, "locked": "BOGUS", "curfews": [], "days": [] }),
            json!({ "generatedAt": 100, "expiresAt": 200, "locked": null, "curfews": [{"from": 150, "until": 150}], "days": [] }),
            json!({ "generatedAt": 100, "expiresAt": 200, "locked": null, "curfews": [], "days": [{"from": 200, "until": 100, "remainingSeconds": 10}] }),
            json!({ "generatedAt": 100, "expiresAt": 200, "locked": null, "curfews": [], "days": [{"from": 100, "until": 200, "remainingSeconds": -5}] }),
        ];

        for bad in malformed_cases {
            ctrl.on_heartbeat_ack(t0 + secs(2), T0_UTC, Some(bad), None);
            assert_eq!(
                ctrl.persisted().policy,
                Some(sample_policy()),
                "malformed policy must keep previous policy"
            );
        }
    }

    #[test]
    fn silent_socket_and_startup_timeout_trigger_offline_at_fifteen_seconds() {
        let t0 = Instant::now();
        let mut ctrl = OfflineState::new(
            PersistedState {
                policy: Some(sample_policy()),
                ..Default::default()
            },
            t0,
            3,
        );

        // Before 15s from process start (with no ACK yet): still online, does nothing.
        assert!(!ctrl.is_offline(t0));
        assert!(!ctrl.is_offline(t0 + secs(14)));
        let out = ctrl.on_offline_tick(t0 + secs(12), T0_UTC + 15_000, false, "PC");
        assert!(!out.is_offline);
        assert_eq!(out.lock_due, None);
        assert_eq!(out.counted_seconds, 0);

        // At 15s from process start: offline, counts 3s (15 - 12), triggers curfew lock + one toast.
        assert!(ctrl.is_offline(t0 + secs(15)));
        let out = ctrl.on_offline_tick(t0 + secs(15), T0_UTC + 15_000, false, "PC");
        assert!(out.is_offline);
        assert_eq!(out.counted_seconds, 3);
        assert_eq!(out.lock_due, Some(LockDueReason::BedtimeCurfew));
        assert_eq!(
            out.lock_toast.as_deref(),
            Some("Bedtime curfew is active. PC is locked.")
        );

        // Next tick while still in curfew: still lock_due, no duplicate toast.
        let out2 = ctrl.on_offline_tick(t0 + secs(18), T0_UTC + 18_000, false, "PC");
        assert_eq!(out2.lock_due, Some(LockDueReason::BedtimeCurfew));
        assert_eq!(out2.lock_toast, None);

        // Receive valid ACK -> back online.
        ctrl.on_heartbeat_ack(t0 + secs(20), T0_UTC + 20_000, None, None);
        assert!(!ctrl.is_offline(t0 + secs(34)));

        // Socket stays connected but silent for 15s (t=20 -> t=35): offline again!
        assert!(ctrl.is_offline(t0 + secs(35)));
    }

    #[test]
    fn no_double_counting_between_heartbeat_and_offline_and_caps_delta() {
        let t0 = Instant::now();
        let mut ctrl = OfflineState::new(
            PersistedState {
                policy: Some(sample_policy()),
                ..Default::default()
            },
            t0,
            3,
        );

        // Online: ACK at t=1.
        ctrl.on_heartbeat_ack(t0 + secs(1), T0_UTC + 1_000, None, None);

        // Online heartbeat at t=3 claims 3s; offline tick at t=4 does nothing.
        let hb1 = ctrl.prepare_heartbeat(t0 + secs(3), T0_UTC + 3_000, false);
        assert_eq!(hb1.elapsed_active_delta_seconds, 3);
        let off1 = ctrl.on_offline_tick(t0 + secs(4), T0_UTC + 4_000, false, "PC");
        assert!(!off1.is_offline);
        assert_eq!(off1.counted_seconds, 0);

        // Online heartbeat at t=6 claims 3s (6 - 3), NOT affected by offline tick at t=4!
        let hb2 = ctrl.prepare_heartbeat(t0 + secs(6), T0_UTC + 6_000, false);
        assert_eq!(hb2.elapsed_active_delta_seconds, 3);

        // Silent from t=1 onward; online offline-loop tick at t=13 keeps timing right.
        let _ = ctrl.on_offline_tick(t0 + secs(13), T0_UTC + 13_000, false, "PC");

        // At t=16 (>= 15s since ACK at t=1): offline!
        // Heartbeat sent while offline claims 0 so offline loop owns accounting.
        let hb_off = ctrl.prepare_heartbeat(t0 + secs(16), T0_UTC + 16_000, false);
        assert_eq!(hb_off.elapsed_active_delta_seconds, 0);

        // Offline tick at t=16 counts 3s (16 - 13).
        let off2 = ctrl.on_offline_tick(t0 + secs(16), T0_UTC + 16_000, false, "PC");
        assert!(off2.is_offline);
        assert_eq!(off2.counted_seconds, 3);

        // Idle offline tick counts 0.
        let off_idle = ctrl.on_offline_tick(t0 + secs(19), T0_UTC + 19_000, true, "PC");
        assert_eq!(off_idle.counted_seconds, 0);

        // Huge sleep gap (e.g. 100s) is capped at 2 * interval = 6s.
        let off_gap = ctrl.on_offline_tick(t0 + secs(119), T0_UTC + 119_000, false, "PC");
        assert_eq!(off_gap.counted_seconds, 6);

        // Reconnect: ACK arrives at t=120 -> back online.
        ctrl.on_heartbeat_ack(t0 + secs(120), T0_UTC + 120_000, None, None);
        // Heartbeat at t=122 claims only 3s since last_active_mono (119) -> zero overlap!
        let hb3 = ctrl.prepare_heartbeat(t0 + secs(122), T0_UTC + 122_000, false);
        assert_eq!(hb3.elapsed_active_delta_seconds, 3);
    }

    #[test]
    fn report_freezing_retry_new_id_and_drop_older_than_14_days() {
        let t0 = Instant::now();
        let mut ctrl = OfflineState::new(
            PersistedState {
                policy: Some(sample_policy()),
                ..Default::default()
            },
            t0,
            3,
        );

        // Count 3s offline at t=15 (T0_UTC + 1000).
        ctrl.on_offline_tick(t0 + secs(12), T0_UTC, false, "PC");
        ctrl.on_offline_tick(t0 + secs(15), T0_UTC + 1_000, false, "PC");

        // Heartbeat freezes pending_days into report #1.
        let hb1 = ctrl.prepare_heartbeat(t0 + secs(16), T0_UTC + 2_000, false);
        let rep1 = hb1.offline_report.expect("report #1 must be attached");
        assert!(is_valid_report_id(&rep1.id));
        assert_eq!(rep1.days.len(), 1);
        assert_eq!(rep1.days[0].seconds, 3);
        assert!(rep1.days[0].at >= T0_UTC && rep1.days[0].at < T0_UTC + DAY_MS);

        // More offline time counted while report #1 is still unaccepted must NOT mutate report #1.
        ctrl.on_offline_tick(t0 + secs(18), T0_UTC + 4_000, false, "PC");
        let hb2 = ctrl.prepare_heartbeat(t0 + secs(19), T0_UTC + 5_000, false);
        let rep1_retry = hb2.offline_report.expect("report #1 must be retried");
        assert_eq!(rep1_retry, rep1, "frozen report contents and id must not change");
        // Total offline seconds counted for day 0 includes both frozen (3) and new pending (3).
        assert_eq!(
            ctrl.persisted().offline_seconds_in(T0_UTC, T0_UTC + DAY_MS),
            6
        );

        // Wrong acceptance id keeps report #1 intact.
        ctrl.on_heartbeat_ack(t0 + secs(20), T0_UTC + 6_000, None, Some("wrong-id"));
        assert_eq!(ctrl.persisted().pending_report.as_ref(), Some(&rep1));

        // Accepting report #1 clears it, and the next heartbeat freezes the later 3s under a NEW id.
        ctrl.on_heartbeat_ack(t0 + secs(21), T0_UTC + 7_000, None, Some(&rep1.id));
        assert_eq!(ctrl.persisted().pending_report, None);
        let hb3 = ctrl.prepare_heartbeat(t0 + secs(24), T0_UTC + 10_000, false);
        let rep2 = hb3.offline_report.expect("report #2 must be frozen");
        assert_ne!(rep2.id, rep1.id);
        assert_eq!(rep2.days.len(), 1);
        assert_eq!(rep2.days[0].seconds, 3);

        // Days older than 14 days are dropped.
        let mut stale_ctrl = OfflineState::new(
            PersistedState {
                pending_days: vec![
                    PendingDay {
                        from: T0_UTC,
                        until: T0_UTC + DAY_MS,
                        at: T0_UTC + 1_000,
                        seconds: 100,
                    },
                    PendingDay {
                        from: T0_UTC + 14 * DAY_MS,
                        until: T0_UTC + 15 * DAY_MS,
                        at: T0_UTC + 14 * DAY_MS + 5_000,
                        seconds: 50,
                    },
                ],
                ..Default::default()
            },
            t0,
            3,
        );
        let hb_pruned =
            stale_ctrl.prepare_heartbeat(t0 + secs(1), T0_UTC + 14 * DAY_MS + 10_000, false);
        let rep_pruned = hb_pruned.offline_report.expect("fresh day kept");
        assert_eq!(rep_pruned.days.len(), 1);
        assert_eq!(rep_pruned.days[0].seconds, 50);
    }

    #[test]
    fn acceptance_and_policy_apply_in_one_step() {
        let t0 = Instant::now();
        let initial_pol = OfflinePolicy {
            generated_at: T0_UTC,
            expires_at: T0_UTC + DAY_MS,
            locked: None,
            curfews: vec![],
            days: vec![OfflineDayAllowance {
                from: T0_UTC,
                until: T0_UTC + DAY_MS,
                remaining_seconds: Some(100),
            }],
        };

        let mut ctrl = OfflineState::new(
            PersistedState {
                policy: Some(initial_pol.clone()),
                ..Default::default()
            },
            t0,
            3,
        );

        // Offline: count 6s (2 ticks), freeze report, then count 3 more seconds.
        ctrl.on_offline_tick(t0 + secs(12), T0_UTC + 1_000, false, "PC");
        ctrl.on_offline_tick(t0 + secs(15), T0_UTC + 4_000, false, "PC");
        ctrl.on_offline_tick(t0 + secs(18), T0_UTC + 7_000, false, "PC");
        let rep = ctrl
            .prepare_heartbeat(t0 + secs(19), T0_UTC + 8_000, false)
            .offline_report
            .unwrap();
        assert_eq!(rep.days[0].seconds, 6);

        // Count 3 more seconds while rep is still in flight.
        ctrl.on_offline_tick(t0 + secs(21), T0_UTC + 10_000, false, "PC");
        // Before acceptance: remaining = 100 - (6 + 3) = 91.
        assert_eq!(
            ctrl.persisted().effective_remaining_seconds(T0_UTC + 10_000),
            Some((T0_UTC, 91))
        );

        // Server accepts `rep` (6s) and sends updated policy whose remainingSeconds (94)
        // ALREADY includes those 6s. Applying both in one step leaves remaining = 94 - 3 = 91.
        let server_pol = OfflinePolicy {
            generated_at: T0_UTC + 11_000,
            expires_at: T0_UTC + DAY_MS,
            locked: None,
            curfews: vec![],
            days: vec![OfflineDayAllowance {
                from: T0_UTC,
                until: T0_UTC + DAY_MS,
                remaining_seconds: Some(94),
            }],
        };
        ctrl.on_heartbeat_ack(
            t0 + secs(22),
            T0_UTC + 11_000,
            Some(serde_json::to_value(&server_pol).unwrap()),
            Some(&rep.id),
        );
        assert_eq!(ctrl.persisted().pending_report, None);
        assert_eq!(
            ctrl.persisted().effective_remaining_seconds(T0_UTC + 11_000),
            Some((T0_UTC, 91))
        );

        // Freeze the remaining 3s into report #2 and accept it WITHOUT a new policy:
        // cached policy should still subtract the accepted 3s -> remaining = 91.
        let rep2 = ctrl
            .prepare_heartbeat(t0 + secs(25), T0_UTC + 14_000, false)
            .offline_report
            .unwrap();
        assert_eq!(rep2.days[0].seconds, 3);
        ctrl.on_heartbeat_ack(t0 + secs(26), T0_UTC + 15_000, None, Some(&rep2.id));
        assert_eq!(
            ctrl.persisted().effective_remaining_seconds(T0_UTC + 15_000),
            Some((T0_UTC, 91))
        );
    }

    #[test]
    fn five_minute_warning_and_limit_lock_toasts_fire_once() {
        let t0 = Instant::now();
        let pol = OfflinePolicy {
            generated_at: T0_UTC,
            expires_at: T0_UTC + DAY_MS,
            locked: None,
            curfews: vec![],
            days: vec![OfflineDayAllowance {
                from: T0_UTC,
                until: T0_UTC + DAY_MS,
                remaining_seconds: Some(303),
            }],
        };
        let mut ctrl = OfflineState::new(
            PersistedState {
                policy: Some(pol),
                ..Default::default()
            },
            t0,
            3,
        );

        ctrl.on_offline_tick(t0 + secs(12), T0_UTC + 1_000, false, "Mac");
        // First offline tick counts 3s -> 300s left -> 5-minute warning fires once!
        let out1 = ctrl.on_offline_tick(t0 + secs(15), T0_UTC + 4_000, false, "Mac");
        assert_eq!(out1.lock_due, None);
        assert_eq!(
            out1.warning_toast.as_deref(),
            Some("Warning: You have 5 minutes of screen time remaining!")
        );

        // Next tick counts 3s -> 297s left -> warning does NOT repeat.
        let out2 = ctrl.on_offline_tick(t0 + secs(18), T0_UTC + 7_000, false, "Mac");
        assert_eq!(out2.warning_toast, None);

        // Exhaust the remaining time -> lock starts and shows one toast with Mac wording.
        ctrl.data.pending_days[0].seconds = 300;
        let out3 = ctrl.on_offline_tick(t0 + secs(21), T0_UTC + 10_000, false, "Mac");
        assert_eq!(out3.lock_due, Some(LockDueReason::GlobalLimitExhausted));
        assert_eq!(
            out3.lock_toast.as_deref(),
            Some("Daily screen time limit reached! Locking Mac...")
        );
        let out4 = ctrl.on_offline_tick(t0 + secs(24), T0_UTC + 13_000, false, "Mac");
        assert_eq!(out4.lock_due, Some(LockDueReason::GlobalLimitExhausted));
        assert_eq!(out4.lock_toast, None);
    }

    #[test]
    fn persistence_throttling_rules() {
        let t0 = Instant::now();
        let mut ctrl = OfflineState::new(PersistedState::default(), t0, 3);
        let pol = sample_policy();
        let pol_val = serde_json::to_value(&pol).unwrap();

        // First policy saves immediately (no prior save).
        ctrl.on_heartbeat_ack(t0 + secs(1), T0_UTC, Some(pol_val.clone()), None);
        assert!(ctrl.take_save_snapshot(t0 + secs(1)).is_some());

        // Routine policy refresh throttled to 30s.
        ctrl.on_heartbeat_ack(t0 + secs(10), T0_UTC, Some(pol_val.clone()), None);
        assert!(ctrl.take_save_snapshot(t0 + secs(10)).is_none());
        assert!(ctrl.take_save_snapshot(t0 + secs(30)).is_none());
        assert!(ctrl.take_save_snapshot(t0 + secs(31)).is_some());

        // Lock state change saves at once even 1s after previous save.
        let mut locked_pol = pol.clone();
        locked_pol.locked = Some(OfflineLockReason::ManualLock);
        ctrl.on_heartbeat_ack(
            t0 + secs(32),
            T0_UTC,
            Some(serde_json::to_value(&locked_pol).unwrap()),
            None,
        );
        assert!(ctrl.take_save_snapshot(t0 + secs(32)).is_some());

        // Counting offline seconds throttled to 15s (unlocked policy so lock doesn't trigger immediate save).
        let mut unlocked_pol = pol.clone();
        unlocked_pol.curfews.clear();
        ctrl.on_heartbeat_ack(
            t0 + secs(33),
            T0_UTC,
            Some(serde_json::to_value(&unlocked_pol).unwrap()),
            None,
        );
        assert!(ctrl.take_save_snapshot(t0 + secs(33)).is_some());

        // Go offline at t=48 (33 + 15): counts 3s -> 15s since last save at t=33 -> saves!
        ctrl.on_offline_tick(t0 + secs(45), T0_UTC + 1_000, false, "PC");
        ctrl.on_offline_tick(t0 + secs(48), T0_UTC + 4_000, false, "PC");
        assert!(ctrl.take_save_snapshot(t0 + secs(48)).is_some());

        // Next counting tick at t=51 (3s after save) -> throttled until t=63.
        ctrl.on_offline_tick(t0 + secs(51), T0_UTC + 7_000, false, "PC");
        assert!(ctrl.take_save_snapshot(t0 + secs(51)).is_none());
        assert!(ctrl.take_save_snapshot(t0 + secs(62)).is_none());
        assert!(ctrl.take_save_snapshot(t0 + secs(63)).is_some());

        // Freezing a report saves at once even 1s later.
        let _ = ctrl.prepare_heartbeat(t0 + secs(64), T0_UTC + 20_000, false);
        assert!(ctrl.take_save_snapshot(t0 + secs(64)).is_some());
    }

    #[test]
    fn report_ids_do_not_repeat_across_restarts() {
        let t0 = Instant::now();
        let make_report_id = || {
            let mut ctrl = OfflineState::new(PersistedState::default(), t0, 3);
            ctrl.on_offline_tick(t0 + secs(12), T0_UTC, false, "PC");
            ctrl.on_offline_tick(t0 + secs(15), T0_UTC + 3_000, false, "PC");
            ctrl.prepare_heartbeat(t0 + secs(16), T0_UTC + 4_000, false)
                .offline_report
                .expect("report must exist")
                .id
        };
        let id1 = make_report_id();
        let id2 = make_report_id();
        assert!(is_valid_report_id(&id1));
        assert!(is_valid_report_id(&id2));
        assert_ne!(id1, id2);
    }
}
