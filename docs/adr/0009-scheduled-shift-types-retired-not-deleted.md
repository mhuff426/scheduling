# Scheduled shift types are retired, not deleted

Shifts of a deleted shift type never count, and the type's name and times go with it. So deleting a type that saved schedules hold would silently change everyone's counting shifts in those schedules, finished ones included, with no re-settlement (ADR 0004) to match. That is the same harm ADR 0005 rules out for changing standby. We decided a shift type that has been scheduled (as ADR 0005 defines it: a saved schedule has a person on a shift of that type) can't be deleted. Instead the admin retires it. A retired type is left out of every schedule built from then on, a rebuild included, and hidden from the admin's shift type list, while the schedules that already hold it keep showing it, counting it and trading it as before. A type that was never scheduled is still deleted outright.

## Considered Options

- **Refuse the delete**: history is safe, but the type stays in the Build picker forever and has to be left out by hand on every new schedule.
- **Delete, but keep a tombstone of the counting rule**: counts survive, but schedules lose the type's name and times and show a bare placeholder.
- **Retire** (chosen): history keeps meaning what it meant when it was worked, and the type gets out of the admin's way.

## Consequences

- Retire is its own command and action. Delete on a scheduled type is refused with a reason, so a stale screen can't delete one.
- Retiring can't be undone in the app yet, so the admin confirms it first. Un-retiring is a separate, later workflow.
- Retired types aren't shown on the admin screen, so they can't be edited. A new type may reuse a retired type's name.
- Types deleted before this decision stay deleted. Their shifts keep not counting, and nothing is re-settled.
