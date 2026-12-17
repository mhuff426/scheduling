import { useState } from 'react';
import { api } from '../api';
import { DOW, MONTHS, monthGrid, todayYmd, prettyDate } from '../dates';
import { yearBalance } from '../../../shared/settlement.js';
import { versionOf } from '../versions';
import {
  OVERNIGHT_PREFERENCE_MAX, OVERNIGHT_PREFERENCE_MIN, OVERNIGHT_PREFERENCE_RULE, OVERNIGHT_PREFERENCE_STEP,
  overnightPreferenceFrom,
} from '../../../shared/overnightPreference.js';
import {
  PREFERENCE_NOTE_MAX, PREFERENCE_NOTE_REVIEW_TOLD, PREFERENCE_NOTE_STATUS_LABEL,
  preferenceNoteFlagState, preferenceNoteFlagText, preferenceNoteTextFrom,
} from '../../../shared/preferenceNote.js';
import { holidayDatesInRange } from '../../../shared/holidays.js';
import { outsideShiftTypesFor } from '../../../shared/outsideShifts.js';
import type { AppState, User, Holiday } from '../../../shared/types.js';
import type { Act } from '../App';
import AddTypeSelect, { type AddTypeOption } from './AddTypeSelect';

interface Props { db: AppState; currentUser: User; act: Act; }

// A request type, or `outside:<outside shift type id>` to record an outside shift.
type AddType = 'vacation' | 'preferred' | `outside:${string}`;
const REQUEST_TYPES: AddTypeOption<AddType>[] = [
  { value: 'vacation', label: 'Must-off day' },
  { value: 'preferred', label: 'Preferred-off day' },
];

export default function Preferences({ db, currentUser, act }: Props) {
  const now = new Date();
  const [cursor, setCursor] = useState(`${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`);
  // The "Add type" selection: kept between clicks so several dates can be marked in a row.
  const [mode, setMode] = useState<AddType>('vacation');
  // Must-off day, Preferred-off day, then the outside shift types the person's roles allow.
  const addTypes: AddTypeOption<AddType>[] = [
    ...REQUEST_TYPES,
    ...outsideShiftTypesFor(currentUser, db.outsideShiftTypes ?? [])
      .map((o) => ({ value: `outside:${o.id}` as const, label: o.name })),
  ];
  // A selection the person can't use (another person, or a type gone) falls back to the first.
  const selected = addTypes.some((o) => o.value === mode) ? mode : addTypes[0].value;
  // Why the last calendar click was refused, shown by the calendar; kept with
  // whose it is so it never shows for another person after a user switch.
  const [refusal, setRefusal] = useState<{ userId: string; message: string } | null>(null);
  const refusalMessage = refusal?.userId === currentUser.id ? refusal.message : null;
  // The overnight preference: null is No preference. Choosing Target % only
  // enables the input; the percentage is saved when it's entered.
  const savedOvernight = currentUser.overnightPreference ?? null;
  const [targetChosen, setTargetChosen] = useState<boolean | null>(null);
  const hasOvernightPreference = targetChosen ?? savedOvernight !== null;
  // The percentage box as typed; null until it's typed in.
  const [overnightText, setOvernightText] = useState<string | null>(null);
  const overnightBox = overnightText ?? String(savedOvernight ?? '');
  const typedOvernight = overnightPreferenceFrom(overnightBox);
  const saveOvernight = (v: number | null) => {
    if (v !== savedOvernight)
      act(() => api.updateUser(currentUser.id, { overnightPreference: v, expectedVersion: versionOf('users', currentUser.id) }));
  };

  // The preference note as typed, kept with whose it is so it never shows for
  // another person after a user switch; null until edited. Saved with Save note.
  const savedNote = currentUser.preferenceNote;
  const flagText = savedNote ? preferenceNoteFlagText(savedNote) : null;
  const flagState = savedNote ? preferenceNoteFlagState(savedNote) : 'not-flagged';
  const [noteDraft, setNoteDraft] = useState<{ userId: string; text: string } | null>(null);
  const noteText = noteDraft?.userId === currentUser.id ? noteDraft.text : null;
  const setNoteText = (text: string | null) => setNoteDraft(text === null ? null : { userId: currentUser.id, text });
  const noteBox = noteText ?? savedNote?.text ?? '';
  const typedNote = preferenceNoteTextFrom(noteBox);
  const noteUnchanged = 'text' in typedNote && typedNote.text === (savedNote?.text ?? null);
  const saveNote = () => {
    if (!('text' in typedNote)) return;
    act(() => api.updateUser(currentUser.id, { preferenceNote: typedNote.text, expectedVersion: versionOf('users', currentUser.id) }))
      .then((saved) => { if (saved) setNoteText(null); });
  };

  const [year, month] = cursor.split('-').map(Number);
  const weeks = monthGrid(year, month - 1);
  const shiftMonth = (delta: number) => {
    const d = new Date(year, month - 1 + delta, 1);
    setCursor(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
  };

  const mine = db.timeOff.filter((t) => t.userId === currentUser.id);
  const myAway = (db.awayTime || []).filter((a) => a.userId === currentUser.id);
  const mineByDate = Object.fromEntries(mine.map((t) => [t.date, t]));
  const outsideByDate = Object.fromEntries(
    (db.outsideShifts ?? []).filter((o) => o.userId === currentUser.id).map((o) => [o.date, o]));
  const outsideTypeName = (id: string) => (db.outsideShiftTypes ?? []).find((o) => o.id === id)?.name ?? 'Outside shift';
  // Holidays recur, so resolve them to concrete dates across the visible month.
  const visibleDates = weeks.flat().filter((d): d is string => !!d);
  const holidaysByDate: Record<string, Holiday> = {};
  if (visibleDates.length)
    for (const o of holidayDatesInRange(db.holidays || [], visibleDates[0], visibleDates[visibleDates.length - 1]))
      holidaysByDate[o.date] = o.holiday;
  // Vacation is settled from schedule outcomes: charged when must-off days
  // kept you under your required shifts, earned back via extra-day elections.
  const { used, earned, balance: available } = yearBalance(db, currentUser, year);
  const mustOffThisYear = mine.filter(
    (t) => t.type === 'vacation' && t.date.startsWith(String(year))
  ).length;

  // Full days come from the server: the tab carries only your own must-off
  // days, so they can't be counted here (ADR 0002).
  const fullDays = new Set(db.fullDays || []);

  const today = todayYmd();

  // A filled date loses whatever is on it; an empty one gets the selected type.
  // A refusal shows by the calendar rather than in the page banner.
  const clickDay = (date: string) => {
    const request = mineByDate[date];
    const outside = outsideByDate[date];
    const call = request ? () => api.deleteTimeOff(request.id)
      : outside ? () => api.deleteOutsideShift(outside.id)
      : selected.startsWith('outside:') ? () => api.addOutsideShift({ date, outsideShiftTypeId: selected.slice('outside:'.length) })
      : () => api.addTimeOff({ userId: currentUser.id, date, type: selected });
    setRefusal(null);
    act(() => call().catch((e: Error) => setRefusal({ userId: currentUser.id, message: e.message })));
  };

  return (
    <div>
      {/* Theme */}
      <div className="card">
        <h2>🎨 Theme</h2>
        <div className="seg">
          <button
            className={(!currentUser.theme || currentUser.theme === 'light') ? 'active' : ''}
            onClick={() => act(() => api.updateUser(currentUser.id, { theme: 'light', expectedVersion: versionOf('users', currentUser.id) }))}
          >
            ☀️ Light
          </button>
          <button
            className={currentUser.theme === 'dark' ? 'active' : ''}
            onClick={() => act(() => api.updateUser(currentUser.id, { theme: 'dark', expectedVersion: versionOf('users', currentUser.id) }))}
          >
            🌙 Dark
          </button>
        </div>
      </div>

      {/* Scheduling limits */}
      <div className="card">
        <h2>⏱ Scheduling limits</h2>
        <div className="color-row">
          <label className="stat-label" htmlFor="max-nights">Max overnight shifts in a row</label>
          <input
            id="max-nights"
            className="inline-num"
            type="number" min="1" placeholder="no limit"
            defaultValue={currentUser.maxConsecutiveNights ?? ''}
            onBlur={(e) => {
              const v = e.target.value === '' ? null : Number(e.target.value);
              if (v !== (currentUser.maxConsecutiveNights ?? null))
                act(() => api.updateUser(currentUser.id, { maxConsecutiveNights: v, expectedVersion: versionOf('users', currentUser.id) }));
            }}
          />
          <span className="muted small">a hard cap — you'll never be scheduled more overnight shifts back-to-back than this</span>
        </div>
      </div>

      {/* Overnight preference */}
      <div className="card">
        <h2>🌙 Overnight preference</h2>
        <p className="muted small">
          The share of your shifts you'd like to be overnight. It's a wish, not a promise:
          asking for more overnight shifts is easier to grant than asking for fewer.
        </p>
        <div className="color-row">
          <label>
            <input
              type="radio" name="overnight-preference"
              checked={!hasOvernightPreference}
              onChange={() => { setTargetChosen(false); setOvernightText(null); saveOvernight(null); }}
            />{' '}
            No preference
          </label>
          <label>
            <input
              type="radio" name="overnight-preference"
              checked={hasOvernightPreference}
              onChange={() => setTargetChosen(true)}
            />{' '}
            Target %
          </label>
          <input
            aria-label="Overnight preference percentage"
            className="inline-num"
            type="number" placeholder="%"
            min={OVERNIGHT_PREFERENCE_MIN} max={OVERNIGHT_PREFERENCE_MAX} step={OVERNIGHT_PREFERENCE_STEP}
            disabled={!hasOvernightPreference}
            value={overnightBox}
            onChange={(e) => setOvernightText(e.target.value)}
            onBlur={() => { if (typeof typedOvernight === 'number') saveOvernight(typedOvernight); }}
          />
          {hasOvernightPreference && typedOvernight === null && (
            <span className="muted small">Saves once you enter a percentage.</span>
          )}
          {hasOvernightPreference && typedOvernight === undefined && (
            <span className="muted small">{OVERNIGHT_PREFERENCE_RULE}</span>
          )}
        </div>
      </div>

      {/* Preference note */}
      <div className="card">
        <h2>📝 Preference note</h2>
        <p className="muted small">
          Your scheduling wishes, in your own words. Everything written here is a request, never a guarantee.
          The note is read by an AI model when a schedule is reworked. Only you and admins can see it.
          If you truly need a particular day off, file a must-off request below instead.
          If you work a shift somewhere else, record an outside shift on the calendar below: a note can't protect a
          shift you work elsewhere.
        </p>
        <textarea
          aria-label="Preference note"
          className="preference-note"
          rows={5}
          value={noteBox}
          onChange={(e) => setNoteText(e.target.value)}
        />
        <div className="color-row">
          <button className="btn sm" type="button" disabled={noteUnchanged || 'error' in typedNote} onClick={saveNote}>
            Save note
          </button>
          <span className="muted small">{noteBox.trim().length.toLocaleString('en-US')} / {PREFERENCE_NOTE_MAX.toLocaleString('en-US')}</span>
          {'error' in typedNote && <span className="note-error small" role="alert">{typedNote.error}</span>}
          <span className="muted small" data-testid="preference-note-status">
            {savedNote ? <>Status: <strong>{PREFERENCE_NOTE_STATUS_LABEL[savedNote.status]}</strong></> : 'No note saved.'}
          </span>
        </div>
        {flagText && (
          <p className="small note-flag">
            <span data-testid="preference-note-reason">{flagText}</span>
            {flagState === 'awaiting-review' && <span className="muted"> A flagged note isn't used until an admin reviews it.</span>}
          </p>
        )}
        {(flagState === 'cleared' || flagState === 'upheld') && (
          <p className="small note-flag" data-testid="preference-note-review">{PREFERENCE_NOTE_REVIEW_TOLD[flagState]}</p>
        )}
      </div>

      {/* Requested days off */}
      <div className="card stats-row">
        <div className="stat">
          <div className="stat-num">{available}</div>
          <div className="stat-label">
            vacation days available in {year}
            {earned > 0 ? ` (incl. ${earned} earned from extra days)` : ''}
          </div>
        </div>
        <div className="stat">
          <div className="stat-num">{used}</div>
          <div className="stat-label">charged by schedules (of {currentUser.vacationDays} base)</div>
        </div>
        <div className="stat">
          <div className="stat-num">{mustOffThisYear}</div>
          <div className="stat-label">must-have-off days requested in {year}</div>
        </div>
        <div className="stat">
          <div className="stat-num">{mine.filter((t) => t.type === 'preferred').length}</div>
          <div className="stat-label">preferred-off days</div>
        </div>
      </div>

      <div className="toolbar">
        <AddTypeSelect options={addTypes} value={selected} onChange={setMode} />
        <span className="muted small">
          Click an empty day to add the selected type; click a filled day to remove whatever is on it.
          An outside shift is a shift you work somewhere else: nothing here is scheduled that day or within 8 hours
          of it, and only you and admins see it.
          Preferred-off days are not guaranteed. Must-have-off days don't use vacation up front — vacation is only
          charged after a schedule if those days keep you under your required shifts. Ask for more
          must-offs than you have vacation days left and they all become "strongly prefer off" instead.
          Max {db.settings.maxVacationPerDay} people may have the same day off.
        </span>
      </div>

      <div className="cal-wrap">
        <div className="cal-nav">
          <button className="btn ghost" onClick={() => shiftMonth(-1)}>‹</button>
          <h2>{MONTHS[month - 1]} {year}</h2>
          <button className="btn ghost" onClick={() => shiftMonth(1)}>›</button>
        </div>
        {refusalMessage && <p className="note-error small" role="alert">{refusalMessage}</p>}
        <div className="cal-grid">
          {DOW.map((d) => <div key={d} className="cal-dow">{d}</div>)}
          {weeks.flat().map((date, i) => {
            if (!date) return <div key={i} className="cal-cell blank" />;
            const req = mineByDate[date];
            const outside = outsideByDate[date];
            const past = date < today;
            const full = fullDays.has(date) && !req;
            const awayDay = myAway.find((a) => a.start <= date && date <= a.end);
            return (
              <div
                key={i}
                className={`cal-cell clickable ${past ? 'out' : ''} ${req ? `req-${req.type}` : ''}`}
                onClick={() => !past && clickDay(date)}
                title={
                  req
                    ? `${req.type === 'vacation' ? 'Must have off' : 'Preferred off'} — click to remove`
                    : outside
                      ? `Outside shift: ${outsideTypeName(outside.outsideShiftTypeId)} — click to remove`
                    : full
                      ? 'This day is full'
                      : ''
                }
              >
                <div className="cal-day">{Number(date.slice(8))}</div>
                {holidaysByDate[date] && (
                  <div className="chip chip-holiday" title={holidaysByDate[date].workable ? 'Workable holiday' : 'Holiday — closed'}>
                    🎉 {holidaysByDate[date].name}{!holidaysByDate[date].workable ? ' (closed)' : ''}
                  </div>
                )}
                {req && (
                  <div className={`chip ${req.type === 'vacation' ? 'chip-vac' : 'chip-pref'}`}>
                    {req.type === 'vacation' ? '🚫 Must off' : '🤞 Prefer off'}
                  </div>
                )}
                {outside && <div className="chip chip-outside">🏥 {outsideTypeName(outside.outsideShiftTypeId)}</div>}
                {!req && full && <div className="chip chip-full">Day full</div>}
                {awayDay && <div className="chip chip-full">✈️ {awayDay.label || 'Away'}</div>}
              </div>
            );
          })}
        </div>
      </div>

      {/* Scheduled away (read-only) */}
      {myAway.length > 0 && (
        <div className="card">
          <h3 style={{ margin: '0 0 0.5rem' }}>✈️ Scheduled away (set by your manager)</h3>
          <ul className="muted small" style={{ margin: 0 }}>
            {myAway.map((a) => (
              <li key={a.id}>
                {prettyDate(a.start)} → {prettyDate(a.end)}{a.label ? ` — ${a.label}` : ''}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
