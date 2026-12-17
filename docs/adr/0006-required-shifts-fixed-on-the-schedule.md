# Required shifts and shift maximum are fixed on the schedule

A person's required shifts and shift maximum used to live only on the person, and settlement read their current values whenever it was redone. So changing someone's requirement for one schedule block quietly changed how every other schedule of theirs would settle the next time its assignments changed. We decided each schedule keeps its own copy of every included person's required shifts and shift maximum. Each person's own values become their usual values, and a new schedule starts from them. The admin can adjust them for that schedule while building it, and that schedule's generator run and settlement only ever use its own copy.

## Considered Options

- **Edit the person's own values from the build-schedule modal**: a shortcut to the roster fields. It keeps one source of truth, but a one-block change (part-time for a month) leaks into the settlement of every other schedule.
- **Fix them on the schedule** (chosen): history keeps meaning what it meant when it was worked, the same reasoning as ADR 0005.

## Consequences

- Changing a person's usual values in the roster affects only schedules built afterwards.
- Schedules built before this decision were given each included person's values as they stood at migration, so their settlement didn't move.
- For now the copy can only be set while the schedule is built (or rebuilt), not edited afterwards.

> The shift maximum was later removed (ADR 0012). Required shifts are still fixed on the schedule.
