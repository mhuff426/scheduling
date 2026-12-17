# The generator gives no one more than their required shifts

Each person used to have a shift maximum per schedule as well as required shifts. The generator could hand out extra counting shifts up to that maximum, and required shifts were lowered to it when it was smaller. In practice admins set the maximum equal to the requirement, so it was a second number that only mirrored the first, and when there weren't enough shifts to go round the generator left the open shifts wherever its day-by-day fill ran out. We decided to remove the shift maximum. The generator gives each person at most their required shifts, and any seat beyond that is left as an open shift for people to pick up themselves, which makes it an extra day. Trades and admin reassigns may still take someone past their required shifts, as before. This replaces the shift-maximum half of ADR 0006; required shifts are still fixed on the schedule.

## Consequences

- When a block has more counting seats than required shifts, the generator uses pacing so its open shifts are spread across the block instead of left at its end.
- The Build confirmation shows how many seats will be left open.
- Schedules saved before this decision weren't migrated. They were deleted rather than having their required shifts raised to match.
