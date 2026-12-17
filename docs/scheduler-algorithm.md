# How the schedule generator works

`generateSchedule` (`server/scheduler.ts`) builds a schedule for one schedule block. It turns the included shift types into seats and fills them in two phases. Phase 1 fills the counting seats one day at a time with a greedy ranking, keeping each person to their pace when there are more seats than required shifts, repairs the result so fewer people end up short and retries the counting shifts still open. Phase 2 then fills the standby seats in the gaps left. Last, it charges vacation for whatever shortfall remains.

The figures it steers by, worked out before any seat is filled (included people, seats, required shifts, must-off days and year balances, unaffordable must-off days, preference standing, outlier caps, claim strength, overnight targets, the holiday tally from earlier blocks, each person's pace), come from `generatorFigures`. The agent-pass preview's side-by-side comparison (`versionMetrics`, `server/neverWorse.ts`) reads the same figures.

This document describes what the generator does **today**, the rules it follows, where it surprises people, and where it falls short. It is the first deliverable of #39. Changing the behaviour is out of scope here: each gap at the end is a candidate for its own issue.

**Not covered here:** trades, giveaways, extra-day elections, and admin reassigns after the build. Those use the same eligibility and settlement modules, but the generator itself never runs them. A claimed giveaway, a completed swap and an admin reassign each re-settle the whole schedule through the same function as step 10, so its charges and elections follow who works what after the change. After a swap or a reassign, everyone whose charges or election changed, other than the person who acted, gets a notification in their Trades inbox saying what changed; a claimed giveaway sends none.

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
| **Counting shift** / **Standby shift** | Counting shifts count toward required shifts; standby shifts don't. |
| **Required shifts** | Counting shifts a person owes in this schedule: the requirement set on it. The generator gives no one more (ADR 0012). |
| **Must-off day** | A day a person asked to be off; it may be covered by a vacation charge. |
| **Unaffordable must-off day** | A must-off day in a vacation year where the person's must-off days outnumber their year balance; the generator may schedule over it. |
| **Preferred-off day** | A day a person would like off; honoured when someone else can cover, never charged. |
| **Claim strength** | How strongly a preferred-off (or unaffordable must-off) day resists being scheduled over. |
| **Preference standing** | A person's long-run claim strength, from how much they asked for in recent earlier blocks. |
| **Outlier cap** | Preferred-off days far beyond the roster norm in one block are demoted to a weak claim. |
| **Heavy asker** | Someone asking well above the roster in a block; their preferred-off days may be taken to save someone else a charge. |
| **Run** | Consecutive days one person works the same shift type, kept between its shortest and longest run. |
| **Recovery days** | Days off owed after a stretch of worked days, outside-shift days included (1 after 2–4 days, 2 after 5+); soft. |
| **Workable holiday** | A holiday that still has shifts; shared fairly across the calendar year. |
| **Open shift** | A seat no one was eligible for, often because everyone who could take it already had their required shifts. Left for people to pick up. |
| **Pacing** | In a block with more counting seats than required shifts, keeping each person's counting shifts in step with their schedulable days, so the open shifts are spread across the block instead of left at its end. |
| **Hard rule** | A rule no assignment may break (role, started, not away, one shift a day, 8 h rest; outside shifts count as shifts for the last two). Next to a standby shift the rest is waived: no shift may start during it. |
| **Eligible** | Breaks no hard rule and nothing the caller's policy blocks on. |
| **Consecutive-night limit** | The most overnight shifts in a row the generator will assign a person, outside shifts that cross midnight included. |
| **Overnight shift** | A shift that crosses midnight. |
| **Roster overnight share** | In one block, the overnight counting shifts as a share of all the counting shifts the generator fills, leaving out contractor shifts. |
| **Overnight preference** | The share of a person's counting shifts they would like to be overnight, in 5% steps, or No preference (the roster overnight share). A wish, never a promise. |
| **Overnight target** | The share of a person's counting shifts in one block that the generator aims to make overnight, worked out from everyone's overnight preferences and the overnight seats there are. |
| **Schedulable day** | A day with a shift where the person has started, isn't away, has no outside shift, and has no must-off day except an unaffordable one. |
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
| **Effective claim** | A person's claim, set to 0 when they are themselves at risk of a vacation charge: no slack left, and a shortfall could be charged. Code: `effectiveClaim`, `atRiskNow`. |
| **Charge-risk model** | A running prediction of each person's vacation charge as the schedule fills in. It covers their shortfall with the must-off days they haven't worked, through the shared settlement's per-person step (`settlePerson` in `shared/settlement.ts`), the same step the settle step (step 10) runs for everyone, so the prediction and the settled charges can't disagree. Code: `chargeModel` in `server/scheduler.ts`: `predictedCharge`, and `couldBeCharged`, which asks the same step whether one shift of shortfall would be charged. |
| **Slack** | How many schedulable days a person has left, from this date to the end of the block, beyond what they still need to reach their required shifts. Lower slack means more urgent. |
| **Run urgency** | How a day's slots are ordered before they are filled: runs below their minimum first, ungrouped shift types last. |
| **Single-hop repair** | Moving one counting shift to someone below their required shifts from a donor who takes an open shift in its place. Code: `trySingleHop`. |
| **Rescue chain** | A bounded, recursive move: take a shift from a donor, then find that donor a replacement, and so on. Used only to prevent vacation charges. Code: `tryRescue`. |
| **Roster figures** | For one person in a block: the mean and standard deviation of everyone else's preferred-off asks, with the SD floored at 1 day. The outlier cap and heavy askers both read them. Code: `rosterFigures`. |
| **Protected day** | A donor's full-strength preferred-off day, from someone who isn't a heavy asker. Rescue chains never take a shift on it. |
| **Rotation cursor** | A counter that carries over between builds, so exact ties don't always go to the same people. Code: `db.meta.rotationCursor`. |

---

## Inputs and outputs

**In** (from `db` plus the admin's build choices):

- **People:** the included people (`userIds`), each with this schedule's required shifts (`personValues`, ADR 0006), roles, start date, consecutive-night limit and overnight preference.
- **Shifts:** the included shift types (`shiftTypeIds`), with their days, headcount, times, standby flag and run range (`minRun`/`maxRun`), plus contractor shifts, whose seats are removed before filling.
- **Time off:** must-off days (`timeOff` type `vacation`), preferred-off days (`timeOff` type `preferred`) and away time.
- **Outside shifts:** each person's outside shifts (`outsideShifts`, at their outside shift type's times), on any date, so ones just outside the block still need their rest. They are hard rules and count toward the consecutive-night limit and recovery days, but never fill a seat or count toward required shifts, overnight shares or targets, or holidays worked.
- **Holidays:** non-workable ones remove the day's slots; workable ones drive holiday fairness, with `settings.holidaysRequiredPerYear`.
- **Overnight targets:** worked out once per build, before the greedy pass, from each included person's overnight preference and required shifts and the seats being filled: overnight counting seats and all counting seats, after contractor shifts are taken out (standby seats count for neither). See [How overnight preferences become targets](#how-overnight-preferences-become-targets). Code: `overnightSeats`, `overnightTargets` (`server/overnightTargets.ts`).
- **Other schedules:** year balances count every other saved schedule, later blocks built first included, because a balance belongs to the vacation year. Holiday counts and preference standing count only **earlier blocks**: schedules that end before this block starts. The rotation cursor.

**Out:**

- `assignments`, and `unfilled` (the open shifts).
- `vacationCharges`, all with cause `shortfall`.
- `warnings`, `counts` and `overnightShares`, from `summarizeSchedule`.
- `preferenceStats`: this block's preferred-off ask counts, stored on the schedule so later blocks can compute standing from it.
- `nextRotationCursor`.

---

## Rules

### Hard limits (the generator never breaks these)

Eligibility comes from `checkEligibility` in `server/eligibility.ts`, called with `GENERATOR_POLICY` (ADR 0001), or in the greedy pass `GREEDY_PASS_POLICY`, which also blocks on pacing:

| Check | Generator policy |
|---|---|
| Person has a role the shift allows | always blocks (hard rule) |
| Person has started | always blocks (hard rule) |
| Person isn't on away time | always blocks (hard rule) |
| No other shift that day, outside shifts included | always blocks (hard rule) |
| 8 hours of rest either side of every held shift and every outside shift; next to a held standby shift (or when the new shift is standby), only that no shift starts during the standby shift (ADR 0011) | always blocks (hard rule) |
| Affordable must-off day | **blocks** |
| Unaffordable must-off day | **ignored** (it's handled by ranking instead, via a strong claim) |
| Consecutive-night limit (all overnight types together, plus outside overnights before or straight after) | **blocks** |
| Already holds their required shifts (counting shifts only, ADR 0012) | **blocks** |
| Ahead of their pace (counting shifts only, [pacing](#pacing)) | **blocks** in the greedy pass only; repair, rescue chains and the open-shift retry ignore it |

The agent pass checks each move with the same policy, so it can't give anyone more than their required shifts either.

Other callers use other policies: admin reassign *warns* on the night limit, and a trade *ignores* it. Neither has a required-shifts limit: an admin or a trade may take someone past their required shifts, which makes the shift an extra day. So a schedule can legitimately end up outside these limits after the build. Those callers also check the change for an **overdrawn year** (a dry-run settle, step 10): admin reassign warns the admin, who confirms; a swap or giveaway claim is refused, and the Trades screen leaves such swaps and claims out of what it offers.

### Soft goals, in the order the greedy pass actually applies them

The comment at the top of `scheduler.ts` lists the goals in a different order from the code. This list is what the comparator in `fillSlot` does (see [the greedy pass](#6-greedy-fill-day-by-day)):

1. **Fill every slot.** A slot goes unfilled only when no one is eligible.
2. **Respect claims:** don't schedule people on their preferred-off or unaffordable must-off days, unless they are at risk of a charge themselves.
3. **Holiday fairness** on workable holidays.
4. **Keep runs going** until they reach their minimum length.
5. **Reach required shifts** (reversed for standby slots).
6. **Charge avoidance:** whoever has the least slack goes first (reversed for standby slots).
7. **Charged shortfall first:** among people below their required shifts, whoever's shortfall would be charged to vacation goes before whoever's would be an uncovered shortfall.
8. **Run shape:** continue runs within their range, and rotate people off at the maximum.
9. **Recovery days.**
10. **Spread** each run-grouped shift type across the team, and avoid starting a run just before someone's preferred-off day.
11. **Balance:** standby duty, the overnight target (toward it on counting slots; standby slots skip it) and counting shifts.
12. **Rotation** breaks exact ties.

After the greedy pass, the repair passes push hardest on required shifts and vacation charges, at the cost of goals 3 and 8–11.

---

## The pipeline, step by step

```mermaid
flowchart TD
  A[1. Build slots<br/>drop closed holidays + contractor seats<br/>split counting from standby] --> B[2. Affordability<br/>unaffordable must-offs become strong claims]
  B --> C[3. Preference claims<br/>outlier cap x standing]
  C --> D[4. Required shifts]
  D --> E[5. Seed holiday counts from earlier blocks]
  E --> F[6. Phase 1: greedy fill of counting seats, day by day<br/>slots ordered by run urgency, candidates by tie-break list<br/>each person kept to their pace]
  F --> G[7. Single-hop repair to a fixpoint]
  G --> H{8. Anyone still predicted<br/>to be charged?}
  H -- yes --> I[Rescue chains<br/>depth 3, fan-out 8, budget 1200]
  I -- progress --> G
  I -- no progress --> R
  H -- no --> R[9. Retry open counting shifts<br/>greedy comparator, only to people below required]
  R --> S[9b. Phase 2: greedy fill of standby seats, day by day<br/>then one retry of open standby seats]
  S --> J[10. Settle vacation<br/>shortfall charges on unworked must-off days]
  J --> K[11. summarizeSchedule<br/>counts, overnight shares + warnings]
```

### 1. Slots

`scheduleSlots` (`shared/slots.ts`) creates one slot per seat for every included shift type on every day it is due. A daily shift is due every day; a weekly one on its day of the week. A shift needs `staffRequired` seats, at least 1. Days that are non-workable holidays get no slots. `withoutContractorShifts` then removes one seat for each contractor shift. Slots are split into counting seats and standby seats, each grouped by date; the order within a day is decided later, in step 6 for counting seats and step 9b for standby seats.

### 2. Affordability

The generator takes each person's year balance before this block for each vacation year the block touches, floored at 0. In each year, if the person's must-off days in this block outnumber that balance, **all** their must-off days in that year become unaffordable (`unaffordableMustOffDays`). Those days get a strong claim (`STRONG_CLAIM` = 2.0), so the generator avoids them where it can but may schedule over them. Must-off days in a year the person can afford stay hard blocks.

### 3. Preference claims

- **Roster figures** (`rosterFigures`): for each person, the generator takes the mean and standard deviation of *everyone else's* preferred-off count in the block, with the SD floored at 1 day. The outlier cap and heavy askers both read these figures, so they can't drift apart. It needs at least 2 people.
- **Outlier cap** (`computeCaps`): asks above `mean + 4 × max(sd, 1)` are over the cap. The first `floor(threshold)` asks, in the order they were requested, keep full strength; the rest drop to `DEMOTED_CLAIM` (0.25).
- **Standing** (`preferenceStandings`): starts at 1.0. For each of the person's last 6 earlier blocks, in block-date order (never build order, so a Rebuild isn't the newest block), it blends toward `1.5 − ratio/2`, where `ratio` is their ask count divided by that block's median (the median is floored at 2). The weight of each new block is 0.3, and the result is clamped to 0.5–1.25. Standing is worked out from stored ask counts, never kept as a running total.
- **Claim** of a full-strength preferred-off day = the person's standing. Demoted days = 0.25, unaffordable must-off days = 2.0, and every other day = 0.
- **Heavy askers** (`heavyAskers`) use the same roster figures, with a threshold of `mean + 2 × max(sd, 1)`.

### 4. Required shifts

```
required shifts = the requirement set for the schedule      (requiredShifts in shared/settlement.ts)
```

The generator works to give each person their **required shifts**, and gives no one more (ADR 0012): once someone holds them, eligibility blocks them from any further counting shift, and a seat no one else can take is left as an open shift. Must-off days don't lower them. So someone with 10 required shifts and 2 affordable must-off days still needs 10: if the block has the work, they get 10 shifts and no vacation charge. A shortfall only appears at the end, when someone couldn't be given enough shifts, and settlement (step 10) covers it from their unworked must-off days. At the end, counting shifts + vacation charges = required shifts, unless part of the shortfall is uncovered.

The greedy tiers, slack, single-hop repair, rescue chains and the charge-risk model all use this same number.

### 5. Holiday seeding

Workable holidays are found from 1 January of the block's start year to the end of that year, or to the block's end if that is later. `holWorked` starts with each person's holiday shifts (`generatorFigures().holidaysBefore`) in every earlier block whose start date is in that year (a later block built first doesn't count). It is then kept up to date as shifts are given and taken.

### 6. Greedy fill, day by day

Phase 1 fills **counting seats only**; standby seats wait for phase 2 (step 9b), so a standby shift never takes a day someone could have worked a counting shift. The generator goes through the dates in order. **Before** filling each day, it sorts that day's counting slots by run urgency, among the counting shift types:

1. A run-grouped shift type with an eligible holder who is **below** its minimum run
2. … with an eligible holder **inside** its run range
3. Run-grouped, but no run can continue (a new run starts today)
4. Not run-grouped

Ties rotate by day number, so position in the shift-type list doesn't always win. As a result, a run that is continuing claims its holder before another shift type can take them. A standby run never competes here: its seats aren't filled until phase 2.

For each slot, `fillSlot` takes every eligible person and sorts them. The first difference decides:

| # | Tier | First goes… |
|---|---|---|
| 1 | Effective claim on this date | lowest claim (no preference first) |
| 2 | *Workable holidays only:* below `holidaysRequiredPerYear` | those still owing holidays |
| 3 | *Workable holidays only:* holidays worked this year | fewest |
| 4 | Mid-run below `minRun` (grouped types) | the person continuing the run |
| 5 | Below required shifts | below required first on counting slots; **at or above** required first on standby slots |
| 6 | Slack | least slack first on counting slots; **most** slack first on standby slots |
| 7 | *Counting slots, both below required:* shortfall would be charged | the person whose shortfall would be charged (an unworked must-off day in a vacation year with balance left), before one whose would be uncovered |
| 8 | Inside the run range (grouped types) | the person continuing the run |
| 9 | At `maxRun` (grouped types) | anyone *not* at the cap |
| 10 | Recovery penalty | someone who wouldn't cut into their recovery days |
| 11 | Times held this shift type (grouped types) | fewest, to spread runs |
| 12 | Preferred-off day within the next `minRun` days, when starting a new run | no upcoming preferred-off day |
| 13 | Times held this standby type (standby slots) | fewest |
| 14 | How far below their overnight target (counting slots; standby slots skip it) | on overnight slots, whoever is furthest **below** their overnight target; on day counting slots, whoever is furthest **above** it |
| 15 | Counting shifts held (counting slots) | fewest |
| 16 | Rotation: `(index in db.users + cursor) mod n` | lowest |

The winner gets the slot and the rotation cursor moves on one. If no one is eligible, the slot goes to `unfilled` as an open shift, to be tried again in step 9 (counting) or at the end of step 9b (standby). The standby-only parts of the table (tiers 5, 6 and 13 on standby slots) apply in step 9b.

**Effective claim:** a person's claim counts as 0 only when `atRiskNow`: they have **no slack left** (raw slack ≤ 0, so the schedulable days left from this date are no more than the counting shifts they still need to reach required) **and** they **could be charged** (`couldBeCharged`, the same test as tier 7: a must-off day they haven't worked, in a vacation year with balance left). Until then a missed day can still be made up later in the block, so their preferred-off days keep their full claim. Their own risk of a charge overrides their own preference, but never anyone else's. This test is for the greedy pass only; the repair passes use the real `predictedCharge` from actual counts.

**Slack** = schedulable days left from this date − counting shifts still needed to reach required shifts, floored at 0. Because of the floor, someone who can no longer reach their required shifts doesn't keep winning slots away from people who still can.

**Would be charged** (tier 7) asks the settle step's per-person step (`settlePerson`) whether a one-shift shortfall would be charged to the person right now: true when they have a must-off day they haven't worked in a vacation year with balance left. Code: `couldBeCharged`. Slack still decides first, so someone who can still reach their required shifts later never takes the seat from someone who can't.

**How far below their overnight target** (tier 14) compares the overnight counting shifts a person holds with their overnight target × the counting shifts they hold so far (negative when they are above it). Code: `overnightGap`. Standby shifts count in neither. Everything above it is unchanged, so runs are kept together rather than split for a target, and hard limits such as the consecutive-night limit still block. Repair, rescue chains and the open-shift retry (step 9) don't consider it.

#### How overnight preferences become targets

`overnightTargets` turns each included person's overnight preference into their overnight target, a fraction from 0 to 1:

1. The **roster overnight share** is the overnight counting seats ÷ all counting seats (0 when there are none, so a block with no overnight shifts gives everyone a target of 0).
2. Each person **asks** for their overnight preference, or the roster share when they have No preference.
3. Asks are **weighted** by each person's required shifts on this schedule, so they compare in seats: the overnight seats to share out are the roster share × everyone's required shifts. If no one has required shifts, everyone weighs the same.
4. **Too few** overnight seats (the weighted asks add up to more): people asking **above** the roster share keep their ask. Everyone else comes down by the same number of percentage points, never below 0%. If the above-share asks alone still want more than there is, everyone else is at 0% and the above-share asks are scaled down evenly (each by the same factor).
5. **Too many** (the weighted asks add up to less): everyone goes up by the same number of percentage points, capped at 100%.

For example, at a 50% roster share with three people of equal required shifts, a lone 90% ask is kept and the two on No preference come down to 30%; if all three ask for 20%, all three go up to 50%.

**Recovery penalty** is 1 when the person's last stretch of worked days (outside-shift days count as worked) would get fewer rest days than `recoveryNeed` asks for. Continuing the same shift type the very next day is a run, not a return from rest, so it is never penalised.

#### Pacing

Filled day by day with no brake, a block with more counting seats than required shifts would have everyone reach their required shifts well before its end, and every open shift would land after that date. Pacing spreads them instead. It applies only when the counting seats (after contractor shifts) outnumber the included people's required shifts added up, each lowered to the person's schedulable days: the same figures as the build confirmation's capacity check (`scheduleCapacity`), so pacing is on exactly when that check says seats will be left open. Otherwise every seat may be needed and nothing is paced.

Each person's pace is worked out once per build, in `generatorFigures().pacing`: for each date *d* of the block, the most counting shifts they may hold through *d*:

```
pace(d) = ceil(required shifts × share(d)) + buffer
share(d) = their schedulable days up to and including d ÷ their schedulable days in the whole block
buffer   = the longest finite maximum run among the included counting shift types;
           if none has one, the longest minimum run; at least 1
```

The share is measured against the person's own schedulable days, so someone with must-off days late in the block isn't held back early in it: they are paced over the days they can work. Someone with no schedulable days isn't paced.

During the greedy pass, eligibility blocks a counting shift that would put the person above their pace on that date (`GREEDY_PASS_POLICY`), except one that continues a run of the same shift type still shorter than its minimum: pacing never cuts a run short. Repair, rescue chains and the open-shift retry (steps 7–9) ignore pacing, so it never leaves anyone short of their required shifts. Standby seats aren't paced.

### 7. Single-hop repair

`runSingleHopFixpoint` keeps looping until a full loop moves nothing. Receivers are everyone below their required shifts. Those with a predicted charge go first, largest charge first, then higher standing; everyone else follows in roster order. For each receiver, `trySingleHop` considers every counting shift held by someone else that the receiver is eligible for. No one holds more than their required shifts, so the donor must take an open shift they're eligible for in its place; repair never leaves a donor below required, as that would only move the shortfall, and maybe a vacation charge, to someone else. It ranks the shifts by:

1. dates where the receiver has a lower claim
2. no recovery penalty for the receiver
3. the donor's shift at a run boundary, rather than mid-run
4. the donor with the most counting shifts

and moves the first of the best 8 whose donor can take an open shift. Repair ignores pacing, as do the rescue chains and the retry.

### 8. Rescue chains

These only run after single-hop repair has finished. Each round takes everyone still with `predictedCharge > 0`, worst first, and calls `tryRescue`:

- **Candidates:** any counting shift held by someone else, not on a protected day and not already used in this chain. They are sorted run-boundary first, then donor with the most counting shifts, and the first **8** the receiver is eligible for are tried.
- The shift is moved. If the donor is still at or above their **required shifts**, the move is accepted.
- Otherwise the donor needs a replacement: an open shift they're eligible for, or, recursively, a rescue for the donor (up to **depth 3**).
- A branch that dead-ends is rolled back. One budget of **1,200** calls is shared across the whole rescue phase.

A round that lowers the total predicted charge triggers single-hop repair again and another round, up to `people + 1` rounds.

### 9. Retry open shifts

Repair moves shifts around, so someone who wasn't eligible for an open shift during the greedy pass may be eligible now. After the rescue chains, each open shift, in date order, goes through `fillSlot` again: it goes to the best eligible person, ranked by the same comparator as the greedy pass, less the overnight target tier (tier 14), and the rotation cursor moves on one. A shift that still has no one eligible stays open.

An open shift goes only to someone still below their required shifts: eligibility blocks anyone who already has them, so the retry never makes an extra day (ADR 0012). Claims only rank people here too: if the only eligible person prefers that day off, they still get the shift. Repair doesn't run again afterwards, because giving out an open shift never leaves anyone further below their required shifts.

### 9b. Phase 2: standby seats

Once every counting seat has been filled, repaired and retried, the standby seats are filled day by day, in date order, the same way as step 6: each day's standby slots are sorted by run urgency among the standby shift types, and each slot goes to the best eligible person by the same comparator. Someone already holding a counting shift that day is ruled out by one shift a day, so standby only fills the gaps phase 1 left. Then each standby seat still open goes through `fillSlot` once more, less the overnight target tier; one still with no one eligible stays open.

Repair never moves standby shifts, so it doesn't run again: a standby shift can't raise anyone's counting shifts.

### 10. Settle vacation

The generator settles through the shared settlement, `settleSchedule` (`shared/settlement.ts`), the one function claimed giveaways, completed swaps and admin reassigns also settle through (ADR 0004). For each person, giveaway and legacy charges count toward required shifts first: shortfall = required shifts − counting shifts − giveaway and legacy charges. A schedule being built has none of those (a Rebuild discards the old schedule's), so here the shortfall is just required shifts − counting shifts. The shortfall is covered with must-off days the person **did not work**, earliest first, never on a day that already has a charge. Each charge is dated on its day, and a charge is skipped when that day's vacation year has no balance left (the balance across every schedule, leaving out this schedule's own shortfall charges). Every charge here has cause `shortfall`.

### 11. Summary and warnings

`summarizeSchedule` recounts counting shifts and warns about:

- open shifts
- shortfall not covered by charges
- for anyone charged, how much was **unavoidable** (fewer schedulable days than required) and how much was **unresolved**
- people scheduled on a preferred-off day
- returns that cut into recovery days
- outlier-cap demotions

It also reports `overnightShares`: for each included person, the overnight counting shifts they hold, the counting shifts they hold, their overnight share of those (0 when they hold none) and their overnight target. Standby shifts are left out. There is no warning when someone is far from their target. They are stored on the schedule (`schedule_overnight_shares`) and shown to admins in the settlement overview, next to each other; employees' copies leave them out (ADR 0002), since a target reflects a private overnight preference. Each re-summary (after a reassign or a trade) recomputes the shares but keeps the targets the schedule was built with, so a change to someone's overnight preference only affects schedules built afterwards. A schedule stored before overnight shares existed gets targets from the current preferences at its first re-summary.

The same function runs after admin reassigns, once the reassign has re-settled the whole schedule (step 10's `settleSchedule`), so the warnings reflect the new charges.

---

## Tunables

| Constant | Value | Where | Effect |
|---|---|---|---|
| `DEMOTED_CLAIM` | 0.25 | scheduler.ts | Claim of preferred-off days over the outlier cap: below any standing, above none. |
| `STRONG_CLAIM` | 2.0 | scheduler.ts | Claim of unaffordable must-off days: above any preference. |
| `STANDING_MIN` / `STANDING_MAX` | 0.5 / 1.25 | scheduler.ts | Range of preference standing. |
| `STANDING_BLEND` | 0.3 | scheduler.ts | Weight of each new block in standing. |
| `EARLIER_BLOCKS` | 6 | scheduler.ts | Earlier blocks that feed standing. |
| `MEDIAN_FLOOR` | 2 | scheduler.ts | Floor on the roster median, so a quiet roster doesn't count a few asks as heavy. |
| Outlier cap | mean + 4 × max(sd, 1) | `computeCaps` | Where full-strength preferred-off days stop. |
| `HEAVY_ASKER_STDDEV` | 2 | scheduler.ts | Heavy-asker threshold: mean + 2 × max(sd, 1). |
| `recoveryNeed` | 2–4 days → 1, 5+ → 2 | scheduler.ts | Rest days owed after a stretch. |
| Rescue depth / fan-out | 3 / 8 | `tryRescue` | How deep and wide a rescue chain may search. |
| `rescueBudget` | 1,200 | `generateSchedule` | Total `tryRescue` calls across the whole rescue phase. |
| Rescue rounds | `people + 1` | `generateSchedule` | Most rescue rounds. |
| `REST_MINUTES` | 480 (8 h) | eligibility.ts | Minimum rest either side of a shift; waived next to a standby shift. |
| Pacing buffer | longest finite max run of the counting types, else longest min run, at least 1 | `pacingBuffer` | How far ahead of their pace someone may get. A bigger buffer lets people get further ahead, so more open shifts are left near the end. |

---

## Caveats: intentional but surprising

- **Must-off days cost vacation only when they cause a shortfall.** The generator works to give everyone their required shifts, so someone with 2 affordable must-off days who can be given enough work elsewhere in the block is charged nothing. They are charged only for a shortfall left at the end, and only on must-off days they didn't work.
- **Preferences outrank required shifts in the greedy pass.** Claim is tier 1 and required shifts is tier 5. A person with no preference on a date beats someone below their required shifts who prefers that date off. The repair passes may later move shifts the other way.
- **Your own risk of a charge overrides your own preferred-off day, never anyone else's.** Once someone has no slack left and could be charged, they can be scheduled on their own preferred-off day to save the charge. Before that, a must-off day doesn't weaken their preferred-off days at all: someone with no claim on the date works it instead.
- **When seats run short, a shortfall that would be charged is filled before one that wouldn't.** Between two people below their required shifts with the same slack, the one whose shortfall would cost vacation gets the seat, and the other is left with an uncovered shortfall (fewer shifts, no charge). Repair doesn't undo this: it never takes a shift from someone below their required shifts.
- **Standby is filled last.** Every counting seat in the block, repair and the open-shift retry included, is filled before any standby seat (step 9b). So a standby run, whatever its minimum, never holds someone on a day a counting seat needed them, and a standby seat is left open rather than a counting seat. When people are scarce, this can leave more standby seats open than filling both kinds day by day did.
- **Standby slots go to people who don't need counting shifts.** On a standby slot, people at or above their required shifts go first, so people who still need counting shifts don't lose a day to standby. Among people on the same side of their required shifts, whoever has the most slack goes first, since they can best afford to lose the day. Standby duty rotates by who has held that standby type least.
- **More seats than required shifts leaves open shifts.** The generator gives no one more than their required shifts (ADR 0012), so when a block's counting seats outnumber everyone's required shifts added up, the rest are left as open shifts for people to pick up, even if someone could have worked them. [Pacing](#pacing) spreads them across the block.
- **Pacing still leaves more open shifts near the end.** Seats being plentiful, everyone tends to run a buffer ahead of their pace, so they reach their required shifts about buffer ÷ required shifts of the way before the block ends, and the open shifts thicken towards it. In the Jan–Mar 2027 block (buffer 4), the 47 open counting shifts went from all on or after Mar 9 to 10 in February, 8 in early March and 29 from Mar 16 on.
- **Rescue chains may take a heavy asker's preferred-off day, or a demoted one,** to save someone else a charge. They never take a protected day.
- **Holiday fairness is counted by calendar year of the block's start.** A block that crosses New Year counts its January holidays toward the start year.
- **Asking for fewer overnight shifts is met only as far as others take them.** When overnight seats are scarce, asks above the roster share are kept and everyone else comes down; when they are plentiful, everyone goes up by the same points, low askers included. So a low ask lowers someone's target only when others ask for more, and even then the generator only steers toward the target (tier 14, below claims, required shifts, runs and recovery days): overnight shifts nobody else can take still go to the low asker.
- **Rebuilding an earlier block doesn't refresh later ones.** A later block's holiday counts and preference standing were worked out from the earlier block as it was when the later one was built. Rebuilding the earlier block leaves them as they are.
- **Rotation carries over between builds.** The cursor moves on after every Build and Rebuild. On an exact tie, the cycle still follows the order of `db.users`.
- **Must-off days the person worked are never charged.** This can only happen with unaffordable ones, because affordable ones block. Charging one would put the charge in the wrong vacation year. So someone reassigned onto a must-off day that carried a charge loses it. If they are still short, the charge moves to their next unworked must-off day; if there is none, or no balance is left, that part of the shortfall is uncovered.

## Limitations: what the algorithm can't do

- **It's greedy and day by day.** No day is revisited except by the repair passes, the retry of open shifts and phase 2's standby fill. Earlier dates get first pick of people, and the only look-ahead is a count of each person's remaining schedulable days. It finds a good schedule, not the best one. (A constraint solver is already listed under *Parked / future work* in the README.)
- **Repair is narrow.** Single-hop moves only counting shifts, one shift at a time, and only when the donor can take an open shift in its place. Rescue chains are capped (depth 3, fan-out 8, budget 1,200, `people + 1` rounds), so in a heavily oversubscribed block they can stop with charges that could have been avoided.
- **Runs and recovery days are soft in repair.** Single-hop prefers run boundaries and rested receivers, but can still split a run or cut into recovery days. Rescue chains ignore recovery days completely.
- **No record of why.** Warnings are rebuilt afterwards from the outcome. "Unresolvable without overriding protected preferred days" is an inference, not something the generator saw happen.
- **Performance.** Every single-hop and rescue step filters and sorts the whole assignment list. That's fine for one team's block, but it will grow faster than linearly with team size and block length.

---

## Known gaps

Each gap found here got its own issue, a sub-issue of [#39](https://github.com/mhuff426/scheduling/issues/39), and none are open. The gaps fixed by [#89](https://github.com/mhuff426/scheduling/issues/89) (the prediction over-counting worked must-off days, the dead "below `target`" tier, and required shifts mixed with a fill target) are gone, as are the duplicated outlier-cap and heavy-asker maths ([#95](https://github.com/mhuff426/scheduling/issues/95)), open shifts never retried after the greedy pass ([#96](https://github.com/mhuff426/scheduling/issues/96)), later blocks counting as history ([#97](https://github.com/mhuff426/scheduling/issues/97)), the unreversed slack on standby slots ([#98](https://github.com/mhuff426/scheduling/issues/98)), the stale goal list (the `scheduler.ts` header and the README now point here) and shortfall charges that stayed put after trades, elections and reassigns ([#99](https://github.com/mhuff426/scheduling/issues/99): everything now settles through `settleSchedule`, overdrawn years warn or are refused, and people are told when someone else's change re-settles them). The sections above describe the resulting behaviour.

### For the rest of #39

These are not covered here; they build on this document:

- **Module structure:** split `generateSchedule` into constraints, claims and priorities, fill strategy and settlement, each testable on its own.
- **Explainability:** have the generator record why it made key decisions (soft-offs, overrides, charges) instead of inferring it afterwards.
- **Test review:** check whether `server/scheduler.test.ts` describes behaviour or locks in implementation details, and where it is thin.
