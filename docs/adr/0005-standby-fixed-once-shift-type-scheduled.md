# Standby is fixed once a shift type is scheduled

Whether a shift is a standby shift is set on its shift type, and it decides whether every shift of that type counts toward required shifts and the shift maximum. Changing it on a type that's already in use would change the counts, and so the settlement, of every schedule holding that type, finished ones included. We decided the standby setting can't change once any saved schedule has a person assigned to a shift of that type. An edit that changes it is refused with a reason, and the admin makes a new shift type instead. Other fields can still be edited.

## Considered Options

- **Allow it and re-settle lazily** (what editing a weight did before): under ADR 0004 each schedule only re-settles when its assignments next change, so stored charges and live counts disagree until then, possibly forever for finished schedules.
- **Allow it and re-settle every affected schedule immediately**: keeps settlement consistent, but moves people's balances for schedules that are long over because of a settings edit nobody made to those schedules.
- **Lock it** (chosen): history keeps meaning what it meant when it was worked.

## Consequences

- Unfilled slots and generated schedules that haven't been saved don't lock a shift type. Nobody holds those shifts, so a later fill just counts by whatever the setting is then.
- Deleting a scheduled shift type would have the same effect on past counts (shifts of a deleted type never count), so a scheduled type is retired instead (ADR 0009).

> The shift maximum was later removed (ADR 0012). The standby setting now decides only whether a shift counts toward required shifts.
