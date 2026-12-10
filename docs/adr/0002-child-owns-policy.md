# The child owns the policy, not the device

We decided on 2026-12-10 that limits, bedtime, app rules, bonus time and the emergency lock belong to a child, and that every device linked to that child shares them and one usage record. A child who switched computers used to start a fresh allowance on each one, and per-device limits could not stop that. Time spent on two linked devices at once counts once, so the shared record measures the child's time and not the sum of device time.

Linking a device to a child is optional. An unlinked device has no limits: it is monitored and can be locked by hand, and it raises an alert when it first connects, because a device whose ID changes would otherwise slip out of its child's limits without anyone noticing.

## Considered options

- **A child-level limit added on top of per-device policies.** We rejected it because it leaves two places to edit limits and two answers to "how much time is left".
- **Mandatory linking with a default child.** We rejected it because every new device would quietly inherit the default child's limits, even a device that belongs to someone else.
- **Counting overlapping use on every device.** We rejected it because it charges the child twice for a game left running on a second computer.

## Consequences

- The day boundary and bedtime follow the child's time zone, not each device's clock.
- Moving a device to another child leaves the usage it already recorded with its old owner.
- Migration puts every existing device under one child named "Child", with the policy of the most recently active device. That child's usage on migration day starts from the highest device total for that day.
