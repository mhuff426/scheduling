// MySQL schema: one table set per Db collection (fully normalized — child
// tables rather than JSON columns). Conventions, chosen for byte-exact
// round-trips of the in-memory Db object:
//
// - Temporal values are stored as strings (CHAR(10) 'YYYY-MM-DD' dates,
//   CHAR(5) 'HH:MM' times, VARCHAR(32) ISO-8601 timestamps) because the app
//   compares them lexicographically. Never DATE/DATETIME.
// - Array-backed tables carry a `position` column; loads ORDER BY position so
//   array order (palette assignment, rotation, response ordering) survives.
// - BOOLEAN columns (MySQL stores these as TINYINT(1) and returns 0/1 — the
//   loader coerces back to real booleans).
// - Child tables FK their same-collection parent ON DELETE CASCADE so a
//   collection replace is DELETE-parent + re-INSERT. NO cross-collection FKs:
//   the app logic owns referential integrity (as it did with the JSON file),
//   which keeps collection replacement order irrelevant.
// - `read` -> `is_read`, awayTime `start`/`end` -> `start_date`/`end_date`
//   (reserved words); all identifiers backtick-quoted.
import type { Pool, PoolConnection } from 'mysql2/promise';
import { pickColor } from '../shared/palette.js';
import { electedVacationInYear, electedYears, migrateLegacySettlement } from '../shared/settlement.js';

const TABLE_SUFFIX = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci';

export const SCHEMA_STATEMENTS: string[] = [
  // Single-row lock table: every mutation SELECT ... FOR UPDATEs this row so
  // writes serialize across requests AND app instances (see db.ts withAppLock).
  `CREATE TABLE IF NOT EXISTS \`app_lock\` (
    \`id\` TINYINT NOT NULL PRIMARY KEY CHECK (\`id\` = 1)
  ) ${TABLE_SUFFIX}`,
  // One row per one-time migration that has run, for migrations whose own
  // data can't tell whether they have (#133). Not part of any Db collection,
  // so collection writes and test resets leave it alone.
  `CREATE TABLE IF NOT EXISTS \`schema_migrations\` (
    \`name\` VARCHAR(64) NOT NULL PRIMARY KEY,
    \`applied_at\` VARCHAR(32) NOT NULL
  ) ${TABLE_SUFFIX}`,
  `CREATE TABLE IF NOT EXISTS \`users\` (
    \`id\` VARCHAR(64) NOT NULL PRIMARY KEY,
    \`name\` VARCHAR(255) NOT NULL,
    \`vacation_days\` INT NOT NULL,
    \`color\` VARCHAR(16) NOT NULL,
    \`required_shifts\` INT NULL,
    \`max_consecutive_nights\` INT NULL,
    \`overnight_preference\` INT NULL,
    \`start_date\` CHAR(10) NULL,
    \`theme\` VARCHAR(8) NULL,
    \`version\` INT NOT NULL DEFAULT 1,
    \`position\` INT NOT NULL,
    \`first_name\` VARCHAR(100) NULL,
    \`last_name\` VARCHAR(100) NULL,
    \`email\` VARCHAR(255) NULL,
    \`employee_id\` VARCHAR(64) NULL
  ) ${TABLE_SUFFIX}`,
  `CREATE TABLE IF NOT EXISTS \`user_roles\` (
    \`user_id\` VARCHAR(64) NOT NULL,
    \`role_id\` VARCHAR(64) NOT NULL,
    \`position\` INT NOT NULL,
    PRIMARY KEY (\`user_id\`, \`role_id\`),
    FOREIGN KEY (\`user_id\`) REFERENCES \`users\`(\`id\`) ON DELETE CASCADE
  ) ${TABLE_SUFFIX}`,
  // A person's preference note: one row per person who has one, with its
  // screening flag and reason and an admin's review. Rewritten with the users
  // collection; the cascade drops it with its person.
  `CREATE TABLE IF NOT EXISTS \`preference_notes\` (
    \`user_id\` VARCHAR(64) NOT NULL PRIMARY KEY,
    \`text\` TEXT NOT NULL,
    \`status\` VARCHAR(16) NOT NULL,
    \`flag\` VARCHAR(32) NULL,
    \`reason\` TEXT NULL,
    \`review\` VARCHAR(16) NULL,
    FOREIGN KEY (\`user_id\`) REFERENCES \`users\`(\`id\`) ON DELETE CASCADE
  ) ${TABLE_SUFFIX}`,
  `CREATE TABLE IF NOT EXISTS \`roles\` (
    \`id\` VARCHAR(64) NOT NULL PRIMARY KEY,
    \`name\` VARCHAR(255) NOT NULL,
    \`system\` BOOLEAN NOT NULL DEFAULT FALSE,
    \`version\` INT NOT NULL DEFAULT 1,
    \`position\` INT NOT NULL,
    UNIQUE KEY \`uq_roles_name\` (\`name\`)
  ) ${TABLE_SUFFIX}`,
  `CREATE TABLE IF NOT EXISTS \`shift_types\` (
    \`id\` VARCHAR(64) NOT NULL PRIMARY KEY,
    \`name\` VARCHAR(255) NOT NULL,
    \`start_time\` CHAR(5) NOT NULL,
    \`end_time\` CHAR(5) NOT NULL,
    \`frequency\` VARCHAR(8) NOT NULL,
    \`day_of_week\` TINYINT NULL,
    \`staff_required\` INT NOT NULL,
    \`min_run\` INT NULL,
    \`max_run\` INT NULL,
    \`standby\` BOOLEAN NOT NULL DEFAULT FALSE,
    \`color\` VARCHAR(16) NOT NULL DEFAULT '',
    \`retired\` BOOLEAN NOT NULL DEFAULT FALSE,
    \`version\` INT NOT NULL DEFAULT 1,
    \`position\` INT NOT NULL
  ) ${TABLE_SUFFIX}`,
  `CREATE TABLE IF NOT EXISTS \`shift_type_allowed_roles\` (
    \`shift_type_id\` VARCHAR(64) NOT NULL,
    \`role_id\` VARCHAR(64) NOT NULL,
    \`position\` INT NOT NULL,
    PRIMARY KEY (\`shift_type_id\`, \`role_id\`),
    FOREIGN KEY (\`shift_type_id\`) REFERENCES \`shift_types\`(\`id\`) ON DELETE CASCADE
  ) ${TABLE_SUFFIX}`,
  // Outside shift types (ADR 0010): their own tables, sharing nothing with
  // shift types. No allowed roles = open to everyone.
  `CREATE TABLE IF NOT EXISTS \`outside_shift_types\` (
    \`id\` VARCHAR(64) NOT NULL PRIMARY KEY,
    \`name\` VARCHAR(255) NOT NULL,
    \`start_time\` CHAR(5) NOT NULL,
    \`end_time\` CHAR(5) NOT NULL,
    \`version\` INT NOT NULL DEFAULT 1,
    \`position\` INT NOT NULL
  ) ${TABLE_SUFFIX}`,
  `CREATE TABLE IF NOT EXISTS \`outside_shift_type_allowed_roles\` (
    \`outside_shift_type_id\` VARCHAR(64) NOT NULL,
    \`role_id\` VARCHAR(64) NOT NULL,
    \`position\` INT NOT NULL,
    PRIMARY KEY (\`outside_shift_type_id\`, \`role_id\`),
    FOREIGN KEY (\`outside_shift_type_id\`) REFERENCES \`outside_shift_types\`(\`id\`) ON DELETE CASCADE
  ) ${TABLE_SUFFIX}`,
  // Outside shifts (GLOSSARY.md): at most one per person per date. No
  // cross-collection foreign keys: deleting an outside shift type removes its
  // past outside shifts in the command.
  `CREATE TABLE IF NOT EXISTS \`outside_shifts\` (
    \`id\` VARCHAR(64) NOT NULL PRIMARY KEY,
    \`user_id\` VARCHAR(64) NOT NULL,
    \`date\` CHAR(10) NOT NULL,
    \`outside_shift_type_id\` VARCHAR(64) NOT NULL,
    \`version\` INT NOT NULL DEFAULT 1,
    \`position\` INT NOT NULL,
    INDEX \`idx_outside_shifts_type\` (\`outside_shift_type_id\`),
    UNIQUE KEY \`uq_outside_shifts_user_date\` (\`user_id\`, \`date\`)
  ) ${TABLE_SUFFIX}`,
  `CREATE TABLE IF NOT EXISTS \`settings\` (
    \`id\` TINYINT NOT NULL PRIMARY KEY CHECK (\`id\` = 1),
    \`max_vacation_per_day\` INT NOT NULL,
    \`holidays_required_per_year\` INT NOT NULL DEFAULT 0,
    \`cadence_anchor_date\` CHAR(10) NULL,
    \`cadence_length_unit\` VARCHAR(10) NULL,
    \`cadence_length_value\` INT NULL,
    \`version\` INT NOT NULL DEFAULT 1
  ) ${TABLE_SUFFIX}`,
  `CREATE TABLE IF NOT EXISTS \`meta\` (
    \`id\` TINYINT NOT NULL PRIMARY KEY CHECK (\`id\` = 1),
    \`rotation_cursor\` INT NOT NULL
  ) ${TABLE_SUFFIX}`,
  `CREATE TABLE IF NOT EXISTS \`time_off\` (
    \`id\` VARCHAR(64) NOT NULL PRIMARY KEY,
    \`user_id\` VARCHAR(64) NOT NULL,
    \`date\` CHAR(10) NOT NULL,
    \`type\` VARCHAR(10) NOT NULL,
    \`position\` INT NOT NULL,
    INDEX \`idx_time_off_user\` (\`user_id\`),
    INDEX \`idx_time_off_date_type\` (\`date\`, \`type\`),
    UNIQUE KEY \`uq_time_off_user_date\` (\`user_id\`, \`date\`)
  ) ${TABLE_SUFFIX}`,
  `CREATE TABLE IF NOT EXISTS \`away_time\` (
    \`id\` VARCHAR(64) NOT NULL PRIMARY KEY,
    \`user_id\` VARCHAR(64) NOT NULL,
    \`start_date\` CHAR(10) NOT NULL,
    \`end_date\` CHAR(10) NOT NULL,
    \`label\` VARCHAR(255) NULL,
    \`memo\` TEXT NULL,
    \`version\` INT NOT NULL DEFAULT 1,
    \`position\` INT NOT NULL
  ) ${TABLE_SUFFIX}`,
  `CREATE TABLE IF NOT EXISTS \`holidays\` (
    \`id\` VARCHAR(64) NOT NULL PRIMARY KEY,
    \`name\` VARCHAR(255) NOT NULL,
    \`workable\` BOOLEAN NOT NULL,
    \`recurrence_type\` VARCHAR(12) NOT NULL,
    \`month\` TINYINT NULL,
    \`day_of_month\` TINYINT NULL,
    \`weekday\` TINYINT NULL,
    \`ordinal\` TINYINT NULL,
    \`date\` CHAR(10) NULL,
    \`version\` INT NOT NULL DEFAULT 1,
    \`position\` INT NOT NULL
  ) ${TABLE_SUFFIX}`,
  `CREATE TABLE IF NOT EXISTS \`schedules\` (
    \`id\` VARCHAR(64) NOT NULL PRIMARY KEY,
    \`start_date\` CHAR(10) NOT NULL,
    \`end_date\` CHAR(10) NOT NULL,
    \`created_at\` VARCHAR(32) NOT NULL,
    \`preference_median\` DOUBLE NULL,
    \`version\` INT NOT NULL DEFAULT 1,
    \`position\` INT NOT NULL,
    UNIQUE KEY \`uq_schedules_start\` (\`start_date\`)
  ) ${TABLE_SUFFIX}`,
  // An included person, with their required shifts for this schedule
  // (ADR 0006; NULL = none).
  `CREATE TABLE IF NOT EXISTS \`schedule_users\` (
    \`schedule_id\` VARCHAR(64) NOT NULL,
    \`user_id\` VARCHAR(64) NOT NULL,
    \`position\` INT NOT NULL,
    \`required_shifts\` INT NULL,
    PRIMARY KEY (\`schedule_id\`, \`user_id\`),
    FOREIGN KEY (\`schedule_id\`) REFERENCES \`schedules\`(\`id\`) ON DELETE CASCADE
  ) ${TABLE_SUFFIX}`,
  // A schedule's included shift types (no FK to shift_types: a deleted type
  // stays listed, like assignments keep its id).
  `CREATE TABLE IF NOT EXISTS \`schedule_shift_types\` (
    \`schedule_id\` VARCHAR(64) NOT NULL,
    \`shift_type_id\` VARCHAR(64) NOT NULL,
    \`position\` INT NOT NULL,
    PRIMARY KEY (\`schedule_id\`, \`shift_type_id\`),
    FOREIGN KEY (\`schedule_id\`) REFERENCES \`schedules\`(\`id\`) ON DELETE CASCADE
  ) ${TABLE_SUFFIX}`,
  // Surrogate PK: duplicate (date, shiftTypeId) rows are legal when a shift
  // needs more than one person.
  `CREATE TABLE IF NOT EXISTS \`assignments\` (
    \`id\` BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    \`schedule_id\` VARCHAR(64) NOT NULL,
    \`date\` CHAR(10) NOT NULL,
    \`shift_type_id\` VARCHAR(64) NOT NULL,
    \`user_id\` VARCHAR(64) NOT NULL,
    \`position\` INT NOT NULL,
    INDEX \`idx_assignments_schedule\` (\`schedule_id\`),
    FOREIGN KEY (\`schedule_id\`) REFERENCES \`schedules\`(\`id\`) ON DELETE CASCADE
  ) ${TABLE_SUFFIX}`,
  `CREATE TABLE IF NOT EXISTS \`schedule_unfilled\` (
    \`id\` BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    \`schedule_id\` VARCHAR(64) NOT NULL,
    \`date\` CHAR(10) NOT NULL,
    \`shift_type_id\` VARCHAR(64) NOT NULL,
    \`position\` INT NOT NULL,
    FOREIGN KEY (\`schedule_id\`) REFERENCES \`schedules\`(\`id\`) ON DELETE CASCADE
  ) ${TABLE_SUFFIX}`,
  // Contractor shifts. Surrogate PK like the two above: a shift needing more
  // than one person may have several contractor shifts. A NULL label shows
  // as "Contractor".
  `CREATE TABLE IF NOT EXISTS \`schedule_contractor_shifts\` (
    \`id\` BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    \`schedule_id\` VARCHAR(64) NOT NULL,
    \`date\` CHAR(10) NOT NULL,
    \`shift_type_id\` VARCHAR(64) NOT NULL,
    \`label\` VARCHAR(255) NULL,
    \`position\` INT NOT NULL,
    FOREIGN KEY (\`schedule_id\`) REFERENCES \`schedules\`(\`id\`) ON DELETE CASCADE
  ) ${TABLE_SUFFIX}`,
  `CREATE TABLE IF NOT EXISTS \`schedule_counts\` (
    \`schedule_id\` VARCHAR(64) NOT NULL,
    \`user_id\` VARCHAR(64) NOT NULL,
    \`shift_count\` DOUBLE NOT NULL,
    PRIMARY KEY (\`schedule_id\`, \`user_id\`),
    FOREIGN KEY (\`schedule_id\`) REFERENCES \`schedules\`(\`id\`) ON DELETE CASCADE
  ) ${TABLE_SUFFIX}`,
  `CREATE TABLE IF NOT EXISTS \`schedule_warnings\` (
    \`id\` BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    \`schedule_id\` VARCHAR(64) NOT NULL,
    \`message\` TEXT NOT NULL,
    \`position\` INT NOT NULL,
    FOREIGN KEY (\`schedule_id\`) REFERENCES \`schedules\`(\`id\`) ON DELETE CASCADE
  ) ${TABLE_SUFFIX}`,
  // One row per vacation charge: the day it covers (its vacation year comes
  // from that date) and why it was made.
  `CREATE TABLE IF NOT EXISTS \`schedule_vacation_charges\` (
    \`id\` BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    \`schedule_id\` VARCHAR(64) NOT NULL,
    \`user_id\` VARCHAR(64) NOT NULL,
    \`date\` CHAR(10) NOT NULL,
    \`cause\` VARCHAR(16) NOT NULL,
    \`position\` INT NOT NULL,
    INDEX \`idx_vacation_charges_schedule\` (\`schedule_id\`),
    FOREIGN KEY (\`schedule_id\`) REFERENCES \`schedules\`(\`id\`) ON DELETE CASCADE
  ) ${TABLE_SUFFIX}`,
  `CREATE TABLE IF NOT EXISTS \`schedule_extra_elections\` (
    \`schedule_id\` VARCHAR(64) NOT NULL,
    \`user_id\` VARCHAR(64) NOT NULL,
    \`incentive\` DOUBLE NOT NULL,
    PRIMARY KEY (\`schedule_id\`, \`user_id\`),
    FOREIGN KEY (\`schedule_id\`) REFERENCES \`schedules\`(\`id\`) ON DELETE CASCADE
  ) ${TABLE_SUFFIX}`,
  // Elected vacation days per vacation year (an election's incentive days
  // live on schedule_extra_elections).
  `CREATE TABLE IF NOT EXISTS \`schedule_election_vacation\` (
    \`schedule_id\` VARCHAR(64) NOT NULL,
    \`user_id\` VARCHAR(64) NOT NULL,
    \`year\` INT NOT NULL,
    \`days\` DOUBLE NOT NULL,
    PRIMARY KEY (\`schedule_id\`, \`user_id\`, \`year\`),
    FOREIGN KEY (\`schedule_id\`) REFERENCES \`schedules\`(\`id\`) ON DELETE CASCADE
  ) ${TABLE_SUFFIX}`,
  // Each included person's overnight share on a schedule: the overnight and
  // all counting shifts they hold, and the overnight target the schedule was
  // built with (a fraction). The share itself is overnight / counting.
  `CREATE TABLE IF NOT EXISTS \`schedule_overnight_shares\` (
    \`schedule_id\` VARCHAR(64) NOT NULL,
    \`user_id\` VARCHAR(64) NOT NULL,
    \`overnight\` INT NOT NULL,
    \`counting\` INT NOT NULL,
    \`target\` DOUBLE NOT NULL,
    PRIMARY KEY (\`schedule_id\`, \`user_id\`),
    FOREIGN KEY (\`schedule_id\`) REFERENCES \`schedules\`(\`id\`) ON DELETE CASCADE
  ) ${TABLE_SUFFIX}`,
  `CREATE TABLE IF NOT EXISTS \`schedule_preference_asks\` (
    \`schedule_id\` VARCHAR(64) NOT NULL,
    \`user_id\` VARCHAR(64) NOT NULL,
    \`asks\` DOUBLE NOT NULL,
    PRIMARY KEY (\`schedule_id\`, \`user_id\`),
    FOREIGN KEY (\`schedule_id\`) REFERENCES \`schedules\`(\`id\`) ON DELETE CASCADE
  ) ${TABLE_SUFFIX}`,
  `CREATE TABLE IF NOT EXISTS \`trades\` (
    \`id\` VARCHAR(64) NOT NULL PRIMARY KEY,
    \`schedule_id\` VARCHAR(64) NOT NULL,
    \`type\` VARCHAR(10) NOT NULL,
    \`status\` VARCHAR(10) NOT NULL,
    \`from_user_id\` VARCHAR(64) NOT NULL,
    \`offered_date\` CHAR(10) NOT NULL,
    \`offered_shift_type_id\` VARCHAR(64) NOT NULL,
    \`to_user_id\` VARCHAR(64) NULL,
    \`requested_date\` CHAR(10) NULL,
    \`requested_shift_type_id\` VARCHAR(64) NULL,
    \`claimed_by\` VARCHAR(64) NULL,
    \`created_at\` VARCHAR(32) NOT NULL,
    \`resolved_at\` VARCHAR(32) NULL,
    \`position\` INT NOT NULL
  ) ${TABLE_SUFFIX}`,
  `CREATE TABLE IF NOT EXISTS \`trade_responses\` (
    \`id\` BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    \`trade_id\` VARCHAR(64) NOT NULL,
    \`user_id\` VARCHAR(64) NOT NULL,
    \`date\` CHAR(10) NOT NULL,
    \`shift_type_id\` VARCHAR(64) NOT NULL,
    \`at\` VARCHAR(32) NOT NULL,
    \`position\` INT NOT NULL,
    FOREIGN KEY (\`trade_id\`) REFERENCES \`trades\`(\`id\`) ON DELETE CASCADE
  ) ${TABLE_SUFFIX}`,
  `CREATE TABLE IF NOT EXISTS \`notifications\` (
    \`id\` VARCHAR(64) NOT NULL PRIMARY KEY,
    \`user_id\` VARCHAR(64) NOT NULL,
    \`message\` TEXT NOT NULL,
    \`trade_id\` VARCHAR(64) NULL,
    \`is_read\` BOOLEAN NOT NULL DEFAULT FALSE,
    \`dismissed\` BOOLEAN NULL,
    \`created_at\` VARCHAR(32) NOT NULL,
    \`position\` INT NOT NULL,
    INDEX \`idx_notifications_user\` (\`user_id\`)
  ) ${TABLE_SUFFIX}`,
  // Agent passes running or waiting for an admin's choice (#123): the Db's
  // agentRuns. agent_runs and agent_run_logs are the two exceptions to
  // "child tables, not JSON": a run's generator draft, agent version and
  // moves are a working copy read and written whole, never queried by field,
  // and dropped when the admin saves or discards, so they are kept as JSON
  // text (as are its limits and tokens). UNIQUE start_date: one run or
  // preview per schedule block.
  `CREATE TABLE IF NOT EXISTS \`agent_runs\` (
    \`id\` VARCHAR(64) NOT NULL PRIMARY KEY,
    \`start_date\` CHAR(10) NOT NULL,
    \`end_date\` CHAR(10) NOT NULL,
    \`status\` VARCHAR(16) NOT NULL,
    \`started_by\` VARCHAR(64) NOT NULL,
    \`started_at\` VARCHAR(32) NOT NULL,
    \`draft\` LONGTEXT NOT NULL,
    \`assignments\` LONGTEXT NOT NULL,
    \`unfilled\` LONGTEXT NOT NULL,
    \`moves\` LONGTEXT NOT NULL,
    \`rejected\` LONGTEXT NOT NULL,
    \`error\` TEXT NULL,
    \`model\` VARCHAR(64) NOT NULL,
    \`limits\` TEXT NOT NULL,
    \`run_instructions\` TEXT NULL,
    \`tokens\` TEXT NOT NULL,
    \`position\` INT NOT NULL,
    UNIQUE KEY \`uq_agent_runs_block\` (\`start_date\`)
  ) ${TABLE_SUFFIX}`,
  // Agent pass run logs (#128): the Db's agentRunLogs. The other exception
  // to "child tables, not JSON" (see agent_runs): the moves, rejected moves
  // and comparison are JSON text, an audit record read whole, never queried
  // by field. schedule_id is the schedule the decision
  // saved (null when discarded or failed: the log stays on its block,
  // start_date); no FK (no cross-collection FKs), so deleteSchedule drops a
  // schedule's logs itself.
  `CREATE TABLE IF NOT EXISTS \`agent_run_logs\` (
    \`id\` VARCHAR(64) NOT NULL PRIMARY KEY,
    \`run_id\` VARCHAR(64) NOT NULL,
    \`schedule_id\` VARCHAR(64) NULL,
    \`start_date\` CHAR(10) NOT NULL,
    \`end_date\` CHAR(10) NOT NULL,
    \`started_by\` VARCHAR(64) NOT NULL,
    \`started_at\` VARCHAR(32) NOT NULL,
    \`model\` VARCHAR(64) NOT NULL,
    \`limits\` TEXT NOT NULL,
    \`run_instructions\` TEXT NULL,
    \`moves\` LONGTEXT NOT NULL,
    \`rejected\` LONGTEXT NOT NULL,
    \`comparison\` TEXT NOT NULL,
    \`outcome\` VARCHAR(32) NOT NULL,
    \`error\` TEXT NULL,
    \`decided_by\` VARCHAR(64) NOT NULL,
    \`decided_at\` VARCHAR(32) NOT NULL,
    \`tokens\` TEXT NOT NULL,
    \`position\` INT NOT NULL,
    INDEX \`idx_agent_run_logs_schedule\` (\`schedule_id\`),
    INDEX \`idx_agent_run_logs_block\` (\`start_date\`)
  ) ${TABLE_SUFFIX}`,
  // IMPORTANT: user_credentials and sessions are deliberately OUTSIDE the Db
  // collection-replace machinery and have NO FK to users. The users collection
  // is rewritten (DELETE+re-INSERT, same ids) on every roster edit, and a
  // cascade would wipe credentials. Rows are keyed by the stable user id;
  // cleanup is explicit in the delete-user route.
  `CREATE TABLE IF NOT EXISTS \`user_credentials\` (
    \`user_id\` VARCHAR(64) NOT NULL PRIMARY KEY,
    \`password_hash\` VARCHAR(255) NULL,
    \`invite_token_hash\` CHAR(64) NULL,
    \`invite_token_expiry\` VARCHAR(32) NULL,
    \`registered\` BOOLEAN NOT NULL DEFAULT FALSE
  ) ${TABLE_SUFFIX}`,
  `CREATE TABLE IF NOT EXISTS \`sessions\` (
    \`id\` CHAR(64) NOT NULL PRIMARY KEY,
    \`user_id\` VARCHAR(64) NOT NULL,
    \`created_at\` VARCHAR(32) NOT NULL,
    \`expires_at\` VARCHAR(32) NOT NULL,
    INDEX \`idx_sessions_user\` (\`user_id\`)
  ) ${TABLE_SUFFIX}`,
  // Server-held secrets (today only the encrypted Anthropic API key, ADR
  // 0008). Also OUTSIDE the Db collections, so no state read, tab payload,
  // export or backup ever carries them. Values are ciphertext, never plain.
  `CREATE TABLE IF NOT EXISTS \`app_secrets\` (
    \`name\` VARCHAR(64) NOT NULL PRIMARY KEY,
    \`value\` TEXT NOT NULL
  ) ${TABLE_SUFFIX}`,
];

// CREATE TABLE IF NOT EXISTS skips existing tables, so columns/indexes added
// after a database was first created need explicit, idempotent ALTERs.
async function ensureColumn(pool: Pool, table: string, column: string, ddl: string): Promise<void> {
  const [rows] = await pool.query(
    'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
    [table, column]
  );
  if (!(rows as unknown[]).length) {
    await pool.query(`ALTER TABLE \`${table}\` ADD COLUMN ${ddl}`);
  }
}

async function tableExists(conn: Pool | PoolConnection, table: string): Promise<boolean> {
  const [rows] = await conn.query(
    'SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
    [table]
  );
  return (rows as unknown[]).length > 0;
}

async function columnExists(conn: Pool | PoolConnection, table: string, column: string): Promise<boolean> {
  const [rows] = await conn.query(
    'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
    [table, column]
  );
  return (rows as unknown[]).length > 0;
}

type LegacyScheduleRow = { id: string; start_date: string };
type LegacyChargeRow = { schedule_id: string; user_id: string; days: number };
type LegacyElectionRow = { schedule_id: string; user_id: string; vacation: number; incentive: number };

// The rows migrateToVacationYears writes, from the old rows: one
// schedule_vacation_charges row per legacy charge ([schedule, user, date,
// cause, position]) and one schedule_election_vacation row per elected year
// ([schedule, user, year, days]). Pure, so it's testable without MySQL.
// Throws (failing the migration) on a fractional old count.
export function legacySettlementRows(
  schedules: LegacyScheduleRow[], chargeRows: LegacyChargeRow[], electionRows: LegacyElectionRow[]
): { charges: [string, string, string, string, number][]; vacation: [string, string, number, number][] } {
  const charges: [string, string, string, string, number][] = [];
  const vacation: [string, string, number, number][] = [];
  for (const { id, start_date } of schedules) {
    const vacationCharged: Record<string, number> = {};
    for (const r of chargeRows) if (r.schedule_id === id) vacationCharged[r.user_id] = Number(r.days);
    const extraElections: Record<string, { vacation: number; incentive: number }> = {};
    for (const r of electionRows) {
      if (r.schedule_id === id) extraElections[r.user_id] = { vacation: Number(r.vacation), incentive: Number(r.incentive) };
    }
    const migrated = migrateLegacySettlement({ id, startDate: start_date, vacationCharged, extraElections });
    migrated.vacationCharges.forEach((c, i) => charges.push([id, c.userId, c.date, c.cause, i]));
    for (const [userId, el] of Object.entries(migrated.extraElections)) {
      for (const year of electedYears(el)) vacation.push([id, userId, year, electedVacationInYear(el, year)]);
    }
  }
  return { charges, vacation };
}

// Run a migration's row copy on one connection in one transaction: committed
// if `fn` resolves, rolled back (and rethrown) if it throws.
async function inTransaction(pool: Pool, fn: (conn: PoolConnection) => Promise<void>): Promise<void> {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await fn(conn);
    await conn.commit();
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

// Per-day vacation years (#37): the old per-schedule charge counts
// (schedule_vacation_charged) become dated `legacy` charges on each
// schedule's start date, and each election's vacation days move to the
// start date's vacation year, through settlement's migrateLegacySettlement,
// so no year balance changes. Idempotent: the row copy runs in one
// transaction that first clears any half-finished copy, and the old
// table/column are dropped only after it commits.
async function migrateToVacationYears(pool: Pool): Promise<void> {
  const oldCharges = await tableExists(pool, 'schedule_vacation_charged');
  const oldElections = await columnExists(pool, 'schedule_extra_elections', 'vacation');
  if (!oldCharges && !oldElections) return;
  await inTransaction(pool, async (conn) => {
    const [schedRows] = await conn.query('SELECT `id`, `start_date` FROM `schedules`');
    const [chargeRows] = oldCharges
      ? await conn.query('SELECT `schedule_id`, `user_id`, `days` FROM `schedule_vacation_charged` ORDER BY `schedule_id`, `user_id`')
      : [[]];
    const [electionRows] = oldElections
      ? await conn.query('SELECT `schedule_id`, `user_id`, `vacation`, `incentive` FROM `schedule_extra_elections` ORDER BY `schedule_id`, `user_id`')
      : [[]];
    const { charges, vacation } = legacySettlementRows(
      schedRows as LegacyScheduleRow[], chargeRows as LegacyChargeRow[], electionRows as LegacyElectionRow[]
    );
    if (oldCharges) {
      await conn.query("DELETE FROM `schedule_vacation_charges` WHERE `cause` = 'legacy'");
      if (charges.length) {
        await conn.query('INSERT INTO `schedule_vacation_charges` (`schedule_id`, `user_id`, `date`, `cause`, `position`) VALUES ?', [charges]);
      }
    }
    if (oldElections && vacation.length) {
      await conn.query(
        'INSERT INTO `schedule_election_vacation` (`schedule_id`, `user_id`, `year`, `days`) VALUES ? ON DUPLICATE KEY UPDATE `days` = VALUES(`days`)',
        [vacation]
      );
    }
  });
  if (oldCharges) await pool.query('DROP TABLE `schedule_vacation_charged`');
  if (oldElections) await pool.query('ALTER TABLE `schedule_extra_elections` DROP COLUMN `vacation`');
}

// Whether a shift type saved with the old fairness `weight` is standby: only
// weight exactly 0 was standby; blank (automatic), 1 and every other positive
// weight counted. Pure, so it's testable without MySQL.
export function standbyFromWeight(weight: number | null | undefined): boolean {
  return weight === 0;
}

// Standby replaces weight (#73): each shift type's `standby` is set from its
// old `weight`, keeping every shift's counting status, so no schedule needs
// re-settling (ADR 0004). Runs only while the old column still exists, so
// it's a no-op on an upgraded database; the column is dropped only after the
// update commits, so an interrupted run just repeats.
async function migrateWeightToStandby(pool: Pool): Promise<void> {
  if (!(await columnExists(pool, 'shift_types', 'weight'))) return;
  await ensureColumn(pool, 'shift_types', 'standby', '`standby` BOOLEAN NOT NULL DEFAULT FALSE');
  await inTransaction(pool, async (conn) => {
    const [rows] = await conn.query('SELECT `id`, `weight` FROM `shift_types`');
    for (const r of rows as { id: string; weight: number | null }[]) {
      await conn.query('UPDATE `shift_types` SET `standby` = ? WHERE `id` = ?', [standbyFromWeight(r.weight) ? 1 : 0, r.id]);
    }
  });
  await pool.query('ALTER TABLE `shift_types` DROP COLUMN `weight`');
}

// The schedule_shift_types rows ([schedule, shift type, position]) that give
// each schedule without included shift types every shift type in
// `shiftTypes` (ordered by position). Pure, so it's testable without MySQL.
export function includedShiftTypeRows(
  schedules: { id: string }[], existing: { schedule_id: string }[], shiftTypes: { id: string }[]
): [string, string, number][] {
  const done = new Set(existing.map((r) => r.schedule_id));
  const rows: [string, string, number][] = [];
  for (const { id } of schedules) {
    if (done.has(id)) continue;
    shiftTypes.forEach((st, i) => rows.push([id, st.id, i]));
  }
  return rows;
}

// Included shift types (#80): every schedule built before a schedule chose
// its shift types includes all shift types that exist at migration. A built
// schedule always has at least one, so "has none" marks one still to migrate;
// that makes the migration idempotent without a marker.
async function migrateIncludedShiftTypes(pool: Pool): Promise<void> {
  await inTransaction(pool, async (conn) => {
    const [schedules] = await conn.query('SELECT `id` FROM `schedules` ORDER BY `position`');
    const [existing] = await conn.query('SELECT DISTINCT `schedule_id` FROM `schedule_shift_types`');
    const [shiftTypes] = await conn.query('SELECT `id` FROM `shift_types` ORDER BY `position`');
    const rows = includedShiftTypeRows(
      schedules as { id: string }[], existing as { schedule_id: string }[], shiftTypes as { id: string }[]
    );
    if (rows.length) {
      await conn.query('INSERT INTO `schedule_shift_types` (`schedule_id`, `shift_type_id`, `position`) VALUES ?', [rows]);
    }
  });
}

// The schedule_users updates ([required shifts, schedule, person]) that give
// each included person their current usual required shifts
// (users.required_shifts); a person no longer in the roster gets none. Pure,
// so it's testable without MySQL.
type PersonValueRow = [number | null, string, string];
export function schedulePersonValueRows(
  scheduleUsers: { schedule_id: string; user_id: string }[],
  users: { id: string; required_shifts: number | null }[]
): PersonValueRow[] {
  const byId = new Map(users.map((u) => [u.id, u]));
  return scheduleUsers.map(({ schedule_id, user_id }) => [byId.get(user_id)?.required_shifts ?? null, schedule_id, user_id]);
}

// Per-schedule required shifts (#81, ADR 0006): every schedule built before
// then freezes each included person's required shifts as they stand now, so
// its settlement doesn't move. Runs once, when the column is first added
// (it's added here, not in CREATE TABLE's existing-table skip).
async function migratePersonValues(pool: Pool): Promise<void> {
  if (await columnExists(pool, 'schedule_users', 'required_shifts')) return;
  await pool.query('ALTER TABLE `schedule_users` ADD COLUMN `required_shifts` INT NULL');
  // DDL commits on its own: if the fill fails, drop the column again so the
  // next boot retries instead of leaving everyone with no values.
  await inTransaction(pool, async (conn) => {
    const [scheduleUsers] = await conn.query('SELECT `schedule_id`, `user_id` FROM `schedule_users`');
    const [users] = await conn.query('SELECT `id`, `required_shifts` FROM `users`');
    const rows = schedulePersonValueRows(
      scheduleUsers as { schedule_id: string; user_id: string }[],
      users as { id: string; required_shifts: number | null }[]
    );
    for (const row of rows) {
      await conn.query('UPDATE `schedule_users` SET `required_shifts` = ? WHERE `schedule_id` = ? AND `user_id` = ?', row);
    }
  }).catch(async (e) => {
    await pool.query('ALTER TABLE `schedule_users` DROP COLUMN `required_shifts`');
    throw e;
  });
}

// The shift maximum is removed (#157, ADR 0012): drop the person's usual
// maximum and each schedule's per-person maximum. Saved schedules aren't
// migrated (their maximum isn't folded into required shifts). Each column is
// dropped only while it exists, so every later boot is a no-op.
export async function dropShiftMaximum(pool: Pool): Promise<void> {
  for (const [table, column] of [['users', 'max_shifts_override'], ['schedule_users', 'max_shifts']]) {
    if (await columnExists(pool, table, column)) await pool.query(`ALTER TABLE \`${table}\` DROP COLUMN \`${column}\``);
  }
}

// The users updates ([colour, person]) that move every person, in list
// order, onto the palette through the pick rule, so no two share a colour up
// to 15; none once the migration has run. Pure, so it's testable without MySQL.
export function personColorRows(users: { id: string }[], alreadyRun: boolean): [string, string][] {
  if (alreadyRun) return [];
  const given: string[] = [];
  return users.map(({ id }) => {
    const color = pickColor(given);
    given.push(color);
    return [color, id];
  });
}

// The shift_types updates ([colour, shift type]) that give every shift type
// without a colour one (#135), in definition order, through the palette rule
// against the colours already present; none once the back-fill has run.
// Pure, so it's testable without MySQL.
export function shiftTypeColorRows(shiftTypes: { id: string; color: string }[], alreadyRun: boolean): [string, string][] {
  if (alreadyRun) return [];
  const given = shiftTypes.map((s) => s.color).filter(Boolean);
  const rows: [string, string][] = [];
  for (const { id, color } of shiftTypes) {
    if (color) continue;
    const picked = pickColor(given);
    given.push(picked);
    rows.push([picked, id]);
  }
  return rows;
}

// A one-time colour migration on `table` (users or shift_types): reads every
// row's id and colour in position order, writes the [colour, id] updates
// `rowsFor` gives, and marks `marker` in schema_migrations, all in one
// transaction. The rows' own colours can't tell whether it has run (a new row
// gets a palette colour too), so the marker is what stops a restart from
// re-colouring rows an admin has since changed.
async function migrateColorsOnce(
  pool: Pool,
  table: 'users' | 'shift_types',
  marker: string,
  rowsFor: (rows: { id: string; color: string }[], alreadyRun: boolean) => [string, string][],
): Promise<void> {
  await inTransaction(pool, async (conn) => {
    const [found] = await conn.query('SELECT 1 FROM `schema_migrations` WHERE `name` = ? FOR UPDATE', [marker]);
    const [rows] = await conn.query(`SELECT \`id\`, \`color\` FROM \`${table}\` ORDER BY \`position\``);
    const alreadyRun = (found as unknown[]).length > 0;
    for (const row of rowsFor(rows as { id: string; color: string }[], alreadyRun)) {
      await conn.query(`UPDATE \`${table}\` SET \`color\` = ? WHERE \`id\` = ?`, row);
    }
    if (alreadyRun) return;
    // IGNORE: another instance booting at the same moment colours the same way.
    await conn.query('INSERT IGNORE INTO `schema_migrations` (`name`, `applied_at`) VALUES (?, ?)', [marker, new Date().toISOString()]);
  });
}

// The new palette (#133): re-colour every existing person once.
const migratePersonPalette = (pool: Pool) =>
  migrateColorsOnce(pool, 'users', 'person-palette-133', personColorRows);

// Shift types gain a colour (#135): back-fill one for each that has none, once.
async function migrateShiftTypeColors(pool: Pool): Promise<void> {
  await ensureColumn(pool, 'shift_types', 'color', "`color` VARCHAR(16) NOT NULL DEFAULT ''");
  await migrateColorsOnce(pool, 'shift_types', 'shift-type-color-135', shiftTypeColorRows);
}

async function ensureIndex(pool: Pool, table: string, index: string, ddl: string): Promise<void> {
  const [rows] = await pool.query(
    'SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1',
    [table, index]
  );
  // A unique ALTER failing on dirty pre-existing data fails boot loudly on
  // purpose — clean the duplicates rather than tolerating them silently.
  if (!(rows as unknown[]).length) {
    await pool.query(`ALTER TABLE \`${table}\` ADD ${ddl}`);
  }
}

// Tables whose rows carry a version (schedules since #86). Adding the column
// to an existing table gives every row the initial version, 1.
const VERSIONED_TABLES = ['users', 'roles', 'shift_types', 'outside_shift_types', 'outside_shifts', 'settings', 'away_time', 'holidays', 'schedules'];

// A schedule's version from its row: a row from before the column (or with
// its default) is at the initial version, 1. Pure, so it's testable without
// MySQL.
export const scheduleVersionFromRow = (row: { version?: number | null }): number => row.version ?? 1;

export async function ensureSchema(pool: Pool): Promise<void> {
  for (const stmt of SCHEMA_STATEMENTS) await pool.query(stmt);
  // The lock row every mutation FOR UPDATEs (idempotent).
  await pool.query('INSERT IGNORE INTO `app_lock` (`id`) VALUES (1)');
  // Migrations for databases created before these columns/keys existed.
  for (const t of VERSIONED_TABLES) {
    await ensureColumn(pool, t, 'version', '`version` INT NOT NULL DEFAULT 1');
  }
  // Retired shift types (ADR 0009): every existing type is in use.
  await ensureColumn(pool, 'shift_types', 'retired', '`retired` BOOLEAN NOT NULL DEFAULT FALSE');
  await ensureColumn(pool, 'away_time', 'label', '`label` VARCHAR(255) NULL');
  await ensureColumn(pool, 'away_time', 'memo', '`memo` TEXT NULL');
  await ensureIndex(pool, 'time_off', 'uq_time_off_user_date', 'UNIQUE KEY `uq_time_off_user_date` (`user_id`, `date`)');
  await ensureIndex(pool, 'schedules', 'uq_schedules_start', 'UNIQUE KEY `uq_schedules_start` (`start_date`)');
  await ensureIndex(pool, 'roles', 'uq_roles_name', 'UNIQUE KEY `uq_roles_name` (`name`)');
  // Auth columns added after initial schema.
  await ensureColumn(pool, 'users', 'first_name', '`first_name` VARCHAR(100) NULL');
  await ensureColumn(pool, 'users', 'last_name', '`last_name` VARCHAR(100) NULL');
  await ensureColumn(pool, 'users', 'email', '`email` VARCHAR(255) NULL');
  await ensureColumn(pool, 'users', 'employee_id', '`employee_id` VARCHAR(64) NULL');
  await ensureColumn(pool, 'users', 'overnight_preference', '`overnight_preference` INT NULL');
  // A preference note's flag, reason and review, for databases whose
  // preference_notes table predates those columns.
  await ensureColumn(pool, 'preference_notes', 'flag', '`flag` VARCHAR(32) NULL');
  await ensureColumn(pool, 'preference_notes', 'reason', '`reason` TEXT NULL');
  await ensureColumn(pool, 'preference_notes', 'review', '`review` VARCHAR(16) NULL');
  // MySQL UNIQUE allows multiple NULLs, so this is safe while email is still optional.
  await ensureIndex(pool, 'users', 'uq_users_email', 'UNIQUE KEY `uq_users_email` (`email`)');
  await migrateToVacationYears(pool);
  await migrateWeightToStandby(pool);
  await migrateIncludedShiftTypes(pool);
  await migratePersonValues(pool);
  await dropShiftMaximum(pool);
  await migratePersonPalette(pool);
  await migrateShiftTypeColors(pool);
}
