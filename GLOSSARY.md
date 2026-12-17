# Scheduling

Builds shift schedules for a team, lets employees trade shifts, and settles each schedule against everyone's required shifts and vacation.

## Schedule blocks

**Cadence**:
How long each schedule runs and the date the first one starts. Once set, a changed cadence must start after today; the first cadence may start today.
_Avoid_: Schedule length, period settings

**Schedule block**:
One run of the cadence. A schedule covers exactly one block, and each block has at most one schedule.
_Avoid_: Period, cycle

**Earlier block**:
A schedule block that ends before another one starts.
_Avoid_: Prior schedule, past block, history

**Selectable window**:
The current schedule block and the next four: the only blocks a schedule may be built for.

**Shift type**:
A kind of shift (its times, how often it repeats, how many people it needs, who may work it) that a schedule is built from. A shift type has its own colour, picked by admins from the shared palette, separate from the colour of any person who works it.
_Avoid_: Shift (for the kind), slot type

**Included shift types**:
The shift types chosen for a schedule when it is built. A shift type left out has no shifts in that schedule.

**Retired shift type**:
A shift type that has been scheduled and then taken out of use. It is left out of every schedule built from then on, a rebuild included, while the schedules that already hold it keep showing it, counting it and trading it as before. A shift type that was never scheduled is deleted instead.
_Avoid_: Archived, deleted, inactive shift type

**Contractor shift**:
One seat on a shift held by a contractor who isn't a person in the system, so the generator leaves it alone. It is labelled with the contractor's name, or "Contractor" when none is given. Only admins mark or release contractor shifts, before or after the schedule is built. A contractor shift is never traded and never affects settlement.
_Avoid_: Prefilled shift, outside cover, external shift

**Rebuild**:
Replacing the schedule of a block that hasn't started with a newly built one, starting from the old schedule's choices. Everything the old schedule held is discarded: its trades, extra-day elections and vacation charges.
_Avoid_: Regenerate

## Settlement

**Settlement**:
The accounting that turns a schedule's outcome into vacation charges, extra days and year balances for each person. It is redone whenever the schedule's assignments change, so it always matches who works what.
_Avoid_: Shift math, vacation accounting

**Counting shift**:
A shift that counts toward a person's required shifts. Every shift counts except standby shifts.
_Avoid_: Weighted shift

**Standby shift**:
A shift a person holds that doesn't count toward their required shifts. It is filled only after every counting shift in the schedule, and needs no rest around it, only that no shift starts during it. Whether a shift is standby is set on its shift type, and can't change once that type has been scheduled.
_Avoid_: Weight 0, zero-weight shift

**Overnight shift**:
A shift that crosses midnight. Overnight shifts in a row count toward the consecutive-night limit.
_Avoid_: Night shift

**Roster overnight share**:
In one block, the overnight counting shifts as a share of all the counting shifts the generator fills. Contractor shifts don't count.

**Required shifts**:
How many counting shifts a person owes in one schedule: the requirement set for them on that schedule. The generator gives no one more than this; any shift beyond it is one a person picks up themselves. A new schedule starts from the person's usual requirement, and the admin may change it for that schedule only while building it.
_Avoid_: Minimum, required floor, quota, shift maximum

**Must-off day**:
A day a person has asked to be off. The generator and admins must honour it unless it is unaffordable, and the person may still choose to work it through a trade. It can be covered by a vacation charge.
_Avoid_: Vacation request, hard off

**Shortfall**:
How many counting shifts a person is below their required shifts in a schedule.

**Uncovered shortfall**:
The part of a person's shortfall that no vacation charge covers, because they have no unworked must-off day for it or no year balance left. They simply work fewer shifts.
_Avoid_: Unpaid shortfall, deficit

**Vacation charge**:
One vacation day taken from a person's year balance to cover a shortfall caused by a must-off day or by giving a shift away. It belongs to the vacation year of the day it covers.
_Avoid_: Deduction, vacation used

**Charge cause**:
Why a vacation charge was made: **shortfall** (a must-off day the person doesn't work, covering whatever shortfall the person's giveaway and legacy charges don't, in the schedule as it stands now; added or removed as assignments change), **giveaway** (a shift given away and claimed, dated on that shift's day) or **legacy** (migrated from a count saved before charges were dated, dated on its schedule's start date).

**Extra day**:
A counting shift or vacation charge beyond a person's required shifts in a schedule.
_Avoid_: Overtime, surplus

**Extra-day election**:
A person's choice of how to take their extra days in a schedule: as vacation days added to their year balance, or as incentive pay. When the schedule spans two vacation years, the person also chooses which year the vacation days go to. When a change to the schedule leaves the person fewer extra days than they elected, the election is trimmed: incentive pay first, then vacation days from the earlier year as far as its balance allows, then the later year.

**Vacation allowance**:
The vacation days a person is granted for each vacation year before any charges or elections.
_Avoid_: Vacation days (for the grant)

**Year balance**:
A person's vacation allowance plus the extra days they elected as vacation, minus their vacation charges, for one vacation year.
_Avoid_: Vacation available, remaining vacation

**Overdrawn year**:
A vacation year whose balance a change to a schedule would push below zero, because elected vacation days the person has already spent would have to come back. An admin may make the change after an eligibility warning; a trade that would cause it is refused.
_Avoid_: Negative balance

**Vacation year**:
The year a vacation charge or election counts toward. Currently the calendar year.

## Eligibility

**Eligible**:
A person is eligible for a shift when taking it breaks no hard rule and nothing the caller's policy blocks on (a must-off day, the consecutive-night limit or, for the generator, already having their required shifts).
_Avoid_: Available, can take

**Hard rule**:
A rule no assignment may break: the person has a role the shift allows, has started, isn't on away time, works no other shift that day (an outside shift included) and gets 8 hours of rest around it (outside shifts included). Next to a standby shift the rest is waived: the only rule there is that no shift starts while the person is on standby.
_Avoid_: Safety rule

**Blocking reason**:
Why a person isn't eligible: the first hard rule broken, or the first limit the caller's policy blocks on, worded for that person.

**Eligibility warning**:
A must-off day, limit or overdrawn year the caller's policy lets the person past, which whoever accepts must confirm first.
_Avoid_: Soft block

**Consecutive-night limit**:
The most overnight shifts in a row the generator will assign a person, counting outside shifts that cross midnight. An admin may go past it after an eligibility warning; a person may go past it by trading.
_Avoid_: Night cap

**Unaffordable must-off day**:
A must-off day in a vacation year where the person's must-off days in the schedule outnumber their year balance without that schedule's own vacation charges. The generator may schedule the person on it, while honouring it where coverage allows; an admin may reassign the person onto it after an eligibility warning.
_Avoid_: Soft off, downgraded must-off

**Schedulable day**:
A day in a schedule, with at least one shift, where the person has started, isn't on away time, has no outside shift and has no must-off day other than an unaffordable one.

**Withdrawn must-off request**:
A must-off request that was taken back. It is removed outright, so the day is no longer protected and no record of the request is kept. The person who made the request can withdraw it, and so can anyone who may manage others' time off (today, an admin).
_Avoid_: Deleted vacation request

## Outside shifts

**Outside shift**:
A shift a person works somewhere other than these schedules, such as another unit or the ER, recorded so nothing here is ever scheduled over it. It is a hard rule for everyone, and counts toward the consecutive-night limit and recovery days, but never toward required shifts, the shift maximum, overnight shares or holidays worked, and never causes a vacation charge. Only the person and admins see it.
_Avoid_: External shift, outside cover, other-unit shift

**Outside shift type**:
A kind of outside shift an admin defines, with its times and roles, that people pick from when they record an outside shift. It is not a shift type: no schedule is made of it.
_Avoid_: External shift type

**Held outside shift**:
An outside shift recorded during a rebuild that clashes only with the schedule being rebuilt. The rebuild plans around it and saves it with the rebuilt schedule; cancelling the rebuild drops it.
_Avoid_: Pending outside shift, draft outside shift

## Preferences

**Overnight preference**:
The share of a person's counting shifts they would like to be overnight, in 5% steps, or no preference. No preference means the roster overnight share. It lasts until the person changes it, and it is a wish the generator works toward, never a promise.

**Overnight target**:
The share of a person's counting shifts in one block that the generator aims to make overnight, worked out from everyone's overnight preferences and the overnight shifts there are. When there are too few overnight shifts to go round, people asking for more than the roster overnight share keep their ask and everyone else's target comes down. When there are too many, everyone's target goes up by the same amount. So asking for fewer overnight shifts is met only as far as others take them.

**Preferred-off day**:
A day a person would like off. It is honoured when someone else can cover; unlike a must-off day, it never causes a vacation charge.
_Avoid_: Soft off

**Claim strength**:
How strongly a preferred-off day, or an unaffordable must-off day, resists being scheduled over. Weaker claims give way first.

**Preference standing**:
A person's long-run claim strength, from how many preferred-off days they asked for over their recent earlier blocks compared with everyone else. People who rarely ask rise; people who often ask sink.

**Outlier cap**:
In one block, a person's preferred-off days beyond the roster norm (by a wide margin) are demoted to a weak claim. They are not ignored.

**Heavy asker**:
A person whose preferred-off requests in a block are well above the roster's. Their preferred-off days may be taken to save someone else a vacation charge.

**Preference note**:
A person's wishes for their schedule, in their own words. Everything in it is a request, never a demand, however it is phrased, and only the agent pass weighs it. It lasts until the person changes it. Only the writer and admins see it.
_Avoid_: Comment, free-text request

**Flagged note**:
A preference note that screening found to do more than state wishes about the writer's own schedule: ruling out a whole kind of shift or day, mentioning other people, instructing the agent, or reaching for required shifts, vacation or pay. It isn't used unless an admin clears the flag. The writer and admins both see why it was flagged.
_Avoid_: Rejected note

## Generation

**Run**:
Consecutive days one person works the same shift type, kept between the shift type's shortest and longest run.

**Recovery days**:
Days off a person ideally gets after a stretch of worked days, outside shifts included: 1 after 2–4 days, 2 after 5 or more. Coverage wins over them.

**Workable holiday**:
A holiday that still has shifts. They are shared fairly across the calendar year against how many holidays each person must work.

**Open shift**:
A seat the generator left unfilled, because no one was eligible for it or everyone who could take it already had their required shifts. It is left for people to pick up.

**Pacing**:
Keeping each person's counting shifts in step with their schedulable days as a schedule fills, in a block with more counting seats than required shifts, so its open shifts are spread across the block instead of left at its end.

## Access

**Admin**:
A person who may manage people, scheduling settings, away time and schedules, and see everyone's records. Everyone else sees their own records in full and coworkers only by name and colour.
_Avoid_: Superuser, manager

**Role**:
A tag on a person that decides which shifts they may work. The Admin role also grants admin access.
_Avoid_: Permission, group

**Employee role**:
The role every person has. It can't be removed.

**Last admin**:
The only person with the Admin role. They can't lose it or be removed until someone else is an admin.

**Away time**:
A stretch of days an admin marks a person as unavailable, with a label the person sees.
_Avoid_: Leave, absence

**Away memo**:
An admin's private note on away time, never shown to the person or to coworkers.

**Full day**:
A date where as many people have must-off days as the per-day limit allows, so no more can be requested.

## Agent pass

**Agent pass**:
An optional second step when building or rebuilding a schedule: an AI agent starts from the generator draft and moves assignments to honour more preferences, within every rule the generator keeps. It never leaves the schedule worse than the draft on coverage, limits or shortfall. Nothing is saved, settled or announced until an admin chooses the agent version or the generator draft.

**Generator draft**:
The schedule as the generator built it, before any agent pass.
_Avoid_: Base schedule

**Agent version**:
The generator draft with the agent pass's moves applied, each with the agent's reason.

**Run instructions**:
Extra guidance an admin writes for one agent pass only. They steer the agent but can't loosen anything the agent pass must keep, and aren't kept for later runs.
_Avoid_: Org goals, agent config
