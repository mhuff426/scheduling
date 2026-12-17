# Shift Scheduler

A small full-stack app for scheduling shift workers: admins configure shifts and the roster,
employees request time off, and the system generates fair schedules everyone can view and
export to their personal calendars.

## Run it

```sh
npm install
npm run db:up      # start MySQL (Docker) on :3306 — needs Docker Desktop
npm run db:import  # first time only: import data/data.json into ShiftlyDev0
npm run dev        # API on :3001, web app on http://localhost:5173
```

Optional demo data: `tsx server/seed.ts` (overwrites the database contents).

Production: `npm run build` then `npm start` (serves the built app and API on :3001).
In production (`NODE_ENV=production`) the DB connection must be configured
explicitly — see **Database** below.

## How it works

**Roles** — pick who you are with the "Signed in as" switcher in the top bar (prototype-style;
no passwords). Admins see the extra Admin tab.

**Admin tab**
- **Shift Types** — name, start/end time, frequency (every 24 hours or weekly on a chosen
  weekday), and headcount per occurrence. Overnight shifts (end ≤ start) roll to the next day.
- **Roster** — add employees and set each person's vacation days per year and usual Required
  shifts per block (editable inline; a blank Required means none, so the generator gives them no
  counting shifts).
- **Settings** — the maximum number of people who may take vacation on the same day.
- **Generate Schedule** — **Build schedule** opens a four-step modal (Back/Next keep what you
  entered; closing it discards everything; nothing is saved until Run):
  1. **Block and shift types** — a block from the selectable window (the current block and the
     next four; blocks that already have a schedule say "already built — use Rebuild") and the
     shift types this schedule includes (all checked to start). A left-out type has no shifts in it.
  2. **People** — who is included (everyone to start; unchecked rows are muted). Each row shows the
     person's away time overlapping the block (memo as a tooltip; flagged "Away entire block") and
     their **Required** shifts for this schedule, starting from their usual value in the Roster.
     Blank = none: the generator gives that person no counting shifts (they can still pick up
     open shifts). A changed value is marked "changed (usual: N)" with a reset; it applies to this
     schedule only. The generator gives no one more than their required shifts (ADR 0012); any
     seat beyond them is left open for people to pick up.
  3. **Contractor shifts** — a calendar of the block listing every seat; mark the seats contractors
     cover (each with an optional name, shown as "Contractor" when blank). The generator leaves
     them alone.
  4. **Confirmation** — a summary of the above, a warning when there are fewer counting seats to
     fill than everyone's required shifts (Run stays enabled), and **Run**.

  Below it, **Upcoming schedules** lists schedules whose block hasn't started, each with
  **Rebuild**: the same modal, pre-filled from that schedule (its shift types, people, Required
  and contractor shifts) on its fixed block. Shift types and people added since start unchecked;
  anything that no longer fits is dropped with a notice. The confirmation lists what the rebuild
  discards (trades, extra-day elections, giveaway vacation charges) and waits for "I understand".
  Run replaces the schedule in one step; it is refused if the schedule changed while the modal was
  open (your entries are kept, with a notice of what changed, so you can review and run again).

**My Time Off tab** — click days on the calendar to tag them:
- 🏖️ **Vacation** — you absolutely cannot work. Spends one of your yearly vacation days and is
  rejected if you're out of days or the day already hit the per-day vacation cap.
- 🤞 **Prefer off** — costs nothing, but coverage may still require scheduling you (you'll see
  it in the schedule warnings).

**Schedule tab** — month calendar color-coded by employee, a per-person list view, and
"Add my shifts to calendar" which downloads an `.ics` file you can import into Google
Calendar (Settings → Import & export) or Apple Calendar (File → Import). It shows only the
shift types a schedule includes. Contractor shifts appear to everyone as tinted chips labelled
with the contractor's name (or "Contractor"); they are never open shifts, never offered in trades,
and never count toward anyone's required shifts or settlement. Admins also see each person's
outside shifts there, in a grey hatched style labelled with the type name; coworkers never do.
The `.ics` file includes your own outside shifts in the schedule's dates, at the type's times.

## Scheduling rules

The generator never breaks the hard rules: allowed roles, start dates, away time, one shift per
day and 8 hours of rest between shifts, outside shifts included (nor do admin reassign, trades or
the agent pass: nobody can override an outside shift). It also never schedules anyone on an affordable must-off
day, past their personal consecutive-overnight limit (set on My Requests) or past their required
shifts for the schedule (ADR 0006, ADR 0012). It then aims to fill every slot, avoid preferred-off days,
get each person to their required shifts, keep shift runs and recovery days, share workable
holidays fairly, and balance overnight and counting shifts.

**How it actually works, the exact priority order, its tunables, caveats and known gaps are in
[docs/scheduler-algorithm.md](docs/scheduler-algorithm.md).**

Where the admin controls it:

- **Admin → Shift Types:** headcount, **Standby** (doesn't count toward required shifts; locked
  once scheduled, ADR 0005) and the **run range** (`minRun`–`maxRun`; leave
  it blank for no grouping).
- **Build modal:** who is scheduled (anyone unchecked gets no shifts and no warnings for that
  block), included shift types, each person's required shifts for this schedule, and contractor
  shifts.
- **Calendar:** unfillable shifts appear as red OPEN chips and as warnings. Click any chip to
  reassign a shift or fill an open one (hard rules still apply). The picker also offers
  **Contractor…** (with an optional name), and **Release to open** or a person on a contractor
  shift.

## Shift trading

The **Trades** tab (badge shows unread notifications) lets employees rearrange a published
schedule themselves, three ways — both shifts must be in the same schedule block and in the
future:

- **Open swap** — post one of your shifts; everyone is notified; coworkers counter-offer one of
  their shifts; you pick which offer to accept. No vacation used.
- **Direct swap** — propose your shift for a specific shift of a specific person; they accept or
  reject (you're notified either way). No vacation used.
- **Give up a shift** — costs **1 vacation day**, confirmed up front (refused if you have no days
  left for that year — then you must swap instead). Everyone is alerted; the shift **stays yours
  until a coworker claims it**. Cancel before it's claimed for a refund. Claimed shifts count as
  the claimer's **extra shifts**, shown on the Trades tab and in the schedule's My Shifts view
  (admins see any employee's count via the person selector there).

Every trade execution re-checks the safety rules for the receiving person — vacation conflicts,
one shift per day, 8h rest, the consecutive-night limit — but deliberately not required shifts: a trade may
take someone past them.
Trades that go stale (a shift changed hands via admin reassignment first) expire safely with a
notification. Core logic lives in `server/trades.js`; tests in `server/trades.test.js`.

## Preference anti-gaming

Preferred-off requests are kept honest by a per-block **outlier cap** (asks far above the rest of
the roster are demoted, and the admin sees a warning) and a long-run **preference standing**
(0.5–1.25, shown read-only in the admin roster as "Pref standing" and hidden from employees).
Standing only affects how strongly preferences are honoured, never shift counts or vacation.
Details are in [docs/scheduler-algorithm.md](docs/scheduler-algorithm.md#3-preference-claims).

## Parked / future work

- **Slot fill order** — today the greedy pass fills slots in chronological (date) order. Review
  changing this to resolve the most-contested days first (most time-off requests / fewest
  available people), then by date — so the scarcest days get the best pick of coverage before
  the easy days consume it.
- Keep published schedules in sync with roster/time-off changes (stale schedule detection)
- Replace greedy+repair with a real constraint solver for chain reassignments
- Vacation caps that consider actual shift demand per day, plus an approval workflow
- Vacation accrual rules (earning days over time rather than a flat yearly grant)

## Tech notes

- Express API (`server/`), React + Vite frontend (`client/`), data persisted to
  MySQL (see Database below).
- Scheduler tests: `npm test` (plain-object fixtures — no database needed).

## Database

Data lives in MySQL — locally the dockerized **ShiftlyDev0** on port 3306.
The schema is fully normalized (`server/schema.ts`), created idempotently at boot.

### Running the database

Prerequisite: [Docker Desktop](https://www.docker.com/products/docker-desktop/)
installed and running (on Windows, launch it after a reboot or enable
*Settings → General → Start Docker Desktop when you sign in*).

```sh
npm run db:up      # start MySQL 8.4 in Docker and wait until it's healthy
npm run db:import  # first time only: load data/data.json into ShiftlyDev0
npm run dev        # run the app against it
```

Day-to-day commands:

| Command | What it does |
|---|---|
| `npm run db:up` | Start (or reuse) the `shiftly-mysql` container on port 3306; blocks until the healthcheck passes |
| `npm run db:down` | Stop and remove the container — **data survives** in the `shiftly-mysql-data` volume |
| `npm run db:nuke` | Stop the container **and delete the volume** — wipes all databases; re-run `db:import` afterwards |
| `npm run db:import` | Re-runnable: fully replaces ShiftlyDev0's contents with `data/data.json` (or pass another file: `npm run db:import -- path/to/file.json`) |
| `tsx server/seed.ts` | Replace the database contents with small demo data |

Useful checks:

```sh
docker ps                                                # is shiftly-mysql up + healthy?
docker logs shiftly-mysql                                # server logs
docker exec -it shiftly-mysql mysql -uroot -pshiftly ShiftlyDev0   # SQL shell
```

The container hosts two databases: **ShiftlyDev0** (dev) and **ShiftlyE2E0**
(e2e tests only). Both are created automatically — by the init script on first
volume creation, and by the app at boot if missing.

### Connecting from MySQL Workbench

Create a new connection (**Database → Manage Connections → New**, or the ➕ on
the home screen) with the docker-compose credentials:

| Field | Value |
|---|---|
| Connection Name | `Shiftly local` (anything you like) |
| Connection Method | Standard (TCP/IP) |
| Hostname | `127.0.0.1` |
| Port | `3306` |
| Username | `root` |
| Password | `shiftly` (Store in Vault) |
| Default Schema | `ShiftlyDev0` |

Click **Test Connection** — MySQL must be running (`npm run db:up`). If
Workbench warns about the connection being incompatible or asks to continue
anyway, accept; MySQL 8.4 works fine with current Workbench versions. The
schema browser then shows the `users`, `schedules`, `assignments`, `trades`,
`notifications`, … tables; `ShiftlyE2E0` is also visible but only interesting
mid-test-run.

Hand-edits from Workbench are picked up by the running app on its next read
(within ~30 s via polling, or immediately on the next tab switch/mutation) —
the database is the source of truth and the server holds no cache. Prefer to
avoid editing rows the app might be rewriting at the same instant; app writes
replace whole collections, so a concurrent manual UPDATE to the same
collection can be overwritten.

**Runtime model — the database is the source of truth.** Every read
(`readState`) loads a consistent snapshot; every mutation (`withMutation`)
runs in one MySQL transaction that takes a global lock row
(`app_lock` `SELECT … FOR UPDATE`), re-reads fresh state, runs the business
logic, and writes back only the collections that changed
(`server/db.ts` + `server/mysql.ts`). Writes therefore serialize across
requests **and across app instances** — multiple servers can point at the
same database. Stale actions fail loudly instead of clobbering: acting on a
trade that was completed/cancelled meanwhile returns a clear 409, and caps or
balances are always enforced against current data.

**Optimistic versioning** — editable entities (users, shift types, holidays,
away time, roles, settings) carry a `version` that bumps on every edit.
Clients echo the version they last saw as `expectedVersion`; a mismatch means
someone else changed the record and returns
`409 { code: 'version_conflict' }` with a human-readable message. The UI then
auto-refreshes so the conflicting item shows its current state next to the
explanation. Requests without `expectedVersion` (curl, scripts) skip the
check.

**Client data flow** — each tab fetches only its own data
(`GET /api/tabs/<schedule|preferences|trades|admin>`), refetched on every tab
switch and polled every 30 s while visible. Cross-tab data has dedicated
endpoints — `GET /api/users` and `GET /api/notifications?userId=…` — fetched
alongside every tab (and designed to become SSE streams later). After any
failed mutation the client refetches immediately, so a stale card disappears
as its error banner explains why. `<body data-saving>` is set while writes
are pending (used by tests; available for a saving indicator).

**Connection config** — env vars (optionally via `.env`; see `.env.example`):
`DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DB_SSL`,
`DB_SSL_CA`. Dev defaults match docker-compose, so zero config is needed
locally. With `NODE_ENV=production` all connection vars are **required** (boot
fails fast rather than defaulting to localhost).

**Production (Aurora MySQL)** — planned target; configuration to be
established later. `mysql2` is wire-compatible with Aurora MySQL: point the
`DB_*` vars at the cluster endpoint, set `DB_SSL=true`, and give `DB_SSL_CA`
the RDS CA bundle.

**e2e isolation** — Playwright boots the server against a separate
**ShiftlyE2E0** database (created automatically) and re-seeds it per test via
`POST /api/test/reset`; dev data is never touched. MySQL must be running
(`npm run db:up`) before `npm run test:e2e`.

The legacy `data/data.json` remains in the repo as a frozen backup and as the
source for `npm run db:import` (re-runnable; fully replaces the DB contents).
