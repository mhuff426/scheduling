// Row <-> object mapping between MySQL and the Db shape, plus the pool
// factory. The unit of persistence is a whole collection (a top-level Db
// key): replacing one means DELETE from its parent table(s) — children go via
// FK CASCADE — and bulk re-INSERT from the object. Row counts are tiny, so
// this stays simple and atomic. Transaction ownership lives with the caller
// (db.ts readState/withMutation) via writeCollections/loadAllFromMysql; the
// pool-based replaceCollections wrappers exist for offline tooling.
//
// Conventions (see schema.ts): strings for all temporal values, `position`
// preserves array order, BOOLEAN comes back from mysql2 as 0/1 and is coerced
// with !! on load, `undefined` is never passed as a parameter (mysql2 throws)
// — always `?? null`.
import mysql from 'mysql2/promise';
import type { Pool, PoolConnection } from 'mysql2/promise';
import type {
  AgentRun, AgentRunLog, AwayTime, Db, Holiday, HolidayRecurrence, Notification, OutsideShift, OutsideShiftType, RoleTag, Schedule,
  Settings, ShiftType, TimeOff, Trade, User,
} from '../shared/types.js';
import type { DbConfig } from './config.js';
import { ensureSchema, scheduleVersionFromRow } from './schema.js';
import { electedVacationInYear, electedYears } from '../shared/settlement.js';
import { overnightShare } from './overnightTargets.js';

export type CollectionKey = keyof Db;
export const COLLECTION_KEYS: CollectionKey[] = [
  'users', 'roles', 'shiftTypes', 'settings', 'timeOff', 'schedules',
  'trades', 'notifications', 'awayTime', 'holidays', 'meta', 'agentRuns', 'agentRunLogs',
  'outsideShiftTypes', 'outsideShifts',
];

export function createDbPool(cfg: DbConfig): Pool {
  return mysql.createPool({
    ...cfg,
    connectionLimit: 5,
    // Backstop: no DATE/DATETIME columns exist, but if one ever appears it
    // must come back as a string, never a JS Date.
    dateStrings: true,
  });
}

// Dev/e2e convenience: create the target database when it doesn't exist yet
// (the docker-entrypoint init script only runs on first volume creation).
// Production never calls this — Aurora databases are provisioned explicitly.
export async function ensureDatabase(cfg: DbConfig): Promise<void> {
  const conn = await mysql.createConnection({
    host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, ssl: cfg.ssl as any,
  });
  try {
    await conn.query(
      `CREATE DATABASE IF NOT EXISTS \`${cfg.database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`
    );
  } finally {
    await conn.end();
  }
}

// Retry initial connectivity: covers the window where the MySQL container was
// just started (db:up --wait normally closes it, but be forgiving).
export async function waitForDb(pool: Pool, attempts = 10, delayMs = 1000): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (e) {
      if (i >= attempts) throw e;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

export { ensureSchema };

// ---------------------------------------------------------------------------
// Save: object -> rows
// ---------------------------------------------------------------------------

interface TableRows { table: string; columns: string[]; rows: unknown[][] }

// The parent table(s) to DELETE for a collection replace; child tables clear
// via ON DELETE CASCADE.
const PARENT_TABLES: Record<CollectionKey, string[]> = {
  users: ['users'],
  roles: ['roles'],
  shiftTypes: ['shift_types'],
  settings: ['settings'],
  timeOff: ['time_off'],
  schedules: ['schedules'],
  trades: ['trades'],
  notifications: ['notifications'],
  awayTime: ['away_time'],
  holidays: ['holidays'],
  meta: ['meta'],
  agentRuns: ['agent_runs'],
  agentRunLogs: ['agent_run_logs'],
  outsideShiftTypes: ['outside_shift_types'],
  outsideShifts: ['outside_shifts'],
};

function rowsFor(key: CollectionKey, db: Db): TableRows[] {
  switch (key) {
    case 'users': {
      const users: unknown[][] = [];
      const userRoles: unknown[][] = [];
      const notes: unknown[][] = [];
      db.users.forEach((u, i) => {
        users.push([
          u.id, u.name, u.vacationDays, u.color,
          u.requiredShifts ?? null, u.maxShiftsOverride ?? null,
          u.maxConsecutiveNights ?? null, u.startDate ?? null, u.theme ?? null,
          u.version ?? 1, i,
          u.firstName ?? null, u.lastName ?? null, u.email ?? null, u.employeeId ?? null,
          u.overnightPreference ?? null,
        ]);
        (u.roles || []).forEach((rid, j) => userRoles.push([u.id, rid, j]));
        if (u.preferenceNote) {
          const n = u.preferenceNote;
          notes.push([u.id, n.text, n.status, n.flag ?? null, n.reason ?? null, n.review ?? null]);
        }
      });
      return [
        { table: 'users', columns: ['id', 'name', 'vacation_days', 'color', 'required_shifts', 'max_shifts_override', 'max_consecutive_nights', 'start_date', 'theme', 'version', 'position', 'first_name', 'last_name', 'email', 'employee_id', 'overnight_preference'], rows: users },
        { table: 'user_roles', columns: ['user_id', 'role_id', 'position'], rows: userRoles },
        { table: 'preference_notes', columns: ['user_id', 'text', 'status', 'flag', 'reason', 'review'], rows: notes },
      ];
    }
    case 'roles':
      return [{
        table: 'roles', columns: ['id', 'name', 'system', 'version', 'position'],
        rows: db.roles.map((r, i) => [r.id, r.name, r.system ? 1 : 0, r.version ?? 1, i]),
      }];
    case 'shiftTypes': {
      const types: unknown[][] = [];
      const allowed: unknown[][] = [];
      db.shiftTypes.forEach((st, i) => {
        types.push([
          st.id, st.name, st.startTime, st.endTime, st.frequency,
          st.dayOfWeek ?? null, st.staffRequired, st.minRun ?? null,
          st.maxRun ?? null, st.standby ? 1 : 0, st.color, st.retired ? 1 : 0, st.version ?? 1, i,
        ]);
        (st.allowedRoles || []).forEach((rid, j) => allowed.push([st.id, rid, j]));
      });
      return [
        { table: 'shift_types', columns: ['id', 'name', 'start_time', 'end_time', 'frequency', 'day_of_week', 'staff_required', 'min_run', 'max_run', 'standby', 'color', 'retired', 'version', 'position'], rows: types },
        { table: 'shift_type_allowed_roles', columns: ['shift_type_id', 'role_id', 'position'], rows: allowed },
      ];
    }
    case 'outsideShiftTypes': {
      const types: unknown[][] = [];
      const allowed: unknown[][] = [];
      (db.outsideShiftTypes ?? []).forEach((o, i) => {
        types.push([o.id, o.name, o.startTime, o.endTime, o.version ?? 1, i]);
        (o.allowedRoles || []).forEach((rid, j) => allowed.push([o.id, rid, j]));
      });
      return [
        { table: 'outside_shift_types', columns: ['id', 'name', 'start_time', 'end_time', 'version', 'position'], rows: types },
        { table: 'outside_shift_type_allowed_roles', columns: ['outside_shift_type_id', 'role_id', 'position'], rows: allowed },
      ];
    }
    case 'outsideShifts':
      return [{
        table: 'outside_shifts', columns: ['id', 'user_id', 'date', 'outside_shift_type_id', 'version', 'position'],
        rows: (db.outsideShifts ?? []).map((o, i) => [o.id, o.userId, o.date, o.outsideShiftTypeId, o.version ?? 1, i]),
      }];
    case 'settings': {
      const s = db.settings;
      return [{
        table: 'settings',
        columns: ['id', 'max_vacation_per_day', 'holidays_required_per_year', 'cadence_anchor_date', 'cadence_length_unit', 'cadence_length_value', 'version'],
        rows: [[1, s.maxVacationPerDay, s.holidaysRequiredPerYear ?? 0, s.cadence?.anchorDate ?? null, s.cadence?.lengthUnit ?? null, s.cadence?.lengthValue ?? null, s.version ?? 1]],
      }];
    }
    case 'meta':
      return [{
        table: 'meta', columns: ['id', 'rotation_cursor'],
        rows: [[1, db.meta?.rotationCursor ?? 0]],
      }];
    case 'timeOff':
      return [{
        table: 'time_off', columns: ['id', 'user_id', 'date', 'type', 'position'],
        rows: db.timeOff.map((t, i) => [t.id, t.userId, t.date, t.type, i]),
      }];
    case 'awayTime':
      return [{
        table: 'away_time', columns: ['id', 'user_id', 'start_date', 'end_date', 'label', 'memo', 'version', 'position'],
        rows: db.awayTime.map((a, i) => [a.id, a.userId, a.start, a.end, a.label ?? null, a.memo ?? null, a.version ?? 1, i]),
      }];
    case 'holidays':
      return [{
        table: 'holidays',
        columns: ['id', 'name', 'workable', 'recurrence_type', 'month', 'day_of_month', 'weekday', 'ordinal', 'date', 'version', 'position'],
        rows: db.holidays.map((h, i) => {
          const r = h.recurrence;
          return [
            h.id, h.name, h.workable ? 1 : 0, r.type,
            r.type === 'one-off' ? null : r.month,
            r.type === 'yearly' ? r.day : null,
            r.type === 'nth-weekday' ? r.weekday : null,
            r.type === 'nth-weekday' ? r.ordinal : null,
            r.type === 'one-off' ? r.date : null,
            h.version ?? 1,
            i,
          ];
        }),
      }];
    case 'schedules': {
      const schedules: unknown[][] = [];
      const schedUsers: unknown[][] = [];
      const schedTypes: unknown[][] = [];
      const assignments: unknown[][] = [];
      const unfilled: unknown[][] = [];
      const contractors: unknown[][] = [];
      const counts: unknown[][] = [];
      const warnings: unknown[][] = [];
      const vacCharges: unknown[][] = [];
      const elections: unknown[][] = [];
      const electionVacation: unknown[][] = [];
      const prefAsks: unknown[][] = [];
      const overnightShares: unknown[][] = [];
      db.schedules.forEach((s, i) => {
        schedules.push([s.id, s.startDate, s.endDate, s.createdAt, s.preferenceStats?.median ?? null, s.version, i]);
        (s.userIds || []).forEach((uid, j) => {
          const v = s.personValues?.[uid];
          schedUsers.push([s.id, uid, j, v?.requiredShifts ?? null, v?.shiftMaximum ?? null]);
        });
        (s.shiftTypeIds || []).forEach((tid, j) => schedTypes.push([s.id, tid, j]));
        (s.assignments || []).forEach((a, j) => assignments.push([s.id, a.date, a.shiftTypeId, a.userId, j]));
        (s.unfilled || []).forEach((u, j) => unfilled.push([s.id, u.date, u.shiftTypeId, j]));
        (s.contractorShifts || []).forEach((c, j) => contractors.push([s.id, c.date, c.shiftTypeId, c.label ?? null, j]));
        for (const [uid, n] of Object.entries(s.counts || {})) counts.push([s.id, uid, n]);
        (s.warnings || []).forEach((w, j) => warnings.push([s.id, w, j]));
        (s.vacationCharges || []).forEach((c, j) => vacCharges.push([s.id, c.userId, c.date, c.cause, j]));
        for (const [uid, e] of Object.entries(s.extraElections || {})) {
          elections.push([s.id, uid, e.incentive]);
          for (const year of electedYears(e)) electionVacation.push([s.id, uid, year, electedVacationInYear(e, year)]);
        }
        for (const [uid, n] of Object.entries(s.preferenceStats?.asks || {})) prefAsks.push([s.id, uid, n]);
        for (const [uid, o] of Object.entries(s.overnightShares || {})) overnightShares.push([s.id, uid, o.overnight, o.counting, o.target]);
      });
      return [
        { table: 'schedules', columns: ['id', 'start_date', 'end_date', 'created_at', 'preference_median', 'version', 'position'], rows: schedules },
        { table: 'schedule_users', columns: ['schedule_id', 'user_id', 'position', 'required_shifts', 'max_shifts'], rows: schedUsers },
        { table: 'schedule_shift_types', columns: ['schedule_id', 'shift_type_id', 'position'], rows: schedTypes },
        { table: 'assignments', columns: ['schedule_id', 'date', 'shift_type_id', 'user_id', 'position'], rows: assignments },
        { table: 'schedule_unfilled', columns: ['schedule_id', 'date', 'shift_type_id', 'position'], rows: unfilled },
        { table: 'schedule_contractor_shifts', columns: ['schedule_id', 'date', 'shift_type_id', 'label', 'position'], rows: contractors },
        { table: 'schedule_counts', columns: ['schedule_id', 'user_id', 'shift_count'], rows: counts },
        { table: 'schedule_warnings', columns: ['schedule_id', 'message', 'position'], rows: warnings },
        { table: 'schedule_vacation_charges', columns: ['schedule_id', 'user_id', 'date', 'cause', 'position'], rows: vacCharges },
        { table: 'schedule_extra_elections', columns: ['schedule_id', 'user_id', 'incentive'], rows: elections },
        { table: 'schedule_election_vacation', columns: ['schedule_id', 'user_id', 'year', 'days'], rows: electionVacation },
        { table: 'schedule_preference_asks', columns: ['schedule_id', 'user_id', 'asks'], rows: prefAsks },
        { table: 'schedule_overnight_shares', columns: ['schedule_id', 'user_id', 'overnight', 'counting', 'target'], rows: overnightShares },
      ];
    }
    case 'trades': {
      const trades: unknown[][] = [];
      const responses: unknown[][] = [];
      db.trades.forEach((t, i) => {
        trades.push([
          t.id, t.scheduleId, t.type, t.status, t.fromUserId,
          t.offered.date, t.offered.shiftTypeId,
          t.toUserId ?? null, t.requested?.date ?? null, t.requested?.shiftTypeId ?? null,
          t.claimedBy ?? null, t.createdAt, t.resolvedAt ?? null, i,
        ]);
        (t.responses || []).forEach((r, j) => responses.push([t.id, r.userId, r.date, r.shiftTypeId, r.at, j]));
      });
      return [
        { table: 'trades', columns: ['id', 'schedule_id', 'type', 'status', 'from_user_id', 'offered_date', 'offered_shift_type_id', 'to_user_id', 'requested_date', 'requested_shift_type_id', 'claimed_by', 'created_at', 'resolved_at', 'position'], rows: trades },
        { table: 'trade_responses', columns: ['trade_id', 'user_id', 'date', 'shift_type_id', 'at', 'position'], rows: responses },
      ];
    }
    case 'agentRuns':
      return [{
        table: 'agent_runs',
        columns: ['id', 'start_date', 'end_date', 'status', 'started_by', 'started_at', 'draft', 'assignments', 'unfilled', 'moves', 'rejected', 'error', 'model', 'limits', 'run_instructions', 'tokens', 'position'],
        rows: (db.agentRuns ?? []).map((r, i) => [
          r.id, r.startDate, r.endDate, r.status, r.startedBy, r.startedAt,
          JSON.stringify(r.draft), JSON.stringify(r.assignments), JSON.stringify(r.unfilled),
          JSON.stringify(r.moves), JSON.stringify(r.rejected), r.error ?? null,
          r.model, JSON.stringify(r.limits), r.runInstructions ?? '', JSON.stringify(r.tokens), i,
        ]),
      }];
    case 'agentRunLogs':
      return [{
        table: 'agent_run_logs',
        columns: ['id', 'run_id', 'schedule_id', 'start_date', 'end_date', 'started_by', 'started_at', 'model', 'limits', 'run_instructions', 'moves', 'rejected', 'comparison', 'outcome', 'error', 'decided_by', 'decided_at', 'tokens', 'position'],
        rows: (db.agentRunLogs ?? []).map((l, i) => [
          l.id, l.runId, l.scheduleId ?? null, l.startDate, l.endDate, l.startedBy, l.startedAt,
          l.model, JSON.stringify(l.limits), l.runInstructions ?? null,
          JSON.stringify(l.moves), JSON.stringify(l.rejected), JSON.stringify(l.comparison),
          l.outcome, l.error ?? null, l.decidedBy, l.decidedAt, JSON.stringify(l.tokens), i,
        ]),
      }];
    case 'notifications':
      return [{
        table: 'notifications',
        columns: ['id', 'user_id', 'message', 'trade_id', 'is_read', 'dismissed', 'created_at', 'position'],
        rows: db.notifications.map((n, i) => [
          n.id, n.userId, n.message, n.tradeId ?? null, n.read ? 1 : 0,
          n.dismissed === undefined ? null : (n.dismissed ? 1 : 0), n.createdAt, i,
        ]),
      }];
  }
}

async function writeCollection(conn: PoolConnection, key: CollectionKey, db: Db): Promise<void> {
  for (const table of PARENT_TABLES[key]) await conn.query(`DELETE FROM \`${table}\``);
  for (const { table, columns, rows } of rowsFor(key, db)) {
    if (!rows.length) continue;
    const cols = columns.map((c) => `\`${c}\``).join(', ');
    // Bulk `VALUES ?` expansion requires .query(), not .execute().
    await conn.query(`INSERT INTO \`${table}\` (${cols}) VALUES ?`, [rows]);
  }
}

// Replace the given collections on an EXISTING connection — the caller owns
// the transaction (db.ts withMutation runs this inside its lock transaction).
export async function writeCollections(conn: PoolConnection, db: Db, keys: CollectionKey[]): Promise<void> {
  for (const key of keys) await writeCollection(conn, key, db);
}

// Pool-based wrapper: replace the given collections in their own transaction.
// Used by offline tooling (import script, seed) — the app itself goes through
// db.ts withMutation.
export async function replaceCollections(pool: Pool, db: Db, keys: CollectionKey[]): Promise<void> {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await writeCollections(conn, db, keys);
    await conn.commit();
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

export function replaceAllCollections(pool: Pool, db: Db): Promise<void> {
  return replaceCollections(pool, db, COLLECTION_KEYS);
}

// ---------------------------------------------------------------------------
// Load: rows -> object
// ---------------------------------------------------------------------------

type Row = Record<string, any>;
type Queryable = Pool | PoolConnection;

async function all(conn: Queryable, table: string, orderBy = '`position`'): Promise<Row[]> {
  const [rows] = await conn.query(`SELECT * FROM \`${table}\` ORDER BY ${orderBy}`);
  return rows as Row[];
}

function groupBy(rows: Row[], key: string): Map<string, Row[]> {
  const m = new Map<string, Row[]>();
  for (const r of rows) {
    const k = r[key];
    if (!m.has(k)) m.set(k, []);
    m.get(k)!.push(r);
  }
  return m;
}

function recordOf(rows: Row[], valueOf: (r: Row) => any, key = 'user_id'): Record<string, any> {
  const out: Record<string, any> = {};
  for (const r of rows) out[r[key]] = valueOf(r);
  return out;
}

// Returns null when the database has never been seeded (no settings row) —
// the caller decides how to initialize (parallels the old missing-file branch).
// Accepts a plain pool (independent reads) or a single connection (mysql2
// serializes queued queries per connection, so the Promise.all works either
// way — on a connection it just runs sequentially inside that transaction).
export async function loadAllFromMysql(conn: Queryable): Promise<Db | null> {
  const [settingsRows, metaRows] = await Promise.all([
    all(conn, 'settings', '`id`'), all(conn, 'meta', '`id`'),
  ]);
  if (!settingsRows.length) return null;

  const [
    userRows, userRoleRows, roleRows, shiftTypeRows, allowedRoleRows, timeOffRows,
    awayRows, holidayRows, scheduleRows, schedUserRows, assignmentRows, unfilledRows,
    countRows, warningRows, vacChargeRows, electionRows, electionVacationRows, prefAskRows,
    tradeRows, responseRows, notificationRows, schedTypeRows, contractorRows, overnightShareRows,
    preferenceNoteRows, agentRunRows, agentRunLogRows, outsideTypeRows, outsideAllowedRoleRows,
    outsideShiftRows,
  ] = await Promise.all([
    all(conn, 'users'), all(conn, 'user_roles'), all(conn, 'roles'),
    all(conn, 'shift_types'), all(conn, 'shift_type_allowed_roles'), all(conn, 'time_off'),
    all(conn, 'away_time'), all(conn, 'holidays'), all(conn, 'schedules'),
    all(conn, 'schedule_users'), all(conn, 'assignments'), all(conn, 'schedule_unfilled'),
    all(conn, 'schedule_counts', '`schedule_id`, `user_id`'), all(conn, 'schedule_warnings'),
    all(conn, 'schedule_vacation_charges', '`schedule_id`, `position`'),
    all(conn, 'schedule_extra_elections', '`schedule_id`, `user_id`'),
    all(conn, 'schedule_election_vacation', '`schedule_id`, `user_id`, `year`'),
    all(conn, 'schedule_preference_asks', '`schedule_id`, `user_id`'),
    all(conn, 'trades'), all(conn, 'trade_responses'), all(conn, 'notifications'),
    all(conn, 'schedule_shift_types'),
    all(conn, 'schedule_contractor_shifts', '`schedule_id`, `position`'),
    all(conn, 'schedule_overnight_shares', '`schedule_id`, `user_id`'),
    all(conn, 'preference_notes', '`user_id`'),
    all(conn, 'agent_runs'),
    all(conn, 'agent_run_logs'),
    all(conn, 'outside_shift_types'), all(conn, 'outside_shift_type_allowed_roles'),
    all(conn, 'outside_shifts'),
  ]);

  const s = settingsRows[0];
  const settings: Settings = {
    maxVacationPerDay: s.max_vacation_per_day,
    cadence: s.cadence_anchor_date == null ? null : {
      anchorDate: s.cadence_anchor_date,
      lengthUnit: s.cadence_length_unit,
      lengthValue: s.cadence_length_value,
    },
    holidaysRequiredPerYear: s.holidays_required_per_year,
    version: s.version ?? 1,
  };

  const rolesByUser = groupBy(userRoleRows, 'user_id');
  const noteByUser = new Map(preferenceNoteRows.map((r) => [r.user_id, {
    text: r.text, status: r.status,
    ...(r.flag == null ? {} : { flag: r.flag }),
    ...(r.reason == null ? {} : { reason: r.reason }),
    ...(r.review == null ? {} : { review: r.review }),
  }]));
  const users: User[] = userRows.map((r) => ({
    id: r.id,
    name: r.name,
    roles: (rolesByUser.get(r.id) || []).map((x) => x.role_id),
    vacationDays: r.vacation_days,
    color: r.color,
    requiredShifts: r.required_shifts,
    ...(r.max_shifts_override == null ? {} : { maxShiftsOverride: r.max_shifts_override }),
    ...(r.max_consecutive_nights == null ? {} : { maxConsecutiveNights: r.max_consecutive_nights }),
    ...(r.overnight_preference == null ? {} : { overnightPreference: r.overnight_preference }),
    ...(noteByUser.has(r.id) ? { preferenceNote: noteByUser.get(r.id) } : {}),
    ...(r.start_date == null ? {} : { startDate: r.start_date }),
    ...(r.theme == null ? {} : { theme: r.theme }),
    version: r.version ?? 1,
    ...(r.first_name == null ? {} : { firstName: r.first_name }),
    ...(r.last_name == null ? {} : { lastName: r.last_name }),
    ...(r.email == null ? {} : { email: r.email }),
    ...(r.employee_id == null ? {} : { employeeId: r.employee_id }),
  }));

  // Omit `system` on custom roles (the JSON shape only carries it when true).
  const roles: RoleTag[] = roleRows.map((r) => ({
    id: r.id, name: r.name, ...(r.system ? { system: true } : {}), version: r.version ?? 1,
  }));

  const allowedByType = groupBy(allowedRoleRows, 'shift_type_id');
  const shiftTypes: ShiftType[] = shiftTypeRows.map((r) => ({
    id: r.id,
    name: r.name,
    startTime: r.start_time,
    endTime: r.end_time,
    frequency: r.frequency,
    dayOfWeek: r.day_of_week,
    staffRequired: r.staff_required,
    ...(r.min_run == null ? {} : { minRun: r.min_run }),
    maxRun: r.max_run,
    standby: !!r.standby,
    color: r.color,
    ...(r.retired ? { retired: true } : {}),
    allowedRoles: (allowedByType.get(r.id) || []).map((x) => x.role_id),
    version: r.version ?? 1,
  }));

  const outsideAllowedByType = groupBy(outsideAllowedRoleRows, 'outside_shift_type_id');
  const outsideShiftTypes: OutsideShiftType[] = outsideTypeRows.map((r) => ({
    id: r.id,
    name: r.name,
    startTime: r.start_time,
    endTime: r.end_time,
    allowedRoles: (outsideAllowedByType.get(r.id) || []).map((x) => x.role_id),
    version: r.version ?? 1,
  }));

  const outsideShifts: OutsideShift[] = outsideShiftRows.map((r) => ({
    id: r.id, userId: r.user_id, date: r.date, outsideShiftTypeId: r.outside_shift_type_id, version: r.version ?? 1,
  }));

  const timeOff: TimeOff[] = timeOffRows.map((r) => ({
    id: r.id, userId: r.user_id, date: r.date, type: r.type,
  }));

  const awayTime: AwayTime[] = awayRows.map((r) => ({
    id: r.id, userId: r.user_id, start: r.start_date, end: r.end_date,
    ...(r.label == null ? {} : { label: r.label }),
    ...(r.memo == null ? {} : { memo: r.memo }),
    version: r.version ?? 1,
  }));

  const holidays: Holiday[] = holidayRows.map((r) => {
    let recurrence: HolidayRecurrence;
    if (r.recurrence_type === 'yearly') recurrence = { type: 'yearly', month: r.month, day: r.day_of_month };
    else if (r.recurrence_type === 'nth-weekday') recurrence = { type: 'nth-weekday', month: r.month, weekday: r.weekday, ordinal: r.ordinal };
    else recurrence = { type: 'one-off', date: r.date };
    return { id: r.id, name: r.name, workable: !!r.workable, recurrence, version: r.version ?? 1 };
  });

  const usersBySched = groupBy(schedUserRows, 'schedule_id');
  const typesBySched = groupBy(schedTypeRows, 'schedule_id');
  const assignsBySched = groupBy(assignmentRows, 'schedule_id');
  const unfilledBySched = groupBy(unfilledRows, 'schedule_id');
  const contractorsBySched = groupBy(contractorRows, 'schedule_id');
  const countsBySched = groupBy(countRows, 'schedule_id');
  const warningsBySched = groupBy(warningRows, 'schedule_id');
  const chargesBySched = groupBy(vacChargeRows, 'schedule_id');
  const electionsBySched = groupBy(electionRows, 'schedule_id');
  const electionVacationBySched = groupBy(electionVacationRows, 'schedule_id');
  // An election's per-year vacation rows, keyed by year.
  const vacationByYear = (scheduleId: string, userId: string) =>
    Object.fromEntries(
      (electionVacationBySched.get(scheduleId) || []).filter((x) => x.user_id === userId).map((x) => [String(x.year), x.days])
    );
  const asksBySched = groupBy(prefAskRows, 'schedule_id');
  const overnightBySched = groupBy(overnightShareRows, 'schedule_id');
  const schedules: Schedule[] = scheduleRows.map((r) => ({
    id: r.id,
    startDate: r.start_date,
    endDate: r.end_date,
    userIds: (usersBySched.get(r.id) || []).map((x) => x.user_id),
    shiftTypeIds: (typesBySched.get(r.id) || []).map((x) => x.shift_type_id),
    personValues: Object.fromEntries((usersBySched.get(r.id) || []).map((x) => [
      x.user_id, { requiredShifts: x.required_shifts ?? null, shiftMaximum: x.max_shifts ?? null },
    ])),
    assignments: (assignsBySched.get(r.id) || []).map((a) => ({ userId: a.user_id, date: a.date, shiftTypeId: a.shift_type_id })),
    unfilled: (unfilledBySched.get(r.id) || []).map((u) => ({ date: u.date, shiftTypeId: u.shift_type_id })),
    contractorShifts: (contractorsBySched.get(r.id) || []).map((c) => ({ date: c.date, shiftTypeId: c.shift_type_id, label: c.label ?? null })),
    counts: recordOf(countsBySched.get(r.id) || [], (x) => x.shift_count),
    warnings: (warningsBySched.get(r.id) || []).map((w) => w.message),
    // Absent on schedules predating overnight shares.
    ...(overnightBySched.has(r.id) ? {
      overnightShares: recordOf(overnightBySched.get(r.id)!, (x) => overnightShare({ overnight: x.overnight, counting: x.counting }, x.target)),
    } : {}),
    createdAt: r.created_at,
    version: scheduleVersionFromRow(r),
    vacationCharges: (chargesBySched.get(r.id) || []).map((c) => ({ userId: c.user_id, date: c.date, cause: c.cause })),
    extraElections: recordOf(electionsBySched.get(r.id) || [], (x) => ({ vacationByYear: vacationByYear(r.id, x.user_id), incentive: x.incentive })),
    ...(r.preference_median == null ? {} : {
      preferenceStats: {
        asks: recordOf(asksBySched.get(r.id) || [], (x) => x.asks),
        median: r.preference_median,
      },
    }),
  }));

  const responsesByTrade = groupBy(responseRows, 'trade_id');
  const trades: Trade[] = tradeRows.map((r) => ({
    id: r.id,
    scheduleId: r.schedule_id,
    type: r.type,
    status: r.status,
    fromUserId: r.from_user_id,
    offered: { date: r.offered_date, shiftTypeId: r.offered_shift_type_id },
    toUserId: r.to_user_id,
    requested: r.requested_date == null ? null : { date: r.requested_date, shiftTypeId: r.requested_shift_type_id },
    responses: (responsesByTrade.get(r.id) || []).map((x) => ({ userId: x.user_id, date: x.date, shiftTypeId: x.shift_type_id, at: x.at })),
    claimedBy: r.claimed_by,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
  }));

  const notifications: Notification[] = notificationRows.map((r) => ({
    id: r.id,
    userId: r.user_id,
    message: r.message,
    ...(r.trade_id == null ? {} : { tradeId: r.trade_id }),
    read: !!r.is_read,
    ...(r.dismissed == null ? {} : { dismissed: !!r.dismissed }),
    createdAt: r.created_at,
  }));

  const agentRuns: AgentRun[] = agentRunRows.map((r) => ({
    id: r.id, startDate: r.start_date, endDate: r.end_date, status: r.status,
    startedBy: r.started_by, startedAt: r.started_at,
    draft: JSON.parse(r.draft), assignments: JSON.parse(r.assignments), unfilled: JSON.parse(r.unfilled),
    moves: JSON.parse(r.moves), rejected: JSON.parse(r.rejected), error: r.error ?? null,
    model: r.model, limits: JSON.parse(r.limits),
    runInstructions: r.run_instructions ?? '',
    tokens: JSON.parse(r.tokens),
  }));

  const agentRunLogs: AgentRunLog[] = agentRunLogRows.map((r) => ({
    id: r.id, runId: r.run_id, scheduleId: r.schedule_id ?? null,
    startDate: r.start_date, endDate: r.end_date, startedBy: r.started_by, startedAt: r.started_at,
    model: r.model, limits: JSON.parse(r.limits), runInstructions: r.run_instructions ?? null,
    moves: JSON.parse(r.moves), rejected: JSON.parse(r.rejected), comparison: JSON.parse(r.comparison),
    outcome: r.outcome, error: r.error ?? null, decidedBy: r.decided_by, decidedAt: r.decided_at,
    tokens: JSON.parse(r.tokens),
  }));

  return {
    users, roles, shiftTypes, settings, timeOff, schedules, trades,
    notifications, awayTime, holidays,
    meta: { rotationCursor: metaRows[0]?.rotation_cursor ?? 0 },
    agentRuns,
    agentRunLogs,
    outsideShiftTypes,
    outsideShifts,
  };
}
