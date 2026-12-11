# How the schedule generator works

`generateSchedule` (`server/scheduler.ts`) builds a schedule for one schedule block. It turns the included shift types into seats, fills them one day at a time with a greedy ranking, repairs the result so fewer people end up short, and then charges vacation for whatever shortfall remains.

This document describes what the generator does **today**, the rules it follows, where it surprises people, and where it falls short. It is the first deliverable of #39. Changing the behaviour is out of scope here: each gap at the end is a candidate for its own issue.

**Not covered here:** trades, giveaways, extra-day elections, and admin reassigns after the build. Those use the same eligibility and settlement modules, but the generator itself never runs them.

---

## Glossary

Domain terms are defined in [`GLOSSARY.md`](../GLOSSARY.md). They are restated here in one line, so this document can be read on its own. Terms marked *(internal)* exist only inside the generator.

### Domain terms (see GLOSSARY.md)

| Term | In one line |
|---|---|
| **Schedule block** | One run of the cadence; a schedule covers exactly one. |
| **Included shift types** | The shift types chosen for this schedule; others get no shifts. |
| **Contractor shift** | A seat held by an outside contractor; the generator leaves it alone. |
| **Rebuild** | Replacing a not-yet-started schedule with a newly built one. |
| **Counting shift** / **Standby shift** | Counting shifts count toward required shifts and the shift maximum; standby shifts don't. |
| **Required shifts** | Counting shifts a person owes in this schedule (capped at their shift maximum). |
| **Shift maximum** | The most counting shifts the generator will give a person in this schedule. |
| **Must-off day** | A day a person asked to be off; it may be covered by a vacation charge. |
| **Unaffordable must-off day** | A must-off day in a vacation year where the person's must-off days outnumber their year balance; the generator may schedule over it. |
| **Preferred-off day** | A day a person would like off; honoured when someone else can cover, never charged. |
| **Claim strength** | How strongly a preferred-off (or unaffordable must-off) day resists being scheduled over. |
| **Preference standing** | A person's long-run claim strength, from how much they asked for in recent blocks. |
| **Outlier cap** | Preferred-off days far beyond the roster norm in one block are demoted to a weak claim. |
| **Heavy asker** | Someone asking well above the roster in a block; their preferred-off days may be taken to save someone else a charge. |
| **Run** | Consecutive days one person works the same shift type, kept between its shortest and longest run. |
| **Recovery days** | Days off owed after a stretch of worked days (1 after 2–4 days, 2 after 5+); soft. |
| **Workable holiday** | A holiday that still has shifts; shared fairly across the calendar year. |
| **Open shift** | A seat no one was eligible for. |
| **Hard rule** | A rule no assignment may break (role, started, not away, one shift a day, 8 h rest). |
| **Eligible** | Breaks no hard rule and nothing the caller's policy blocks on. |
| **Consecutive-night limit** | The most overnight shifts in a row the generator will assign a person. |
| **Schedulable day** | A day with a shift where the person has started, isn't away, and has no must-off day except an unaffordable one. |
| **Shortfall** | How many counting shifts a person is below their required shifts. |
| **Uncovered shortfall** | The part of a shortfall no vacation charge covers (no unworked must-off day, or no balance); the person just works fewer shifts. |
| **Vacation charge** | One vacation day taken from a year balance to cover a shortfall. |
| **Year balance** | Vacation allowance + elected vacation − charges, for one vacation year. |
| **Settlement** | Turning a schedule's outcome into charges, extra days and balances. |

### Internal terms

| Term | Meaning |
|---|---|
| **Slot** | One seat to fill: a date and a shift type. A shift needing 3 people on a day is 3 slots. |
| **Claim** | The claim strength of a person on one date: 0 for no preference, otherwise the strength of their preferred-off or unaffordable must-off day. Code: `claimOf`. |
| **Effective claim** | A person's claim, set to 0 when they are themselves at risk of a vacation charge. Code: `effectiveClaim`. |
| **Charge-risk model** | A running prediction of each person's vacation charge as the schedule fills in. It covers their shortfall with the must-off days they haven't worked, through the same calculation the settle step (step 9) uses, so the prediction and the settled charges can't disagree. Code: `predictedCharge` (via `shortfallChargesOf`), `atRiskNow`. |
| **Slack** | How many schedulable days a person has left, from this date to the end of the block, beyond what they still need to reach their required shifts. Lower slack means more urgent. |
| **Run urgency** | How a day's slots are ordered before they are filled: runs below their minimum first, ungrouped shift types last. |
| **Single-hop repair** | Moving one counting shift directly from someone above their required shifts to someone below theirs. Code: `trySingleHop`. |
| **Rescue chain** | A bounded, recursive move: take a shift from a donor, then find that donor a replacement, and so on. Used only to prevent vacation charges. Code: `tryRescue`. |
| **Protected day** | A donor's full-strength preferred-off day, from someone who isn't a heavy asker. Rescue chains never take a shift on it. |
| **Rotation cursor** | A counter that carries over between builds, so exact ties don't always go to the same people. Code: `db.meta.rotationCursor`. |

---

## Inputs and outputs

**In** (from `db` plus the admin's build choices):

- **People:** the included people (`userIds`), each with this schedule's required shifts and shift maximum (`personValues`, ADR 0006), roles, start date and consecutive-night limit.
- **Shifts:** the included shift types (`shiftTypeIds`), with their days, headcount, times, standby flag and run range (`minRun`/`maxRun`), plus contractor shifts, whose seats are removed before filling.
- **Time off:** must-off days (`timeOff` type `vacation`), preferred-off days (`timeOff` type `preferred`) and away time.
- **Holidays:** non-workable ones remove the day's slots; workable ones drive holiday fairness, with `settings.holidaysRequiredPerYear`.
- **History:** every other saved schedule, used for year balances, holiday counts and preference standing. The rotation cursor.

**Out:**

- `assignments`, and `unfilled` (the open shifts).
- `vacationCharges`, all with cause `shortfall`.
- `warnings` and `counts`, from `summarizeSchedule`.
- `preferenceStats`: this block's preferred-off ask counts, stored on the schedule so later blocks can compute standing from it.
- `nextRotationCursor`.

---

## Rules

### Hard limits (the generator never breaks these)

Eligibility comes from `checkEligibility` in `server/eligibility.ts`, called with `GENERATOR_POLICY` (ADR 0001):

| Check | Generator policy |
|---|---|
| Person has a role the shift allows | always blocks (hard rule) |
| Person has started | always blocks (hard rule) |
| Person isn't on away time | always blocks (hard rule) |
| No other shift that day | always blocks (hard rule) |
| 8 hours of rest either side of every held shift | always blocks (hard rule) |
| Affordable must-off day | **blocks** |
| Unaffordable must-off day | **ignored** (it's handled by ranking instead, via a strong claim) |
| Consecutive-night limit (all overnight types together) | **blocks** |
| Shift maximum (counting shifts only) | **blocks** |

Other callers use other policies: admin reassign *warns* on the limits, and a trade *ignores* the night limit and the shift maximum. So a schedule can legitimately end up outside these limits after the build.

### Soft goals, in the order the greedy pass actually applies them

The comment at the top of `scheduler.ts` lists the goals in a different order from the code. This list is what the comparator in `fillSlot` does (see [the greedy pass](#6-greedy-fill-day-by-day)):

1. **Fill every slot.** A slot goes unfilled only when no one is eligible.
2. **Respect claims:** don't schedule people on their preferred-off or unaffordable must-off days, unless they are at risk of a charge themselves.
3. **Holiday fairness** on workable holidays.
4. **Keep runs going** until they reach their minimum length.
5. **Reach required shifts** (reversed for standby slots).
6. **Charge avoidance:** whoever has the least slack goes first.
7. **Run shape:** continue runs within their range, and rotate people off at the maximum.
8. **Recovery days.**
9. **Spread** each run-grouped shift type across the team, and avoid starting a run just before someone's preferred-off day.
10. **Balance:** standby duty, overnight shifts and counting shifts.
11. **Rotation** breaks exact ties.

After the greedy pass, the repair passes push hardest on required shifts and vacation charges, at the cost of goals 3 and 7–10.

---

## The pipeline, step by step

```mermaid
flowchart TD
  A[1. Build slots<br/>drop closed holidays + contractor seats] --> B[2. Affordability<br/>unaffordable must-offs become strong claims]
  B --> C[3. Preference claims<br/>outlier cap x standing]
  C --> D[4. Required shifts, capped at shift maximums]
  D --> E[5. Seed holiday counts from other schedules]
  E --> F[6. Greedy fill, day by day<br/>slots ordered by run urgency, candidates by tie-break list]
  F --> G[7. Single-hop repair to a fixpoint]
  G --> H{8. Anyone still predicted<br/>to be charged?}
  H -- yes --> I[Rescue chains<br/>depth 3, fan-out 8, budget 1200]
  I -- progress --> G
  I -- no progress --> J
  H -- no --> J[9. Settle vacation<br/>shortfall charges on unworked must-off days]
  J --> K[10. summarizeSchedule<br/>counts + warnings]
```

### 1. Slots

`scheduleSlots` (`shared/slots.ts`) creates one slot per seat for every included shift type on every day it is due. A daily shift is due every day; a weekly one on its day of the week. A shift needs `staffRequired` seats, at least 1. Days that are non-workable holidays get no slots. `withoutContractorShifts` then removes one seat for each contractor shift. Slots are grouped by date; the order within a day is decided later, in step 6.

### 2. Affordability

The generator takes each person's year balance before this block for each vacation year the block touches, floored at 0. In each year, if the person's must-off days in this block outnumber that balance, **all** their must-off days in that year become unaffordable (`unaffordableMustOffDays`). Those days get a strong claim (`STRONG_CLAIM` = 2.0), so the generator avoids them where it can but may schedule over them. Must-off days in a year the person can afford stay hard blocks.

### 3. Preference claims

- **Outlier cap** (`computeCaps`): for each person, the generator takes the mean and standard deviation of *everyone else's* preferred-off count in the block. Asks above `mean + 4 × max(sd, 1)` are over the cap. The first `floor(threshold)` asks, in the order they were requested, keep full strength; the rest drop to `DEMOTED_CLAIM` (0.25). It needs at least 2 people.
- **Standing** (`preferenceStandings`): starts at 1.0. For each of the person's last 6 schedules (by `createdAt`), it blends toward `1.5 − ratio/2`, where `ratio` is their ask count divided by that block's median (the median is floored at 2). The weight of each new block is 0.3, and the result is clamped to 0.5–1.25. Standing is worked out from stored ask counts, never kept as a running total.
- **Claim** of a full-strength preferred-off day = the person's standing. Demoted days = 0.25, unaffordable must-off days = 2.0, and every other day = 0.
- **Heavy askers** (`heavyAskers`) use the same exclude-self mean and SD, with a threshold of 2 SD.

### 4. Required shifts and maximums

```
aim = min( required shifts, shift maximum )      (requiredShifts in shared/settlement.ts)
```

The generator aims each person at their **required shifts**, already capped at their shift maximum. Must-off days never lower the aim. So someone with 10 required shifts and 2 affordable must-off days is aimed at 10: if the block has the work, they get 10 shifts and no vacation charge. A shortfall only appears at the end, when someone couldn't be given enough shifts, and settlement (step 9) covers it from their unworked must-off days. At the end, counting shifts + vacation charges = required shifts, unless part of the shortfall is uncovered.

The greedy tiers, slack, single-hop repair, rescue chains and the charge-risk model all use this same number.

### 5. Holiday seeding

Workable holidays are found from 1 January of the block's start year to the end of that year, or to the block's end if that is later. `holWorked` starts with each person's holiday shifts in every other schedule whose start date is in that year. It is then kept up to date as shifts are given and taken.

### 6. Greedy fill, day by day

The generator goes through the dates in order. **Before** filling each day, it sorts that day's slots by run urgency:

1. A run-grouped shift type with an eligible holder who is **below** its minimum run
2. … with an eligible holder **inside** its run range
3. Run-grouped, but no run can continue (a new run starts today)
4. Not run-grouped

Ties rotate by day number, so position in the shift-type list doesn't always win. As a result, a run that is continuing claims its holder before another shift type can take them.

For each slot, `fillSlot` takes every eligible person and sorts them. The first difference decides:

| # | Tier | First goes… |
|---|---|---|
| 1 | Effective claim on this date | lowest claim (no preference first) |
| 2 | *Workable holidays only:* below `holidaysRequiredPerYear` | those still owing holidays |
| 3 | *Workable holidays only:* holidays worked this year | fewest |
| 4 | Mid-run below `minRun` (grouped types) | the person continuing the run |
| 5 | Below required shifts | below required first on counting slots; **at or above** required first on standby slots |
| 6 | Slack | least slack |
| 7 | Inside the run range (grouped types) | the person continuing the run |
| 8 | At `maxRun` (grouped types) | anyone *not* at the cap |
| 9 | Recovery penalty | someone who wouldn't cut into their recovery days |
| 10 | Times held this shift type (grouped types) | fewest, to spread runs |
| 11 | Preferred-off day within the next `minRun` days, when starting a new run | no upcoming preferred-off day |
| 12 | Times held this standby type (standby slots) | fewest |
| 13 | Overnight shifts held (overnight slots) | fewest |
| 14 | Counting shifts held (counting slots) | fewest |
| 15 | Rotation: `(index in db.users + cursor) mod n` | lowest |

The winner gets the slot and the rotation cursor moves on one. If no one is eligible, the slot goes to `unfilled`.

**Effective claim:** a person's claim counts as 0 when `atRiskNow` (they have must-off days, a balance that could be charged, and fewer counting shifts than they're required to have) **and** `predictedCharge > 0`. Their own predicted charge overrides their own preference, but never anyone else's.

**Slack** = schedulable days left from this date − counting shifts still needed to reach required shifts, floored at 0. Because of the floor, someone who can no longer reach their required shifts doesn't keep winning slots away from people who still can.

**Recovery penalty** is 1 when the person's last stretch of worked days would get fewer rest days than `recoveryNeed` asks for. Continuing the same shift type the very next day is a run, not a return from rest, so it is never penalised.

### 7. Single-hop repair

`runSingleHopFixpoint` keeps looping until a full loop moves nothing. Receivers are everyone below their required shifts. Those with a predicted charge go first, largest charge first, then higher standing; everyone else follows in roster order. For each receiver, `trySingleHop` considers every counting shift held by someone strictly **above their required shifts** that the receiver is eligible for. So repair never leaves a donor below required: that would only move the shortfall, and maybe a vacation charge, to someone else. It prefers:

1. dates where the receiver has a lower claim
2. no recovery penalty for the receiver
3. the donor's shift at a run boundary, rather than mid-run
4. the donor with the most counting shifts

and moves the best one.

### 8. Rescue chains

These only run after single-hop repair has finished. Each round takes everyone still `atRiskNow` with `predictedCharge > 0`, worst first, and calls `tryRescue`:

- **Candidates:** any counting shift held by someone else, not on a protected day and not already used in this chain. They are sorted run-boundary first, then donor with the most counting shifts, and the first **8** the receiver is eligible for are tried.
- The shift is moved. If the donor is still at or above their **full required shifts**, the move is accepted.
- Otherwise the donor needs a replacement: an open shift they're eligible for, or, recursively, a rescue for the donor (up to **depth 3**).
- A branch that dead-ends is rolled back. One budget of **1,200** calls is shared across the whole rescue phase.

A round that lowers the total predicted charge triggers single-hop repair again and another round, up to `people + 1` rounds.

### 9. Settle vacation

For each person: shortfall = full required shifts − counting shifts. `shortfallCharges` (`shared/settlement.ts`) covers it with must-off days the person **did not work**, earliest first. Each charge is dated on its day, and a charge is skipped when that day's vacation year has no balance left. Every charge here has cause `shortfall`.

### 10. Summary and warnings

`summarizeSchedule` recounts counting shifts and warns about:

- open shifts
- shortfall not covered by charges
- for anyone charged, how much was **unavoidable** (fewer schedulable days than required) and how much was **unresolved**
- people scheduled on a preferred-off day
- returns that cut into recovery days
- outlier-cap demotions

The same function runs after admin reassigns.

---

## Tunables

| Constant | Value | Where | Effect |
|---|---|---|---|
| `DEMOTED_CLAIM` | 0.25 | scheduler.ts | Claim of preferred-off days over the outlier cap: below any standing, above none. |
| `STRONG_CLAIM` | 2.0 | scheduler.ts | Claim of unaffordable must-off days: above any preference. |
| `STANDING_MIN` / `STANDING_MAX` | 0.5 / 1.25 | scheduler.ts | Range of preference standing. |
| `STANDING_BLEND` | 0.3 | scheduler.ts | Weight of each new block in standing. |
| `HISTORY_BLOCKS` | 6 | scheduler.ts | Past blocks that feed standing. |
| `MEDIAN_FLOOR` | 2 | scheduler.ts | Floor on the roster median, so a quiet roster doesn't count a few asks as heavy. |
| Outlier cap | mean + 4 × max(sd, 1) | `computeCaps` | Where full-strength preferred-off days stop. |
| `HEAVY_ASKER_STDDEV` | 2 | scheduler.ts | Heavy-asker threshold: mean + 2 × max(sd, 1). |
| `recoveryNeed` | 2–4 days → 1, 5+ → 2 | scheduler.ts | Rest days owed after a stretch. |
| Rescue depth / fan-out | 3 / 8 | `tryRescue` | How deep and wide a rescue chain may search. |
| `rescueBudget` | 1,200 | `generateSchedule` | Total `tryRescue` calls across the whole rescue phase. |
| Rescue rounds | `people + 1` | `generateSchedule` | Most rescue rounds. |
| `REST_MINUTES` | 480 (8 h) | eligibility.ts | Minimum rest either side of a shift. |

---

## Caveats: intentional but surprising

- **Must-off days cost vacation only when they cause a shortfall.** The generator aims everyone at their required shifts, so someone with 2 affordable must-off days who can be given enough work elsewhere in the block is charged nothing. They are charged only for a shortfall left at the end, and only on must-off days they didn't work.
- **Preferences outrank required shifts in the greedy pass.** Claim is tier 1 and required shifts is tier 5. A person with no preference on a date beats someone below their required shifts who prefers that date off. The repair passes may later move shifts the other way.
- **Your own predicted charge overrides your own preferred-off day, never anyone else's.** Someone at risk of a charge can be scheduled on their own preferred-off day to save the charge.
- **Standby slots go to people who don't need counting shifts.** On a standby slot, people at or above their required shifts go first, so people who still need counting shifts don't lose a day to standby. Standby duty rotates by who has held that standby type least.
- **A shift maximum below required shifts lowers the required shifts.** The maximum always wins.
- **Rescue chains may take a heavy asker's preferred-off day, or a demoted one,** to save someone else a charge. They never take a protected day.
- **Holiday fairness is counted by calendar year of the block's start.** A block that crosses New Year counts its January holidays toward the start year.
- **Rotation carries over between builds.** The cursor moves on after every Build and Rebuild. On an exact tie, the cycle still follows the order of `db.users`.
- **Must-off days the person worked are never charged.** This can only happen with unaffordable ones, because affordable ones block. Charging one would put the charge in the wrong vacation year.

## Limitations: what the algorithm can't do

- **It's greedy and day by day.** No day is revisited except by the repair passes. Earlier dates get first pick of people, and the only look-ahead is a count of each person's remaining schedulable days. It finds a good schedule, not the best one. (A constraint solver is already listed under *Parked / future work* in the README.)
- **Repair is narrow.** Single-hop moves only counting shifts, only from people above their required shifts, one shift at a time. Rescue chains are capped (depth 3, fan-out 8, budget 1,200, `people + 1` rounds), so in a heavily oversubscribed block they can stop with charges that could have been avoided.
- **Open shifts are never retried.** After the greedy pass, an open shift is only filled if a rescue chain happens to give it to a donor. Single-hop repair doesn't look at open shifts.
- **Runs and recovery days are soft in repair.** Single-hop prefers run boundaries and rested receivers, but can still split a run or cut into recovery days. Rescue chains ignore recovery days completely.
- **No record of why.** Warnings are rebuilt afterwards from the outcome. "Unresolvable without overriding protected preferred days" is an inference, not something the generator saw happen.
- **Performance.** Every single-hop and rescue step filters and sorts the whole assignment list. That's fine for one team's block, but it will grow faster than linearly with team size and block length.

---

## Known gaps

Each item is a candidate follow-up issue. None of them is fixed here.

1. ~~**`predictedCharge` over-predicts.**~~ *Fixed ([#90](https://github.com/mhuff426/scheduling/issues/90)).* It used to count every must-off day while the settle step skipped the ones the person worked. Now both go through one calculation (`shortfallChargesOf`, calling `shortfallCharges` with the person's worked days), which uses only unworked must-off days, so the prediction equals the settled charges.
2. **Stale goal list.** The `scheduler.ts` header used to list "people who asked for more than the minimum get extra shifts first", which no longer exists. The README also mentioned a "desired shift count" that no longer exists (both now point here). *The dead "below `target`" tier went with the fill target ([#91](https://github.com/mhuff426/scheduling/issues/91)).*
3. **The outlier cap and heavy-asker maths are duplicated.** `heavyAskers` copies `computeCaps`'s exclude-self mean and SD with a different multiplier, so the two can drift apart. *Proposed issue: "One roster-outlier helper for the outlier cap and heavy askers."*
4. **Required shifts and fill target are mixed.** `atRiskNow`, `predictedCharge` and rescue acceptance use full required shifts; `slack`, the greedy tier and single-hop donor eligibility use the fill target. As a result, single-hop repair can take a shift from a donor who is above their fill target but below their required shifts. That creates a vacation charge for the donor, the kind rescue chains are designed to avoid. Separately, `atRiskNow` is true from day one for anyone with a must-off day and a balance, because counting shifts start at 0, so their preferred-off claims are dropped for most of the greedy pass.

   **Decided ([#89](https://github.com/mhuff426/scheduling/issues/89)): required shifts are the only measure of "needs shifts".** At the end, counting shifts + vacation charges = required shifts, and must-off days cost vacation only when they cause a shortfall.
   - **No fill target.** Greedy tier 5, slack, single-hop and rescue all use required shifts (already capped at the shift maximum). Must-off days never lower the target at the start. `effectiveMinimums`, `effMin`, `target` and tier 12 go. *Done ([#91](https://github.com/mhuff426/scheduling/issues/91)), along with single-hop taking only from donors above required.*
   - **Donors keep their required shifts.** Single-hop takes only from people *above* required, and rescue acceptance is unchanged. Repair never leaves someone below required to save someone else a charge.
   - **Avoid charges first, in the greedy pass.** A new tie-break straight after slack: among people below required, whoever's shortfall would be charged goes before whoever's would be an uncovered shortfall.
   - **At risk during the greedy pass** = no slack left (raw slack ≤ 0) and chargeable. Only then is a person's own claim set aside. Repair keeps using the real predicted charge.
   - **Prediction matches settlement** (item 1): both use only unworked must-off days.
   - No ADR: the glossary already says a vacation charge covers a shortfall. The change makes the generator match it.
5. **Open shifts aren't retried after the greedy pass.** *Proposed issue: "Retry open shifts after repair."*
6. **"History" includes later blocks.** The comment says `db.schedules` "holds only prior schedules", but it holds every other saved schedule. A later block built first counts toward holiday seeding, and toward standing (which is ordered by `createdAt`, not block date). A Rebuild also gets a fresh `createdAt`, so it becomes the "newest" block for standing. *Proposed issue: "Seed holidays and standing only from blocks before this one."*
7. **Slack isn't reversed for standby slots.** Tier 5 reverses the required-shifts need on standby slots, but tier 6 (least slack first) doesn't. When everyone eligible for a standby slot is below their required shifts, the person with the *least* runway to reach it gets the standby day. That is the opposite of what standby reservation intends. *Proposed issue: "Reverse slack on standby slots."*
8. **Shortfall charges are only made at build time on `main`.** ADR 0004 says settlement is redone after every assignment change, but nothing outside the generator writes `shortfall` charges. After a reassign or swap, the build's charges stay as they were. *Proposed issue: link to (or open) the ADR 0004 implementation.*

### For the rest of #39

These are not covered here; they build on this document:

- **Module structure:** split `generateSchedule` into constraints, claims and priorities, fill strategy and settlement, each testable on its own.
- **Explainability:** have the generator record why it made key decisions (soft-offs, overrides, charges) instead of inferring it afterwards.
- **Test review:** check whether `server/scheduler.test.ts` describes behaviour or locks in implementation details, and where it is thin.
