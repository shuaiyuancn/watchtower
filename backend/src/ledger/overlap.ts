/**
 * Merges overlapping use across a child's linked devices by wall-clock time.
 *
 * Each active heartbeat from a device covers the half-open wall-clock interval
 * [nowMs - deltaSeconds * 1000, nowMs). Only the portion of that interval not
 * already covered by another device linked to the same child is added to the
 * child's total, category, or app usage.
 *
 * Tracking intervals per device (and subtracting only *other* devices'
 * intervals) ensures that:
 * - Two or more devices active at the same wall-clock time count once.
 * - Sequential heartbeats from a single device never lose time to network
 *   jitter or tight loop timestamps.
 */

interface Interval {
  start: number;
  end: number;
}

interface BucketState {
  byDevice: Map<string, Interval[]>;
  remainderMs: number;
}

// Heartbeat deltas are capped at 60s, so intervals older than 5 minutes can
// never overlap a newly arriving heartbeat.
const PRUNE_WINDOW_MS = 5 * 60 * 1000;

function mergeIntervals(intervals: Interval[]): Interval[] {
  if (intervals.length <= 1) return intervals.slice();
  const sorted = intervals.slice().sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Interval[] = [{ start: sorted[0].start, end: sorted[0].end }];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    const last = merged[merged.length - 1];
    if (cur.start <= last.end) {
      if (cur.end > last.end) last.end = cur.end;
    } else {
      merged.push({ start: cur.start, end: cur.end });
    }
  }
  return merged;
}

/**
 * Return the total milliseconds of [start, end) not covered by `covered`
 * (which must already be sorted and merged).
 */
function uncoveredDurationMs(start: number, end: number, covered: Interval[]): number {
  if (end <= start) return 0;
  let cursor = start;
  let uncovered = 0;

  for (const iv of covered) {
    if (iv.end <= cursor) continue;
    if (iv.start >= end) break;
    if (iv.start > cursor) {
      uncovered += iv.start - cursor;
    }
    if (iv.end > cursor) {
      cursor = iv.end;
    }
    if (cursor >= end) break;
  }

  if (cursor < end) {
    uncovered += end - cursor;
  }
  return uncovered;
}

export class OverlapTracker {
  // childId -> date -> bucketKey -> BucketState
  private state: Map<string, Map<string, Map<string, BucketState>>> = new Map();

  /**
   * Record an active interval [startMs, endMs) for `deviceId` in `bucketKey`
   * (e.g. "total", "cat:Games", "app:chrome.exe") on `date` for `childId`.
   *
   * Returns the whole seconds to add to the child's counter (carrying any
   * sub-second remainder across heartbeats to avoid rounding drift).
   */
  public recordInterval(
    childId: string,
    date: string,
    bucketKey: string,
    deviceId: string,
    startMs: number,
    endMs: number
  ): number {
    if (endMs <= startMs) return 0;

    let byDate = this.state.get(childId);
    if (!byDate) {
      byDate = new Map();
      this.state.set(childId, byDate);
    }

    // Drop stale dates so memory stays bounded across day rollovers.
    if (byDate.size > 2) {
      for (const d of byDate.keys()) {
        if (d !== date) byDate.delete(d);
      }
    }

    let byBucket = byDate.get(date);
    if (!byBucket) {
      byBucket = new Map();
      byDate.set(date, byBucket);
    }

    let bucket = byBucket.get(bucketKey);
    if (!bucket) {
      bucket = { byDevice: new Map(), remainderMs: 0 };
      byBucket.set(bucketKey, bucket);
    }

    const cutoff = endMs - PRUNE_WINDOW_MS;

    // Gather and prune intervals from all OTHER devices of this child.
    const otherRaw: Interval[] = [];
    for (const [otherId, list] of bucket.byDevice) {
      const pruned = list.filter((iv) => iv.end > cutoff);
      if (pruned.length === 0) {
        bucket.byDevice.delete(otherId);
        continue;
      }
      if (pruned.length !== list.length) {
        bucket.byDevice.set(otherId, pruned);
      }
      if (otherId !== deviceId) {
        for (const iv of pruned) otherRaw.push(iv);
      }
    }

    const otherMerged = mergeIntervals(otherRaw);
    const uncoveredMs = uncoveredDurationMs(startMs, endMs, otherMerged);

    // Record this device's interval so future heartbeats from other devices see it.
    const own = bucket.byDevice.get(deviceId) || [];
    own.push({ start: startMs, end: endMs });
    bucket.byDevice.set(deviceId, mergeIntervals(own));

    const totalMs = bucket.remainderMs + uncoveredMs;
    const addedSeconds = Math.floor(totalMs / 1000);
    bucket.remainderMs = totalMs % 1000;
    return addedSeconds;
  }

  public clearChild(childId: string): void {
    this.state.delete(childId);
  }
}
