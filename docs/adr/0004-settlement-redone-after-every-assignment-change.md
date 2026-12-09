# Settlement is redone after every assignment change

A schedule's settlement used to be fixed when it was generated: the generator made the shortfall charges, a claimed giveaway added its own charge and trimmed the giver's election, and admin reassigns and swaps changed who works what without touching either. So a reassign or swap could leave someone short with no charge, or with an extra-day election bigger than their extra days. That is the gap ADR 0001 left open ("that schedule's settlement has to cope with it"). We decided settlement is redone from the schedule's current assignments whenever they change, by one shared settlement module that the generator, giveaways, reassign and swaps all go through. The alternatives were to keep generation charges fixed and leave later shortfalls uncovered, or to keep them fixed and add a new charge cause for admin changes. Both leave a schedule's settlement depending on the order things happened in rather than on who works what.

## Consequences

- **Shortfall** charges are live: recomputed earliest must-off day first from the schedule as it stands, and added or removed as assignments change. **Giveaway** and **legacy** charges never move, and they count toward required shifts before shortfall charges are worked out.
- When a change leaves someone fewer extra days than they elected, the election is trimmed in the giveaway order: incentive pay first, then the earlier vacation year as far as its balance allows, then the later year.
- A change that would cause an overdrawn year gives an admin reassign an eligibility warning to confirm, and refuses a swap. Swap pickers leave such swaps out, and the final step checks again.
- A person is notified when someone else's action (an admin reassign, or the other side completing a swap) changes their charges or election.
- Existing schedules are not re-settled at startup. Each one is re-settled the next time its assignments change, so nobody's balance moves without an action on that schedule.
- The generator's charge prediction and its final settle use the same settlement function, so they can't disagree.
