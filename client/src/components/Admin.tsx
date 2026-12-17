import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../api';
import { DOW, MONTHS, formatTime, todayYmd, prettyDate } from '../dates';
import { UNITS, selectableBlocks, isValidCadence, cadenceChangeProblem, sameCadence } from '../../../shared/blocks.js';
import RoleMultiSelect from './RoleMultiSelect';
import BuildScheduleModal from './BuildScheduleModal';
import AgentPassPreview, { retiredRunNote, runStateLabel, useAgentRuns } from './AgentPassPreview';
import AgentRunLogs, { type LogsOf } from './AgentRunLogs';
import { safeBg } from '../contrast';
import { PALETTE } from '../../../shared/palette.js';
import { yearBalance } from '../../../shared/settlement.js';
import { isShiftTypeScheduled, shiftTypesInUse, standbyLock } from '../../../shared/shiftTypeLifecycle.js';
import { outsideShiftTypeDeleteLock, outsideShiftTypeTimesLock } from '../../../shared/outsideShifts.js';
import { blockHasStarted } from '../../../shared/rebuild.js';
import { versionOf, settingsVersion } from '../versions';
import {
  PREFERENCE_NOTE_REVIEW_LABEL, PREFERENCE_NOTE_STATUS_LABEL, preferenceNoteFlagState, preferenceNoteFlagText,
  type PreferenceNoteFlagState,
} from '../../../shared/preferenceNote.js';
import type { ApiKeyStatus, AppState, OutsideShiftType, PreferenceNoteReview, Schedule, ShiftType, User, HolidayRecurrence } from '../../../shared/types.js';
import type { Act } from '../App';
import type { Capability } from '../../../shared/capabilities.js';

interface Props { db: AppState; act: Act; }

const SECTION_IDS = ['shift-types', 'outside-shift-types', 'roster', 'roles', 'settings', 'generate', 'away-time', 'holidays', 'preference-notes', 'anthropic-key'] as const;
type SectionId = typeof SECTION_IDS[number];

interface Collapse { collapsed: Set<SectionId>; toggle: (id: SectionId) => void; }
const CollapseContext = createContext<Collapse>({ collapsed: new Set(), toggle: () => {} });

// Collapsed state lives only as long as this tab is mounted, so every visit to
// the Admin tab starts with all sections expanded.
export default function Admin({ db, act, can }: Props & { can: (c: Capability) => boolean }) {
  const [collapsed, setCollapsed] = useState<Set<SectionId>>(() => new Set());
  const toggle = (id: SectionId) => setCollapsed((prev) => {
    const next = new Set(prev);
    next.has(id) ? next.delete(id) : next.add(id);
    return next;
  });

  return (
    <CollapseContext.Provider value={{ collapsed, toggle }}>
      <div className="admin-toolbar">
        <button className="btn ghost sm" type="button" onClick={() => setCollapsed(new Set())}>Expand all</button>
        <button className="btn ghost sm" type="button" onClick={() => setCollapsed(new Set(SECTION_IDS))}>Collapse all</button>
      </div>
      <ShiftTypes db={db} act={act} />
      <OutsideShiftTypes db={db} act={act} />
      <Roster db={db} act={act} />
      <RolesManager db={db} act={act} />
      <Settings db={db} act={act} />
      <GenerateSchedule db={db} act={act} />
      <AwayTimeManager db={db} act={act} />
      <HolidaysManager db={db} act={act} />
      <PreferenceNotes db={db} act={act} />
      {can('buildSchedules') && <AnthropicKey />}
    </CollapseContext.Provider>
  );
}

// The body stays mounted while collapsed (just hidden) so a half-filled add
// form survives collapsing and expanding its section.
function AdminSection({ id, title, children }: { id: SectionId; title: string; children: ReactNode }) {
  const { collapsed, toggle } = useContext(CollapseContext);
  const open = !collapsed.has(id);
  const bodyId = `admin-section-${id}`;
  return (
    <section className="card" data-section={id}>
      <h2 className="section-head">
        <button type="button" className="section-toggle" aria-expanded={open} aria-controls={bodyId} onClick={() => toggle(id)}>
          <span className="section-chevron" aria-hidden="true">▶</span>
          {title}
        </button>
      </h2>
      <div className="section-body" id={bodyId} hidden={!open}>
        {children}
      </div>
    </section>
  );
}

const BLANK_SHIFT = {
  name: '', startTime: '08:00', endTime: '16:00',
  frequency: 'daily', dayOfWeek: 1, staffRequired: 1,
  minRun: '', maxRun: '', standby: false, allowedRoles: [] as string[],
  // No colour picked: the server picks one by the palette rule (#135).
  color: undefined as string | undefined,
};

const STANDBY_HELP = "Standby shifts don't count toward required shifts, and need no rest around them, except that no shift may start during one.";
// Why a scheduled shift type offers Retire where Delete would be (ADR 0009).
const RETIRE_WHY = "It's in saved schedules, so it can't be deleted. Retiring leaves it out of new schedules and keeps past ones as they are.";

function ShiftTypes({ db, act }: Props) {
  const [form, setForm] = useState<any>(BLANK_SHIFT);
  const [editingId, setEditingId] = useState<string | null>(null);
  const set = (k: string) => (e: any) => setForm({ ...form, [k]: e.target.value });
  const roleName = (id: string) => db.roles.find((r) => r.id === id)?.name || id;

  const startEdit = (s: ShiftType) => {
    setEditingId(s.id);
    setForm({
      name: s.name,
      startTime: s.startTime,
      endTime: s.endTime,
      frequency: s.frequency,
      dayOfWeek: s.dayOfWeek ?? 1,
      staffRequired: s.staffRequired,
      // Show blank rather than the implicit "1" default so the form keeps its
      // "blank = no grouping" meaning.
      minRun: (s.minRun ?? 0) > 1 ? s.minRun : '',
      maxRun: s.maxRun ?? '',
      standby: s.standby,
      allowedRoles: s.allowedRoles ?? [],
      color: s.color,
    });
  };
  const cancelEdit = () => { setEditingId(null); setForm(BLANK_SHIFT); };
  // Retired types aren't listed, so they can't be edited (ADR 0009).
  const shiftTypes = shiftTypesInUse(db.shiftTypes);
  // The type being edited left the list (retired or deleted, here or by
  // another admin): its stale form closes.
  const editingListed = !editingId || shiftTypes.some((s) => s.id === editingId);
  useEffect(() => { if (!editingListed) cancelEdit(); }, [editingListed]);

  // Standby is locked once the shift type being edited is scheduled (ADR
  // 0005): the reason, or null when it can change.
  const editing = editingId ? db.shiftTypes.find((s) => s.id === editingId) : undefined;
  const standbyLocked = editing ? standbyLock(db, editing) : null;

  const submit = async (e: any) => {
    e.preventDefault();
    const ok = await act(() =>
      editingId
        ? api.updateShiftType(editingId, { ...form, expectedVersion: versionOf('shiftTypes', editingId) })
        : api.addShiftType(form)
    );
    if (ok) cancelEdit();
  };

  return (
    <AdminSection id="shift-types" title="⏰ Shift Types">
      <p className="muted small">Each shift type repeats on its frequency and needs the listed headcount every occurrence.</p>
      {shiftTypes.length > 0 && (
        <div className="table-scroll">
        <table className="table">
          <thead><tr><th>Name</th><th>Time</th><th>Repeats</th><th>People</th><th title="Consecutive days one person stays on this shift type">Run</th><th title={STANDBY_HELP}>Standby</th><th>Roles</th><th /></tr></thead>
          <tbody>
            {shiftTypes.map((s) => (
              <tr key={s.id} className={editingId === s.id ? 'row-editing' : ''}>
                <td><span className="dot" style={{ background: safeBg(s.color || '#cbd5e1') }} /> {s.name}</td>
                <td>
                  {formatTime(s.startTime)} – {formatTime(s.endTime)}
                  {s.endTime <= s.startTime && s.endTime !== '00:00' && (
                    <span title="Overnight — ends the next day"> 🌙</span>
                  )}
                </td>
                <td>{s.frequency === 'daily' ? 'Every day' : `Weekly (${DOW[s.dayOfWeek ?? 0]})`}</td>
                <td>{s.staffRequired}</td>
                <td>{runLabel(s)}</td>
                <td title={s.standby ? STANDBY_HELP : undefined}>{s.standby ? '✓' : ''}</td>
                <td>{s.allowedRoles && s.allowedRoles.length ? s.allowedRoles.map(roleName).join(', ') : 'Anyone'}</td>
                <td className="row-actions">
                  <button className="btn ghost sm" onClick={() => startEdit(s)}>Edit</button>
                  {isShiftTypeScheduled(db, s) ? (
                    <>
                      <button
                        className="btn danger ghost sm"
                        title="Retire shift type"
                        onClick={() => {
                          if (confirm(`Retire the "${s.name}" shift type? It will be left out of every schedule built from now on; saved schedules keep it. This can't be undone here.`)) {
                            act(() => api.retireShiftType(s.id));
                          }
                        }}
                      >Retire</button>
                      <div className="muted small retire-why">{RETIRE_WHY}</div>
                    </>
                  ) : (
                    <button
                      className="btn danger ghost sm"
                      title="Delete shift type"
                      onClick={() => {
                        if (confirm(`Delete the "${s.name}" shift type?`)) act(() => api.deleteShiftType(s.id));
                      }}
                    >✕</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      )}
      {editingId && (
        <p className="muted small editing-note">✏️ Editing an existing shift type. Changes apply to its name, times, and rules everywhere it appears.</p>
      )}
      <form onSubmit={submit} className="form-grid">
        <label>Name<input required value={form.name} onChange={set('name')} placeholder="Day shift" /></label>
        <label>Start<input type="time" required value={form.startTime} onChange={set('startTime')} /></label>
        <label>End<input type="time" required value={form.endTime} onChange={set('endTime')} /></label>
        <label>Frequency
          <select value={form.frequency} onChange={set('frequency')}>
            <option value="daily">Every 24 hours (daily)</option>
            <option value="weekly">Every week</option>
          </select>
        </label>
        {form.frequency === 'weekly' && (
          <label>Day of week
            <select value={form.dayOfWeek} onChange={set('dayOfWeek')}>
              {DOW.map((d, i) => <option key={i} value={i}>{d}</option>)}
            </select>
          </label>
        )}
        <label>People needed<input type="number" min="1" value={form.staffRequired} onChange={set('staffRequired')} /></label>
        <label title="Aim to keep one person on this shift this many days in a row. Blank = no grouping.">
          Min run (days)<input type="number" min="1" value={form.minRun} onChange={set('minRun')} placeholder="—" />
        </label>
        <label title="Force a switch after this many consecutive days. Blank = no cap.">
          Max run (days)<input type="number" min="1" value={form.maxRun} onChange={set('maxRun')} placeholder="—" />
        </label>
        <label className="row" style={{ alignItems: 'center', gap: 6 }} title={standbyLocked ?? STANDBY_HELP}>
          <input
            type="checkbox"
            checked={form.standby}
            disabled={!!standbyLocked}
            onChange={(e) => setForm({ ...form, standby: e.target.checked })}
          /> Standby
        </label>
        {standbyLocked && <p className="muted small">{standbyLocked}</p>}
        <div className="role-pick">
          <span className="muted small" id="shift-color-label">Colour</span>
          <SwatchPicker
            labelledBy="shift-color-label"
            value={form.color}
            onChange={(color) => setForm((prev: typeof BLANK_SHIFT) => ({ ...prev, color }))}
          />
          {!form.color && <span className="muted small">None picked = a colour no other shift type uses, or the least-used one.</span>}
        </div>
        <div className="role-pick">
          <span className="muted small">Roles that can fill this shift</span>
          <RoleMultiSelect
            roles={db.roles}
            selected={form.allowedRoles || []}
            onChange={(next) => setForm((prev: any) => ({ ...prev, allowedRoles: next }))}
            placeholder="Anyone (add roles to restrict)…"
          />
          <span className="muted small">None selected = anyone can fill it.</span>
        </div>
        <button className="btn primary" type="submit">{editingId ? 'Save changes' : 'Add shift type'}</button>
        {editingId && <button className="btn ghost" type="button" onClick={cancelEdit}>Cancel</button>}
      </form>
      <p className="muted small">
        Overnight shifts are fine — an end time at or before the start time rolls to the next day.
        Set a run range (e.g. 5–7) to keep the same person on a shift several days running; the work
        still rotates across the team between runs. Leave blank for no grouping.
      </p>
    </AdminSection>
  );
}

const BLANK_OUTSIDE = { name: '', startTime: '19:00', endTime: '07:00', allowedRoles: [] as string[] };

// Outside shift types (ADR 0010): their own list, never shift types, so no
// schedule includes one. People pick from it when they record an outside shift.
function OutsideShiftTypes({ db, act }: Props) {
  const [form, setForm] = useState(BLANK_OUTSIDE);
  const [editingId, setEditingId] = useState<string | null>(null);
  const today = todayYmd();
  const set = (k: 'name' | 'startTime' | 'endTime') => (e: any) => setForm({ ...form, [k]: e.target.value });
  const roleName = (id: string) => db.roles.find((r) => r.id === id)?.name || id;
  const types = db.outsideShiftTypes ?? [];

  const startEdit = (o: OutsideShiftType) => {
    setEditingId(o.id);
    setForm({ name: o.name, startTime: o.startTime, endTime: o.endTime, allowedRoles: o.allowedRoles });
  };
  const cancelEdit = () => { setEditingId(null); setForm(BLANK_OUTSIDE); };
  // The type being edited was deleted (here or by another admin): its stale form closes.
  const editingListed = !editingId || types.some((o) => o.id === editingId);
  useEffect(() => { if (!editingListed) cancelEdit(); }, [editingListed]);
  // Times can't change while an outside shift from today on uses the type.
  const editing = editingId ? types.find((o) => o.id === editingId) : undefined;
  const timesLocked = editing ? outsideShiftTypeTimesLock(db, editing, today) : null;

  const submit = async (e: any) => {
    e.preventDefault();
    const ok = await act(() =>
      editingId
        ? api.updateOutsideShiftType(editingId, { ...form, expectedVersion: versionOf('outsideShiftTypes', editingId) })
        : api.addOutsideShiftType(form)
    );
    if (ok) cancelEdit();
  };

  return (
    <AdminSection id="outside-shift-types" title="🏥 Outside shift types">
      <p className="muted small">
        Shifts people work somewhere other than these schedules, such as another unit or the ER. People pick one
        to record an outside shift, and nothing here is scheduled over it. These are never part of a schedule.
      </p>
      {types.length > 0 && (
        <div className="table-scroll">
        <table className="table">
          <thead><tr><th>Name</th><th>Time</th><th>Roles</th><th /></tr></thead>
          <tbody>
            {types.map((o) => (
              <tr key={o.id} className={editingId === o.id ? 'row-editing' : ''}>
                <td>{o.name}</td>
                <td>
                  {formatTime(o.startTime)} – {formatTime(o.endTime)}
                  {o.endTime <= o.startTime && o.endTime !== '00:00' && (
                    <span title="Overnight — ends the next day"> 🌙</span>
                  )}
                </td>
                <td>{o.allowedRoles.length ? o.allowedRoles.map(roleName).join(', ') : 'Anyone'}</td>
                <td className="row-actions">
                  <button className="btn ghost sm" onClick={() => startEdit(o)}>Edit</button>
                  <button
                    className="btn danger ghost sm"
                    title={outsideShiftTypeDeleteLock(db, o, today) ?? 'Delete outside shift type'}
                    disabled={!!outsideShiftTypeDeleteLock(db, o, today)}
                    onClick={() => {
                      if (confirm(`Delete the "${o.name}" outside shift type?`)) act(() => api.deleteOutsideShiftType(o.id));
                    }}
                  >✕</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      )}
      {editingId && (
        <p className="muted small editing-note">✏️ Editing an existing outside shift type.</p>
      )}
      {timesLocked && <p className="muted small">{timesLocked}</p>}
      <form onSubmit={submit} className="form-grid" aria-label="Outside shift type">
        <label>Name<input required value={form.name} onChange={set('name')} placeholder="ER night" /></label>
        <label>Start<input type="time" required disabled={!!timesLocked} value={form.startTime} onChange={set('startTime')} /></label>
        <label>End<input type="time" required disabled={!!timesLocked} value={form.endTime} onChange={set('endTime')} /></label>
        <div className="role-pick">
          <span className="muted small">Roles that can have this outside shift</span>
          <RoleMultiSelect
            roles={db.roles}
            selected={form.allowedRoles}
            onChange={(next) => setForm((prev) => ({ ...prev, allowedRoles: next }))}
            placeholder="Anyone (add roles to restrict)…"
          />
          <span className="muted small">None selected = anyone can have it.</span>
        </div>
        <button className="btn primary" type="submit">{editingId ? 'Save changes' : 'Add outside shift type'}</button>
        {editingId && <button className="btn ghost" type="button" onClick={cancelEdit}>Cancel</button>}
      </form>
      <p className="muted small">An end time at or before the start time rolls to the next day.</p>
    </AdminSection>
  );
}

// The shared palette as swatches to pick one from (#135); no free colour
// picker, so a shift type's colour is always a palette colour.
function SwatchPicker({ value, onChange, labelledBy }: { value?: string; onChange: (color: string) => void; labelledBy: string }) {
  return (
    <div className="swatches" role="radiogroup" aria-labelledby={labelledBy}>
      {PALETTE.map((c) => (
        <button
          key={c}
          type="button"
          role="radio"
          aria-checked={value === c}
          aria-label={c}
          title={c}
          className={`swatch${value === c ? ' selected' : ''}`}
          style={{ background: c }}
          onClick={() => onChange(c)}
        />
      ))}
    </div>
  );
}

function runLabel(s: ShiftType) {
  const min = Number(s.minRun) || 1;
  const max = Number(s.maxRun);
  const hasMax = Number.isFinite(max) && max >= 1;
  if (min <= 1 && !hasMax) return '—';
  if (hasMax) return min === max ? `${min}` : `${min}–${max}`;
  return `${min}+`;
}

function standingClass(s: number | null | undefined) {
  if (s === undefined || s === null) return '';
  if (s < 0.8) return 'standing-low';
  if (s > 1.1) return 'standing-high';
  return '';
}

function Roster({ db, act }: Props) {
  const [form, setForm] = useState<any>({ firstName: '', lastName: '', email: '', employeeId: '', vacationDays: 10, startDate: '' });
  const set = (k: string) => (e: any) => setForm({ ...form, [k]: e.target.value });
  // When email delivery isn't configured (dev default), the server returns
  // the invite link so the admin can hand it over manually.
  const [inviteLink, setInviteLink] = useState<string | null>(null);
  const inviteInputRef = useRef<HTMLInputElement>(null);

  const copyInvite = () => {
    if (!inviteLink) return;
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(inviteLink).catch(() => inviteInputRef.current?.select());
    } else {
      inviteInputRef.current?.select();
    }
  };

  const submit = async (e: any) => {
    e.preventDefault();
    setInviteLink(null);
    const ok = await act(async () => {
      const r = await api.addUser(form);
      if (r.inviteLink) setInviteLink(r.inviteLink);
      return r;
    });
    if (ok) setForm({ ...form, firstName: '', lastName: '', email: '', employeeId: '' });
  };

  const resend = (u: User) => {
    setInviteLink(null);
    act(async () => {
      const r = await api.resendInvite(u.id);
      if (r.inviteLink) setInviteLink(r.inviteLink);
      return r;
    });
  };

  const addDisabled = !form.firstName.trim() || !form.lastName.trim() || !form.email.trim();

  const yearNow = new Date().getFullYear();
  // Settled charges only — must-off REQUESTS are free until a schedule
  // outcome charges them, so this derives from schedules' dated vacation
  // charges (same source as the Preferences stats and the server), and
  // automatically recalculates when schedules change or are deleted.
  const usedFor = (u: User) => yearBalance(db, u, yearNow).used;

  return (
    <AdminSection id="roster" title="👥 Roster">
      <div className="table-scroll">
      <table className="table">
        <thead><tr><th>Employee</th><th>Roles</th><th>Vacation days / yr</th><th title="Vacation days actually charged by schedule outcomes this year. Must-off requests are free until a schedule settles them, and charges vanish if their schedule is deleted.">Used ({yearNow})</th><th title="Usual required shifts per schedule block: where a new schedule starts. Schedules already built keep their own.">Required / block</th><th title="Usual cap on this person's shifts per schedule block: where a new schedule starts. Blank = unlimited (no cap). Schedules already built keep their own.">Max / block</th><th title="Preference standing: 1.00 is neutral. Drops when someone consistently asks for more preferred days off than the roster norm; recovers after a few normal blocks. Read-only.">Pref standing</th><th>Start date</th><th /></tr></thead>
        <tbody>
          {db.users.map((u) => (
            <tr key={u.id}>
              <td>
                <span className="dot" style={{ background: safeBg(u.color) }} /> {u.name}
                {u.registered === false && (
                  <span className="badge-pending" title="Has not set a password yet">Pending</span>
                )}
                {u.email && <div className="muted small">{u.email}</div>}
                {u.registered === false && (
                  <button className="btn ghost sm" type="button" onClick={() => resend(u)}>
                    Resend invite
                  </button>
                )}
              </td>
              <td>
                <RoleMultiSelect
                  roles={db.roles}
                  selected={u.roles || []}
                  lockedIds={['role-employee']}
                  onChange={(next) => { act(() => api.updateUser(u.id, { roles: next, expectedVersion: versionOf('users', u.id) })); }}
                />
              </td>
              <td>
                <input
                  className="inline-num"
                  type="number" min="0" defaultValue={u.vacationDays}
                  onBlur={(e) => {
                    const v = Number(e.target.value);
                    if (v !== u.vacationDays) act(() => api.updateUser(u.id, { vacationDays: v, expectedVersion: versionOf('users', u.id) }));
                  }}
                />
              </td>
              <td>{usedFor(u)}</td>
              <td>
                <input
                  className="inline-num"
                  type="number" min="0" placeholder="—"
                  defaultValue={u.requiredShifts ?? ''}
                  onBlur={(e) => {
                    const v = e.target.value === '' ? null : Number(e.target.value);
                    if (v !== (u.requiredShifts ?? null))
                      act(() => api.updateUser(u.id, { requiredShifts: v, expectedVersion: versionOf('users', u.id) }));
                  }}
                />
              </td>
              <td>
                <input
                  className="inline-num"
                  type="number" min="1" placeholder="—"
                  defaultValue={u.maxShiftsOverride ?? ''}
                  onBlur={(e) => {
                    const v = e.target.value === '' ? null : Number(e.target.value);
                    if (v !== (u.maxShiftsOverride ?? null))
                      act(() => api.updateUser(u.id, { maxShiftsOverride: v, expectedVersion: versionOf('users', u.id) }));
                  }}
                />
              </td>
              <td className={standingClass(db.preferenceStandings?.[u.id])}>
                {(db.preferenceStandings?.[u.id] ?? 1).toFixed(2)}
              </td>
              <td>
                <input
                  className="inline-num"
                  type="date"
                  defaultValue={u.startDate ?? ''}
                  onBlur={(e) => {
                    const v = e.target.value || null;
                    if (v !== (u.startDate ?? null)) act(() => api.updateUser(u.id, { startDate: v, expectedVersion: versionOf('users', u.id) }));
                  }}
                />
              </td>
              <td>
                <button
                  className="btn danger ghost sm"
                  onClick={() => {
                    if (confirm(`Remove ${u.name} from the roster? Their time-off requests will be deleted.`))
                      act(() => api.deleteUser(u.id));
                  }}
                >✕</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      <form onSubmit={submit} className="form-grid">
        <label>First name<input required value={form.firstName} onChange={set('firstName')} placeholder="Jane" /></label>
        <label>Last name<input required value={form.lastName} onChange={set('lastName')} placeholder="Smith" /></label>
        <label>Email<input type="email" required value={form.email} onChange={set('email')} placeholder="jane@example.com" /></label>
        <label>Employee ID (optional)<input value={form.employeeId} onChange={set('employeeId')} placeholder="—" /></label>
        <label>Vacation days / year<input type="number" min="0" value={form.vacationDays} onChange={set('vacationDays')} /></label>
        <label>Start date<input type="date" value={form.startDate} onChange={set('startDate')} /></label>
        <button className="btn primary" type="submit" disabled={addDisabled}>Add to roster</button>
      </form>
      {inviteLink && (
        <div className="muted small" style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span>Invite link (email not configured — share it manually):</span>
          <input
            ref={inviteInputRef}
            readOnly
            value={inviteLink}
            style={{ flex: 1, minWidth: 220 }}
            onFocus={(e) => e.target.select()}
          />
          <button className="btn ghost sm" type="button" onClick={copyInvite}>Copy</button>
          <button className="btn ghost sm" type="button" title="Dismiss" onClick={() => setInviteLink(null)}>✕</button>
        </div>
      )}
    </AdminSection>
  );
}

function Settings({ db, act }: Props) {
  const existingCadence = db.settings.cadence;
  const [cadenceForm, setCadenceForm] = useState<any>(() => ({
    lengthValue: existingCadence?.lengthValue ?? 2,
    lengthUnit: existingCadence?.lengthUnit ?? 'weeks',
    anchorDate: existingCadence?.anchorDate ?? todayYmd(),
  }));
  const setC = (k: string) => (e: any) => setCadenceForm((prev: any) => ({ ...prev, [k]: e.target.value }));

  const payload = {
    anchorDate: cadenceForm.anchorDate,
    lengthUnit: cadenceForm.lengthUnit,
    lengthValue: Number(cadenceForm.lengthValue),
  };
  // Shown as the form changes; the change rule is the one the server applies.
  const cadenceProblem = !isValidCadence(payload)
    ? 'Please enter a valid anchor date, a whole number ≥ 1, and a unit.'
    : cadenceChangeProblem(existingCadence, payload, todayYmd());
  // Nothing to save when the form still shows the current cadence.
  const cadenceSaveDisabled = !!cadenceProblem || sameCadence(existingCadence, payload);

  const saveCadence = () => act(() => api.updateSettings({ cadence: payload, expectedVersion: settingsVersion() }));

  return (
    <AdminSection id="settings" title="⚙️ Settings">
      <label className="row">
        Max people on vacation per day
        <input
          className="inline-num"
          type="number" min="1" defaultValue={db.settings.maxVacationPerDay}
          onBlur={(e) => {
            const v = Number(e.target.value);
            if (v !== db.settings.maxVacationPerDay)
              act(() => api.updateSettings({ maxVacationPerDay: v, expectedVersion: settingsVersion() }));
          }}
        />
      </label>
      <p className="muted small">
        Once this many people have claimed vacation on a date, further vacation requests for that date are rejected.
      </p>
      <label className="row">
        Holidays required per year
        <input
          className="inline-num"
          type="number" min="0" defaultValue={db.settings.holidaysRequiredPerYear ?? 0}
          onBlur={(e) => {
            const v = Math.max(0, Number(e.target.value) || 0);
            if (v !== (db.settings.holidaysRequiredPerYear ?? 0))
              act(() => api.updateSettings({ holidaysRequiredPerYear: v, expectedVersion: settingsVersion() }));
          }}
        />
      </label>
      <h3 style={{ marginTop: '1rem', marginBottom: '0.5rem' }}>Schedule cadence</h3>
      {existingCadence && (
        <p className="muted small">
          Currently: every {existingCadence.lengthValue} {existingCadence.lengthUnit}, anchored {existingCadence.anchorDate}
        </p>
      )}
      <div className="form-grid">
        <label>
          Length
          <input
            type="number" min="1" step="1"
            value={cadenceForm.lengthValue}
            onChange={setC('lengthValue')}
          />
        </label>
        <label>
          Unit
          <select value={cadenceForm.lengthUnit} onChange={setC('lengthUnit')}>
            {UNITS.map((u) => <option key={u} value={u}>{u}</option>)}
          </select>
        </label>
        <label>
          Anchor start date
          <input
            type="date"
            value={cadenceForm.anchorDate}
            onChange={setC('anchorDate')}
          />
        </label>
      </div>
      {cadenceProblem && <p className="muted small" style={{ color: 'var(--color-danger, red)' }}>{cadenceProblem}</p>}
      <button
        className="btn primary"
        style={{ marginTop: '0.5rem' }}
        disabled={cadenceSaveDisabled}
        onClick={saveCadence}
      >
        Save cadence
      </button>
      <p className="muted small" style={{ marginTop: '0.5rem' }}>
        Changing the cadence does not affect schedules already generated.
        {existingCadence ? ' Updating the anchor date requires a strictly-future date.' : ''}
      </p>
    </AdminSection>
  );
}

// Every person who has a preference note, with the note and its status.
// Flagged notes come first (those awaiting a decision before those decided),
// each with Clear flag and Uphold (#120). The note itself is the writer's to change.
function PreferenceNotes({ db, act }: Props) {
  const RANK: Record<PreferenceNoteFlagState, number> = { 'awaiting-review': 0, cleared: 1, upheld: 1, 'not-flagged': 2 };
  const rank = (u: User) => RANK[preferenceNoteFlagState(u.preferenceNote!)];
  const withNotes = db.users.filter((u) => u.preferenceNote).sort((a, b) => rank(a) - rank(b));
  const review = (u: User, decision: PreferenceNoteReview) =>
    act(() => api.reviewPreferenceNote(u.id, decision, u.preferenceNote!.text));
  return (
    <AdminSection id="preference-notes" title="📝 Preference notes">
      <p className="muted small">
        People's scheduling wishes in their own words. Each is a request, never a guarantee. Only the writer and admins see a note.
        A flagged note isn't used until you clear its flag; uphold it to keep it unused. The writer is told either way.
      </p>
      {withNotes.length > 0 ? (
        <div className="table-scroll">
        <table className="table">
          <thead><tr><th>Person</th><th>Note</th><th>Status</th><th>Review</th></tr></thead>
          <tbody>
            {withNotes.map((u) => {
              const note = u.preferenceNote!;
              const flagText = preferenceNoteFlagText(note);
              const flagState = preferenceNoteFlagState(note);
              return (
                <tr key={u.id}>
                  <td>{u.name}</td>
                  <td className="preference-note-text">{note.text}</td>
                  <td>
                    {PREFERENCE_NOTE_STATUS_LABEL[note.status]}
                    {flagText && <div className="muted small">{flagText}</div>}
                    {(flagState === 'cleared' || flagState === 'upheld') && (
                      <div className="small"><strong>{PREFERENCE_NOTE_REVIEW_LABEL[flagState]}</strong></div>
                    )}
                  </td>
                  <td className="row-actions">
                    {flagState !== 'not-flagged' && (
                      <>
                        <button type="button" className="btn sm" disabled={flagState === 'cleared'} onClick={() => review(u, 'cleared')}>
                          Clear flag
                        </button>
                        <button type="button" className="btn ghost sm" disabled={flagState === 'upheld'} onClick={() => review(u, 'upheld')}>
                          Uphold
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        </div>
      ) : (
        <p className="muted small">No one has written a preference note yet.</p>
      )}
    </AdminSection>
  );
}

function AwayTimeManager({ db, act }: Props) {
  const [userId, setUserId] = useState(db.users[0]?.id || '');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [label, setLabel] = useState('');
  const [memo, setMemo] = useState('');
  const ranges = (db.awayTime || []).filter((a) => a.userId === userId);

  const add = async () => {
    if (!start || !end) return;
    const ok = await act(() => api.addAwayTime({ userId, start, end, label, memo }));
    if (ok) { setStart(''); setEnd(''); setLabel(''); setMemo(''); }
  };

  return (
    <AdminSection id="away-time" title="🏝️ Away time">
      <p className="muted small">
        Date ranges when an employee can't be scheduled at all. This does not use any vacation.
      </p>
      <label>Employee
        <select value={userId} onChange={(e) => setUserId(e.target.value)}>
          {db.users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
        </select>
      </label>
      {ranges.length > 0 ? (
        <div className="table-scroll">
        <table className="table">
          <thead><tr><th>From</th><th>To</th><th title="Shown to the employee on their calendar">Label</th><th title="Admin-only note — the employee never sees it">Memo</th><th /></tr></thead>
          <tbody>
            {ranges.map((a) => (
              <tr key={a.id}>
                <td>
                  <input className="inline-num" type="date" defaultValue={a.start}
                    onBlur={(e) => { const v = e.target.value; if (v && v !== a.start) act(() => api.updateAwayTime(a.id, { start: v, expectedVersion: versionOf('awayTime', a.id) })); }} />
                </td>
                <td>
                  <input className="inline-num" type="date" defaultValue={a.end}
                    onBlur={(e) => { const v = e.target.value; if (v && v !== a.end) act(() => api.updateAwayTime(a.id, { end: v, expectedVersion: versionOf('awayTime', a.id) })); }} />
                </td>
                <td>
                  <input className="inline-text" type="text" placeholder="—" defaultValue={a.label ?? ''}
                    onBlur={(e) => { const v = e.target.value.trim(); if (v !== (a.label ?? '')) act(() => api.updateAwayTime(a.id, { label: v, expectedVersion: versionOf('awayTime', a.id) })); }} />
                </td>
                <td>
                  <input className="inline-text" type="text" placeholder="—" defaultValue={a.memo ?? ''}
                    onBlur={(e) => { const v = e.target.value.trim(); if (v !== (a.memo ?? '')) act(() => api.updateAwayTime(a.id, { memo: v, expectedVersion: versionOf('awayTime', a.id) })); }} />
                </td>
                <td className="row-actions">
                  <button className="btn danger ghost sm" title="Remove away time" onClick={() => act(() => api.deleteAwayTime(a.id))}>✕</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      ) : (
        <p className="muted small">No away time set for this employee.</p>
      )}
      <div className="form-grid">
        <label>From<input type="date" value={start} onChange={(e) => setStart(e.target.value)} /></label>
        <label>To<input type="date" value={end} onChange={(e) => setEnd(e.target.value)} /></label>
        <label>Label
          <input type="text" placeholder="shown to the employee" value={label} onChange={(e) => setLabel(e.target.value)} />
        </label>
        <label>Memo
          <input type="text" placeholder="admin-only note" value={memo} onChange={(e) => setMemo(e.target.value)} />
        </label>
        <button className="btn primary" onClick={add} disabled={!start || !end || end < start}>Add away time</button>
      </div>
    </AdminSection>
  );
}

// Ordinals an "Nth weekday" holiday can pick (no explicit 5th; -1 = last).
const ORDINALS: { value: number; label: string }[] = [
  { value: 1, label: '1st' }, { value: 2, label: '2nd' }, { value: 3, label: '3rd' },
  { value: 4, label: '4th' }, { value: -1, label: 'Last' },
];

// Human-readable recurrence summary, e.g. "Every Dec 25", "4th Thu of Nov",
// "Last Mon of May", "One-off · Sat, Jul 4, 2026".
function describeRecurrence(r: HolidayRecurrence): string {
  if (r.type === 'one-off') return `One-off · ${prettyDate(r.date)}`;
  if (r.type === 'yearly') return `Every ${MONTHS[r.month - 1].slice(0, 3)} ${r.day}`;
  const ord = ORDINALS.find((o) => o.value === r.ordinal)?.label ?? String(r.ordinal);
  return `${ord} ${DOW[r.weekday]} of ${MONTHS[r.month - 1].slice(0, 3)}`;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

// The recurrence editor: a type select plus the inputs that type needs. Emits a
// complete HolidayRecurrence via onChange; reused by the add form and each row.
function RecurrenceFields({ value, onChange }: { value: HolidayRecurrence; onChange: (r: HolidayRecurrence) => void }) {
  const refYear = new Date().getFullYear();
  const setType = (type: string) => {
    const now = new Date();
    if (type === 'yearly') onChange({ type: 'yearly', month: now.getMonth() + 1, day: now.getDate() });
    else if (type === 'nth-weekday') onChange({ type: 'nth-weekday', month: now.getMonth() + 1, weekday: 1, ordinal: 1 });
    else onChange({ type: 'one-off', date: todayYmd() });
  };
  return (
    <div className="form-grid">
      <label>Repeats
        <select value={value.type} onChange={(e) => setType(e.target.value)}>
          <option value="yearly">Every year · same date</option>
          <option value="nth-weekday">Every year · weekday rule</option>
          <option value="one-off">One-off (this year)</option>
        </select>
      </label>
      {value.type === 'yearly' && (
        <label>Date
          <input type="date" value={`${refYear}-${pad2(value.month)}-${pad2(value.day)}`}
            onChange={(e) => {
              const [, m, d] = e.target.value.split('-').map(Number);
              if (m && d) onChange({ type: 'yearly', month: m, day: d });
            }} />
        </label>
      )}
      {value.type === 'nth-weekday' && (
        <>
          <label>Which
            <select value={value.ordinal} onChange={(e) => onChange({ ...value, ordinal: Number(e.target.value) })}>
              {ORDINALS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </label>
          <label>Weekday
            <select value={value.weekday} onChange={(e) => onChange({ ...value, weekday: Number(e.target.value) })}>
              {DOW.map((d, i) => <option key={i} value={i}>{d}</option>)}
            </select>
          </label>
          <label>Month
            <select value={value.month} onChange={(e) => onChange({ ...value, month: Number(e.target.value) })}>
              {MONTHS.map((m, i) => <option key={i} value={i + 1}>{m}</option>)}
            </select>
          </label>
        </>
      )}
      {value.type === 'one-off' && (
        <label>Date
          <input type="date" value={value.date}
            onChange={(e) => { if (e.target.value) onChange({ type: 'one-off', date: e.target.value }); }} />
        </label>
      )}
    </div>
  );
}

function HolidaysManager({ db, act }: Props) {
  const [name, setName] = useState('');
  const [workable, setWorkable] = useState(false);
  const [recurrence, setRecurrence] = useState<HolidayRecurrence>(() => {
    const now = new Date();
    return { type: 'yearly', month: now.getMonth() + 1, day: now.getDate() };
  });
  const holidays = db.holidays || [];

  const add = async () => {
    if (!name) return;
    const ok = await act(() => api.addHoliday({ name, workable, recurrence }));
    if (ok) { setName(''); setWorkable(false); }
  };

  return (
    <AdminSection id="holidays" title="🎉 Holidays">
      <p className="muted small">
        Days the organization treats as holidays. A non-workable holiday means the business
        is closed and no shifts are scheduled; a workable holiday is staffed and counts toward
        each employee's required holidays per year. Holidays repeat every year by default.
      </p>
      {holidays.length > 0 ? (
        <div className="table-scroll">
        <table className="table">
          <thead><tr><th>Name</th><th>Repeats</th><th>Workable</th><th /></tr></thead>
          <tbody>
            {holidays.map((h) => (
              <tr key={h.id}>
                <td>
                  <input className="inline-text" type="text" defaultValue={h.name}
                    onBlur={(e) => { const v = e.target.value.trim(); if (v && v !== h.name) act(() => api.updateHoliday(h.id, { name: v, expectedVersion: versionOf('holidays', h.id) })); }} />
                </td>
                <td>
                  <div className="muted small" style={{ marginBottom: 4 }}>{describeRecurrence(h.recurrence)}</div>
                  <RecurrenceFields value={h.recurrence} onChange={(r) => act(() => api.updateHoliday(h.id, { recurrence: r, expectedVersion: versionOf('holidays', h.id) }))} />
                </td>
                <td>
                  <input type="checkbox" checked={h.workable}
                    onChange={(e) => { const workable = e.target.checked; act(() => api.updateHoliday(h.id, { workable, expectedVersion: versionOf('holidays', h.id) })); }} />
                </td>
                <td className="row-actions">
                  <button className="btn danger ghost sm" title="Remove holiday" onClick={() => act(() => api.deleteHoliday(h.id))}>✕</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      ) : (
        <p className="muted small">No holidays set.</p>
      )}
      <div className="form-grid holiday-add">
        <label>Name<input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Christmas" /></label>
        <RecurrenceFields value={recurrence} onChange={setRecurrence} />
        <label className="row" style={{ alignItems: 'center', gap: 6 }}>
          <input type="checkbox" checked={workable} onChange={(e) => setWorkable(e.target.checked)} /> Workable
        </label>
        <button className="btn primary" onClick={add} disabled={!name}>Add holiday</button>
      </div>
    </AdminSection>
  );
}

function RolesManager({ db, act }: Props) {
  const [name, setName] = useState('');
  const add = async () => {
    const n = name.trim();
    if (!n) return;
    const ok = await act(() => api.addRole({ name: n }));
    if (ok) setName('');
  };
  return (
    <AdminSection id="roles" title="🏷️ Roles">
      <p className="muted small">
        Capability tags. Assign them to employees in the roster and to shifts in Shift Types.
        Admin and Employee are built-in and can't be renamed or deleted.
      </p>
      <div className="table-scroll">
      <table className="table">
        <thead><tr><th>Role</th><th /></tr></thead>
        <tbody>
          {db.roles.map((r) => (
            <tr key={r.id}>
              <td>
                {r.system ? (
                  <span>{r.name} <span className="muted small">(system)</span></span>
                ) : (
                  <input
                    className="inline-text"
                    defaultValue={r.name}
                    onBlur={(e) => {
                      const v = e.target.value.trim();
                      if (v && v !== r.name) act(() => api.updateRole(r.id, { name: v, expectedVersion: versionOf('roles', r.id) }));
                    }}
                  />
                )}
              </td>
              <td className="row-actions">
                {!r.system && (
                  <button
                    className="btn danger ghost sm"
                    title="Delete role"
                    onClick={() => {
                      if (confirm(`Delete the "${r.name}" role? It will be removed from all employees and shifts.`))
                        act(() => api.deleteRole(r.id));
                    }}
                  >✕</button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      <form className="form-grid" onSubmit={(e) => { e.preventDefault(); add(); }}>
        <label>New role<input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Manager" /></label>
        <button className="btn primary" type="submit">Add role</button>
      </form>
    </AdminSection>
  );
}

function GenerateSchedule({ db, act }: Props) {
  const cadence = db.settings.cadence;
  const [building, setBuilding] = useState(false);
  // The schedule being rebuilt, as it was when Rebuild was pressed.
  const [rebuilding, setRebuilding] = useState<Schedule | null>(null);
  // Agent passes running or waiting for a choice, one per block, and the one
  // whose preview is open.
  const { runs, refresh: refreshRuns } = useAgentRuns(db.shiftTypes);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const reviewed = runs.find((r) => r.id === reviewing);
  const runFor = (startDate: string) => runs.find((r) => r.startDate === startDate);
  // Blocks whose runs were all discarded or failed, with no schedule saved:
  // their logs can't be reached from the Schedule tab, so they're listed here.
  const [unsavedBlocks, setUnsavedBlocks] = useState<LogsOf[]>([]);
  const [viewingLogs, setViewingLogs] = useState<LogsOf | null>(null);
  const runIds = runs.map((r) => r.id).join();
  const scheduleStarts = db.schedules.map((s) => s.startDate).join();
  useEffect(() => {
    api.agentRunLogs().then((logs) => {
      const blocks = new Map<string, LogsOf>();
      for (const l of logs)
        if (l.scheduleId === null && !db.schedules.some((s) => s.startDate === l.startDate))
          blocks.set(l.startDate, { startDate: l.startDate, endDate: l.endDate });
      setUnsavedBlocks([...blocks.values()].sort((a, b) => a.startDate.localeCompare(b.startDate)));
    }, () => setUnsavedBlocks([]));
  }, [runIds, scheduleStarts]);
  const today = todayYmd();
  const upcoming = db.schedules
    .filter((s) => !blockHasStarted(s, today))
    .sort((a, b) => a.startDate.localeCompare(b.startDate));
  // Rebuild works only on a block of the selectable window, as Build does.
  const selectable = cadence ? selectableBlocks(cadence, today) : [];
  const inWindow = (s: Schedule) => selectable.some((b) => b.startDate === s.startDate && b.endDate === s.endDate);

  return (
    <AdminSection id="generate" title="✨ Generate Schedule">
      <p className="muted small">
        Fills every shift of the included shift types in the block. Vacation days are never scheduled over;
        preferred-off days are avoided when coverage allows; each employee is pushed toward their required
        shifts for the schedule (starting from their usual values in the roster; a change made while
        building applies to that schedule only).
      </p>
      {!cadence ? (
        <p className="muted small">Set a schedule cadence in Settings first.</p>
      ) : (
        <button className="btn primary" type="button" onClick={() => setBuilding(true)}>Build schedule</button>
      )}
      {db.schedules.length > 0 && (
        <p className="muted small">{db.schedules.length} schedule{db.schedules.length > 1 ? 's' : ''} created so far — view them on the Schedule tab.</p>
      )}
      {runs.length > 0 && (
        <>
          <h3>Agent passes</h3>
          <ul className="rebuild-list" data-testid="agent-runs">
            {runs.map((r) => (
              <li key={r.id} data-agent-run={r.startDate}>
                <span>
                  {prettyDate(r.startDate)} → {prettyDate(r.endDate)}
                  <span className="muted small" data-testid="agent-run-state"> · {runStateLabel(r)}</span>
                  {retiredRunNote(r) && <span className="muted small"> · <span data-testid="agent-run-retired">{retiredRunNote(r)}</span></span>}
                </span>
                <button className="btn sm" type="button" onClick={() => setReviewing(r.id)}>
                  {r.status === 'running' ? 'Progress' : 'Review'}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {unsavedBlocks.length > 0 && (
        <>
          <h3>Agent pass logs with no schedule saved</h3>
          <ul className="rebuild-list" data-testid="unsaved-agent-run-logs">
            {unsavedBlocks.map((b) => (
              <li key={b.startDate} data-logs-block={b.startDate}>
                <span>{prettyDate(b.startDate)} → {prettyDate(b.endDate)}</span>
                <button className="btn sm" type="button" onClick={() => setViewingLogs(b)}>Logs</button>
              </li>
            ))}
          </ul>
        </>
      )}
      {upcoming.length > 0 && (
        <>
          <h3>Upcoming schedules</h3>
          <ul className="rebuild-list">
            {upcoming.map((s) => (
              <li key={s.id} data-schedule={s.id}>
                <span>
                  {prettyDate(s.startDate)} → {prettyDate(s.endDate)}
                  <span className="muted small">
                    {' · '}{s.unfilled.length === 0 ? 'fully staffed' : `${s.unfilled.length} open shift${s.unfilled.length === 1 ? '' : 's'}`}
                  </span>
                </span>
                <button
                  className="btn sm" type="button" onClick={() => setRebuilding(s)} disabled={!inWindow(s) || !!runFor(s.startDate)}
                  title={runFor(s.startDate) ? 'An agent pass for this block is pending — save or discard it first'
                    : inWindow(s) ? undefined : 'Outside the selectable window (or no longer a block of the cadence)'}
                >
                  Rebuild
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {/* Mounted only while open, so closing the modal discards its draft. */}
      {building && cadence && (
        <BuildScheduleModal
          db={db} act={act} blocks={selectable} onClose={() => setBuilding(false)}
          onAgentRun={(run) => { refreshRuns(); setReviewing(run.id); }}
        />
      )}
      {viewingLogs && <AgentRunLogs db={db} of={viewingLogs} onClose={() => setViewingLogs(null)} />}
      {reviewing && reviewed && (
        <AgentPassPreview db={db} act={act} run={reviewed} refresh={refreshRuns} onClose={() => setReviewing(null)} />
      )}
      {rebuilding && (
        <BuildScheduleModal
          db={db} act={act} rebuild={rebuilding} onClose={() => setRebuilding(null)}
          onAgentRun={(run) => { refreshRuns(); setReviewing(run.id); }}
        />
      )}
    </AdminSection>
  );
}

// The Anthropic API key (ADR 0008). Write-only: the server only ever says
// whether a key is set and its last four characters. Its status isn't part of
// the app's data, so this section loads and saves it itself.

function AnthropicKey() {
  const [status, setStatus] = useState<ApiKeyStatus | null>(null);
  const [replacing, setReplacing] = useState(false);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api.anthropicKeyStatus().then(setStatus).catch((e: Error) => setError(e.message));
  }, []);

  const run = async (call: () => Promise<ApiKeyStatus>) => {
    setBusy(true);
    setError('');
    try {
      setStatus(await call());
      setKey('');
      setReplacing(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const save = () => run(() => api.saveAnthropicKey(key));
  const clear = () => {
    if (window.confirm('Clear the Anthropic API key? The app will stop using Claude until a key is entered again.'))
      run(() => api.clearAnthropicKey());
  };
  const cancel = () => { setReplacing(false); setKey(''); setError(''); };

  const showForm = status && (status.state !== 'set' || replacing);
  return (
    <AdminSection id="anthropic-key" title="🔑 Anthropic API key">
      <p className="muted small">
        Lets the app call Claude. The key is stored encrypted and is never shown again after you save it.
      </p>
      {!status && !error && <p className="muted small">Loading…</p>}
      {status?.state === 'set' && !replacing && (
        <div className="row" data-testid="anthropic-key-status">
          <span>Key set, ends …{status.last4}</span>
          <button className="btn ghost sm" type="button" disabled={busy} onClick={() => setReplacing(true)}>Replace</button>
          <button className="btn danger sm" type="button" disabled={busy} onClick={clear}>Clear</button>
        </div>
      )}
      {status?.state === 'unreadable' && (
        <p className="build-error" role="status" data-testid="anthropic-key-status">
          A key is stored, but the server can't read it (its APP_SECRET is missing or has changed). Enter the key again.
        </p>
      )}
      {showForm && (
        <form className="row" onSubmit={(e) => { e.preventDefault(); save(); }}>
          <label>
            API key{' '}
            <input
              type="password" autoComplete="off" spellCheck={false} placeholder="sk-ant-…"
              value={key} onChange={(e) => setKey(e.target.value)}
            />
          </label>
          <button className="btn" type="submit" disabled={busy}>Save</button>
          {replacing && <button className="btn ghost" type="button" disabled={busy} onClick={cancel}>Cancel</button>}
        </form>
      )}
      {error && <p className="build-error" role="alert">{error}</p>}
      <details>
        <summary>How do I get a key?</summary>
        <ol>
          <li>Go to <strong>console.anthropic.com</strong> and sign in or create an account.</li>
          <li>Open <strong>Settings → Billing</strong> and add credits. The key won't work without them.</li>
          <li>Open <strong>Settings → API Keys</strong>, click <strong>Create Key</strong>, and name it something like "Scheduling".</li>
          <li>Copy the key, which starts with <code>sk-ant-</code>. It's only shown once.</li>
          <li>Paste it here and click <strong>Save</strong>.</li>
        </ol>
      </details>
    </AdminSection>
  );
}
