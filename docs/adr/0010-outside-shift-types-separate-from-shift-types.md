# Outside shift types are separate from shift types

People sometimes work shifts elsewhere (another unit, the ER) that must never be scheduled over. The obvious model is an "external" flag on shift type, since both have times and allowed roles. We decided outside shift types are their own list instead. A shift type is something a schedule is made of: its frequency, staff required, runs, standby flag and retirement (ADR 0005, ADR 0009) mean nothing for an outside shift. With a flag, every place that builds, counts, settles or trades schedules would need to remember to skip flagged types, and one that forgot would fill seats, count shifts or offer trades on shifts nobody here works.

## Considered Options

- **Flag on shift type**: one admin list, but every schedule path has to filter it, and the shift-type rules leak into something they don't fit.
- **Free-form times on each outside shift**: no list to maintain, but every entry is retyped, and roles can't steer who records what.
- **Separate outside shift types** (chosen): fixed times and roles to pick from, and nothing on the schedule side can mistake one for a shift type.
