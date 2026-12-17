import { useEffect, useState } from 'react';
import { api } from '../api';
import { DOW, MONTHS, addDays, formatTime, prettyDate, todayYmd, weekStart } from '../dates';
import { safeBg } from '../contrast';
import {
  STEPS, buildRequest, changedFrom, draftBlock, includedUserIds, isBuilt, newDraft, outsideShiftSummary, outsideShiftsWithHeld, rebuildDraft, rebuildRequest,
  removedNotice, seatsByDate, stepProblem, usualText, withBlock, withContractor, withContractorLabel, withShiftTypeToggled, withoutContractor,
  withoutRetired,
  type BuildDraft, type DateRange, type DraftChange, type PersonDraft, type StepId, type ValueField,
} from '../buildDraft';
import { awayInBlock, type AwayInBlock } from '../awayInBlock';
import type { Block } from '../../../shared/blocks.js';
import { scheduleCapacity, seatsLeftOpen } from '../../../shared/capacity.js';
import { shiftTypesInUse } from '../../../shared/shiftTypeLifecycle.js';
import { discardsAnything, rebuildDiscards, type RebuildDiscards } from '../../../shared/rebuild.js';
import { contractorLabel } from '../../../shared/slots.js';
import { outsideShiftTypesFor } from '../../../shared/outsideShifts.js';
import AddTypeSelect from './AddTypeSelect';
import {
  AGENT_LIMITS, AGENT_MODELS, DEFAULT_AGENT_LIMITS, DEFAULT_AGENT_MODEL, NO_ANTHROPIC_KEY, RUN_INSTRUCTIONS_MAX, parseAgentSettings, type AgentSettings,
} from '../../../shared/agentSettings.js';
import type { AgentRunPreview, ApiKeyStatus, AppState, AwayTime, HeldOutsideShift, Schedule, ShiftType, User } from '../../../shared/types.js';
import type { Act } from '../App';

interface Props {
  db: AppState;
  act: Act;
  blocks?: Block[]; // the selectable window (a Build)
  rebuild?: Schedule; // the schedule a Rebuild replaces, as it was when opened
  onClose: () => void;
  // A Build or Rebuild started an agent pass: the caller shows its progress and preview.
  onAgentRun?: (run: AgentRunPreview) => void;
}

const shiftLabel = (s: ShiftType) => `${s.name} · ${formatTime(s.startTime)}–${formatTime(s.endTime)}`;
const blockLabel = (b: DateRange) => `${prettyDate(b.startDate)} → ${prettyDate(b.endDate)}`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const discardsText = (d: RebuildDiscards) =>
  `${plural(d.trades, 'trade')}, ${plural(d.elections, 'extra-day election')} and ${plural(d.giveawayCharges, 'giveaway vacation charge')}`;

// The build-schedule modal: one step at a time, Back/Next keep the draft,
// closing discards it (it lives only in this component), and nothing is saved
// until Run. With `rebuild` it is a Rebuild: pre-filled from that schedule,
// its block fixed, and Run replaces it.
export default function BuildScheduleModal({ db, act, blocks = [], rebuild, onClose, onAgentRun }: Props) {
  const [initial] = useState(() => (rebuild ? rebuildDraft(db, rebuild) : { draft: newDraft(db, blocks), notices: [] }));
  const [draft, setDraft] = useState<BuildDraft>(initial.draft);
  const block = draftBlock(draft, blocks);
  const [stepIdx, setStepIdx] = useState(0);
  const [busy, setBusy] = useState(false);
  const [runError, setRunError] = useState('');
  // "N contractor shifts removed" after a step-1 change that dropped some
  // (or what a Rebuild's pre-fill dropped).
  const [notice, setNotice] = useState(initial.notices.join(' · '));
  // A shift type retired while the modal is open (the data refreshed) is
  // dropped from the draft, saying so beside the notes already shown (ADR 0009).
  useEffect(() => {
    const { draft: next, notice: dropped } = withoutRetired(draft, db);
    if (!dropped) return;
    setDraft(next);
    setNotice((shown) => (shown ? `${shown} · ${dropped}` : dropped));
  }, [db.shiftTypes, draft]);
  // A Rebuild sends the version it pre-filled from. Refused as stale, it
  // keeps everything entered, says what changed (the refreshed discards) so
  // the admin reviews before running again, and takes the version the
  // refreshed data shows, so that running again goes through.
  const [version, setVersion] = useState(rebuild?.version);
  const [acknowledged, setAcknowledged] = useState(false);
  // Run agent pass (Build or Rebuild): offered once a key is set.
  const [agentPass, setAgentPass] = useState(false);
  // Its model and limits: the app defaults every time the modal opens.
  const [agentSettings, setAgentSettings] = useState<AgentSettings>({ model: DEFAULT_AGENT_MODEL, limits: { ...DEFAULT_AGENT_LIMITS }, runInstructions: '' });
  const agentSettingsCheck = parseAgentSettings(agentSettings);
  const [keyStatus, setKeyStatus] = useState<ApiKeyStatus | null>(null);
  useEffect(() => {
    api.anthropicKeyStatus().then(setKeyStatus).catch(() => setKeyStatus({ state: 'none' }));
  }, []);
  const [adoptLatest, setAdoptLatest] = useState(false);
  const [staleNotice, setStaleNotice] = useState('');
  const current = rebuild && (db.schedules.find((s) => s.id === rebuild.id) ?? rebuild);
  useEffect(() => {
    if (!adoptLatest || !current) return;
    setVersion(current.version);
    setAcknowledged(false); // what's discarded may have changed: tick again
    setStaleNotice(
      `Someone changed this schedule while you were rebuilding. Run now discards ${discardsText(rebuildDiscards(db, current))}. ` +
      'Review your entries and the schedule, then run again.'
    );
    setAdoptLatest(false);
  }, [adoptLatest, current, db]);
  const discards = current ? rebuildDiscards(db, current) : null;
  const step = STEPS[stepIdx];
  const problem = stepProblem(step.id, draft, db)
    ?? (step.id === 'confirm' && discards && discardsAnything(discards) && !acknowledged
      ? 'Tick "I understand" to run the rebuild.' : null)
    ?? (step.id === 'confirm' && agentPass && !agentSettingsCheck.ok ? agentSettingsCheck.message : null);
  const update = (patch: Partial<BuildDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const change = ({ draft: next, removed }: DraftChange) => {
    setDraft(next);
    setNotice(removed > 0 ? removedNotice(removed) : '');
  };
  const goTo = (idx: number) => {
    setNotice('');
    setStepIdx(idx);
  };

  const run = async () => {
    setBusy(true);
    setRunError('');
    setStaleNotice('');
    let stale = false;
    let started = null as AgentRunPreview | null;
    const ok = await act(async () => {
      try {
        if (rebuild) {
          const body = rebuildRequest(draft, db, version!, acknowledged);
          if (agentPass) started = await api.startRebuildAgentPass(rebuild.id, { ...body, ...agentSettings });
          else await api.rebuildSchedule(rebuild.id, body);
        } else if (agentPass) started = await api.startAgentPass({ ...buildRequest(draft, db), ...agentSettings });
        else await api.createSchedule(buildRequest(draft, db));
      } catch (e) {
        setRunError((e as Error).message);
        stale = (e as { code?: string }).code === 'version_conflict';
        throw e;
      }
    });
    setBusy(false);
    if (ok && started) onAgentRun?.(started);
    if (ok) onClose();
    // act has refreshed the data by now.
    else if (stale) setAdoptLatest(true);
  };

  return (
    <div className="modal-backdrop">
      <div
        className={`card modal build-modal ${step.id === 'contractors' || step.id === 'outside' ? 'wide' : ''}`} role="dialog" aria-modal="true" aria-labelledby="build-modal-title"
        onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}
      >
        <div className="build-head">
          <h2 id="build-modal-title">{rebuild ? 'Rebuild schedule' : 'Build schedule'}</h2>
          <button type="button" className="btn ghost sm" aria-label="Close" onClick={onClose}>✕</button>
        </div>
        <ol className="build-steps">
          {STEPS.map((s, i) => (
            <li key={s.id} aria-current={i === stepIdx ? 'step' : undefined} className={i === stepIdx ? 'current' : ''}>
              {s.id === 'confirm' ? s.title : `${i + 1}. ${s.title}`}
            </li>
          ))}
        </ol>

        <div className="build-body">
          {staleNotice && <p className="build-notice" role="status" data-testid="rebuild-stale">{staleNotice}</p>}
          <StepBody
            step={step.id} draft={draft} update={update} change={change} setDraft={setDraft} db={db} blocks={blocks}
            block={block} rebuild={!!rebuild} rebuildId={rebuild?.id} discards={discards} acknowledged={acknowledged} setAcknowledged={setAcknowledged}
            act={act} goToStep={(id) => goTo(STEPS.findIndex((s) => s.id === id))}
          />
          {notice && <p className="build-notice" role="status">{notice}</p>}
          {step.id === 'confirm' && (
            <AgentPassOption
              keyStatus={keyStatus} checked={agentPass} onChange={setAgentPass}
              settings={agentSettings} onSettings={setAgentSettings}
            />
          )}
        </div>

        {runError && <p className="build-error" role="alert">{runError}</p>}

        <div className="build-foot">
          <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
          <span className="build-foot-nav">
            {problem && <span className="muted small" role="status">{problem}</span>}
            {stepIdx > 0 && (
              <button type="button" className="btn" onClick={() => goTo(stepIdx - 1)} disabled={busy}>Back</button>
            )}
            {step.id === 'confirm' ? (
              <button type="button" className="btn primary" onClick={run} disabled={busy || !!problem}>
                {busy ? 'Running…' : 'Run'}
              </button>
            ) : (
              <button
                type="button" className="btn primary" disabled={!!problem} title={problem || undefined}
                onClick={() => goTo(stepIdx + 1)}
              >
                Next
              </button>
            )}
          </span>
        </div>
      </div>
    </div>
  );
}

// Run agent pass: greyed out until an Anthropic API key is set.
function AgentPassOption({ keyStatus, checked, onChange, settings, onSettings }: {
  keyStatus: ApiKeyStatus | null; checked: boolean; onChange: (v: boolean) => void;
  settings: AgentSettings; onSettings: (s: AgentSettings) => void;
}) {
  const hasKey = keyStatus?.state === 'set';
  return (
    <div className="build-agent-pass">
      <label className="include-item">
        <input type="checkbox" checked={checked && hasKey} disabled={!hasKey} onChange={(e) => onChange(e.target.checked)} />
        Run agent pass
      </label>
      <div className="muted small">
        {keyStatus && !hasKey
          ? NO_ANTHROPIC_KEY
          : 'After the generator builds its draft, an AI agent moves assignments to honour more preferences. You preview both and choose which to save.'}
      </div>
      {checked && hasKey && (
        <div className="agent-pass-settings">
          <label>
            Model
            <select
              data-testid="agent-model" value={settings.model}
              onChange={(e) => onSettings({ ...settings, model: e.target.value as AgentSettings['model'] })}
            >
              {AGENT_MODELS.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
            </select>
          </label>
          {(Object.keys(AGENT_LIMITS) as (keyof AgentSettings['limits'])[]).map((key) => {
            const { label, min, max } = AGENT_LIMITS[key];
            return (
              <label key={key}>
                {label} <span className="muted small">({min}–{max})</span>
                <input
                  type="number" min={min} max={max} step={1} inputMode="numeric" className="inline-num" data-testid={`agent-limit-${key}`}
                  value={Number.isNaN(settings.limits[key]) ? '' : settings.limits[key]}
                  onChange={(e) => onSettings({ ...settings, limits: { ...settings.limits, [key]: e.target.value === '' ? NaN : Number(e.target.value) } })}
                />
              </label>
            );
          })}
          <label className="agent-run-instructions">
            Run instructions <span className="muted small">(optional, this run only)</span>
            <textarea
              data-testid="agent-run-instructions" rows={3} maxLength={RUN_INSTRUCTIONS_MAX} value={settings.runInstructions}
              placeholder="e.g. Keep Sam off nights where you can."
              onChange={(e) => onSettings({ ...settings, runInstructions: e.target.value })}
            />
            <span className="muted small">
              {settings.runInstructions.length.toLocaleString('en-US')} / {RUN_INSTRUCTIONS_MAX.toLocaleString('en-US')} · Names are sent as ids. They steer the agent but can't loosen any rule or limit.
            </span>
          </label>
        </div>
      )}
    </div>
  );
}

interface StepProps {
  step: StepId;
  draft: BuildDraft;
  update: (patch: Partial<BuildDraft>) => void;
  change: (c: DraftChange) => void; // a step-1 change that may remove contractor shifts
  setDraft: (next: (d: BuildDraft) => BuildDraft) => void;
  db: AppState;
  blocks: Block[]; // a Build's selectable window
  block: DateRange | undefined; // the draft's block (see draftBlock)
  rebuild: boolean; // a Rebuild: the block is fixed
  rebuildId?: string; // the schedule a Rebuild replaces
  discards: RebuildDiscards | null; // what a Rebuild's Run discards
  acknowledged: boolean;
  setAcknowledged: (v: boolean) => void;
  act: Act;
  goToStep: (id: StepId) => void;
}

function StepBody(props: StepProps) {
  switch (props.step) {
    case 'block': return <BlockStep {...props} />;
    case 'people': return <PeopleStep {...props} />;
    case 'outside': return <OutsideStep {...props} />;
    case 'contractors': return <ContractorStep {...props} />;
    case 'confirm': return <><CapacityLine {...props} /><ConfirmStep {...props} /><DiscardsAck {...props} /></>;
  }
}

function BlockStep({ draft, change, db, blocks, block, rebuild }: StepProps) {
  const offered = shiftTypesInUse(db.shiftTypes);
  return (
    <>
      {rebuild ? (
        <p>Schedule block: <strong>{block && blockLabel(block)}</strong> <span className="muted small">(a rebuild keeps its block)</span></p>
      ) : <div className="form-grid">
        <label>
          Schedule block
          <select
            value={draft.blockIndex ?? ''}
            onChange={(e) => change(withBlock(draft, e.target.value === '' ? null : Number(e.target.value)))}
          >
            {draft.blockIndex === null && <option value="">Pick a block</option>}
            {blocks.map((b) => {
              const built = isBuilt(db, b);
              return (
                <option key={b.index} value={b.index} disabled={built}>
                  {blockLabel(b)}{built ? ' — already built — use Rebuild' : ''}
                </option>
              );
            })}
          </select>
        </label>
      </div>}
      <fieldset className="build-fieldset">
        <legend>Included shift types</legend>
        {offered.length === 0 && <p className="muted small">No shift types yet — add one under Shift Types.</p>}
        <div className="include-list">
          {offered.map((s) => (
            <label key={s.id} className="include-item">
              <input
                type="checkbox"
                checked={draft.shiftTypeIds.includes(s.id)}
                onChange={() => change(withShiftTypeToggled(draft, s.id))}
              />
              {shiftLabel(s)}
            </label>
          ))}
        </div>
      </fieldset>
    </>
  );
}

function PeopleStep({ draft, update, db, block }: StepProps) {
  const setRow = (id: string, patch: Partial<PersonDraft>) =>
    update({ people: { ...draft.people, [id]: { ...draft.people[id], ...patch } } });
  return (
    <fieldset className="build-fieldset">
      <legend>Who can be scheduled in this block</legend>
      <div className="build-people">
        {db.users.map((u) => (
          <div key={u.id} className={`build-person ${draft.people[u.id]?.included ? '' : 'excluded'}`}>
            <label className="include-item">
              <input
                type="checkbox"
                checked={!!draft.people[u.id]?.included}
                onChange={() => setRow(u.id, { included: !draft.people[u.id]?.included })}
              />
              <span className="dot" style={{ background: safeBg(u.color) }} /> {u.name}
            </label>
            <span className="build-values">
              {(['required', 'max'] as const).map((field) => (
                <ValueInput
                  key={field} user={u} field={field} row={draft.people[u.id]}
                  onChange={(text) => setRow(u.id, { [field]: text })}
                />
              ))}
            </span>
            {block && <AwayChips away={awayInBlock(db, u.id, block, draft.shiftTypeIds)} />}
          </div>
        ))}
      </div>
    </fieldset>
  );
}

const FIELD_LABEL: Record<ValueField, string> = { required: 'Required', max: 'Max' };
const usualLabel = (user: User, field: ValueField) => usualText(user, field) || 'none';

// One of a person's Required/Max fields for this schedule (blank = none),
// marked "changed" with a reset when it differs from their usual value.
// Disabled while the person is unchecked.
function ValueInput({ user, field, row, onChange }: {
  user: User; field: ValueField; row: PersonDraft; onChange: (text: string) => void;
}) {
  const label = `${FIELD_LABEL[field]} for ${user.name}`;
  const changed = changedFrom(user, row, field) !== undefined;
  return (
    <span className="build-value">
      <span className="muted small" aria-hidden="true">{FIELD_LABEL[field]}</span>
      <input
        type="number" min={0} step={1} inputMode="numeric" className="inline-num" placeholder="–"
        aria-label={label} value={row[field]} disabled={!row.included}
        onChange={(e) => onChange(e.target.value)}
      />
      {changed && (
        <span className="build-value-changed small">
          changed (usual: {usualLabel(user, field)})
          {' '}
          <button
            type="button" className="link-btn" aria-label={`Reset ${label}`} disabled={!row.included}
            onClick={() => onChange(usualText(user, field))}
          >reset</button>
        </span>
      )}
    </span>
  );
}

const shortDate = (date: string) => {
  const [, m, d] = date.split('-').map(Number);
  return `${MONTHS[m - 1].slice(0, 3)} ${d}`;
};
const awayDates = (a: AwayTime) => (a.start === a.end ? shortDate(a.start) : `${shortDate(a.start)} – ${shortDate(a.end)}`);

// A person's away time overlapping the block: one chip per stretch (the memo
// is its tooltip), and a strong flag when it covers every day with a shift.
// The flag only informs: the person stays checked and the admin decides.
function AwayChips({ away }: { away: AwayInBlock }) {
  if (away.stretches.length === 0) return null;
  return (
    <span className="away-chips">
      {away.entireBlock && <span className="away-flag">Away entire block</span>}
      {away.stretches.map((a) => (
        <span key={a.id} className="chip chip-away" title={a.memo || undefined}>
          ✈️ {awayDates(a)} · {a.label || 'Away'}
        </span>
      ))}
    </span>
  );
}

// The block's dates as a month-style calendar: whole weeks, Sun–Sat.
function calendarDays(block: DateRange): string[] {
  const days: string[] = [];
  for (let d = weekStart(block.startDate); d <= block.endDate || days.length % 7 !== 0; d = addDays(d, 1)) days.push(d);
  return days;
}

// Step 3: outside shifts for the people included on the People step. A
// calendar of the block shows all of theirs, whoever recorded them; clicks
// record or remove the picked person's, with the "Add type" dropdown offering
// the outside shift types that person's roles allow. Each click is saved
// straight away (cancelling the build keeps it); a refusal shows inline. Each
// person's line shows their outside shifts beside their Required (read-only)
// and flags them when their schedulable days fall below what they owe.
function OutsideStep({ draft, setDraft, db, block, act, goToStep, rebuildId }: StepProps) {
  const people = db.users.filter((u) => draft.people[u.id]?.included);
  const typesFor = (u: User | undefined) => (u ? outsideShiftTypesFor(u, db.outsideShiftTypes ?? []) : []);
  const [personId, setPersonId] = useState(people[0]?.id ?? '');
  const [typeId, setTypeId] = useState(() => typesFor(people[0])[0]?.id ?? '');
  const [refusal, setRefusal] = useState('');
  const person = people.find((u) => u.id === personId) ?? people[0];
  if (!block || !person) return null;
  const types = typesFor(person);
  const selected = types.some((t) => t.id === typeId) ? typeId : (types[0]?.id ?? '');
  // Switching to someone whose roles don't allow the selection resets it.
  const pick = (id: string) => {
    const next = typesFor(people.find((u) => u.id === id));
    setPersonId(id);
    setTypeId(next.some((t) => t.id === selected) ? selected : (next[0]?.id ?? ''));
    setRefusal('');
  };
  const nameOf = (userId: string) => db.users.find((u) => u.id === userId)?.name ?? '?';
  const typeName = (id: string) => (db.outsideShiftTypes ?? []).find((t) => t.id === id)?.name ?? 'Outside shift';
  const included = new Set(people.map((u) => u.id));
  const shown = outsideShiftsWithHeld(draft, db)
    .filter((o) => included.has(o.userId) && block.startDate <= o.date && o.date <= block.endDate);
  const today = todayYmd();
  const setHeld = (next: (held: HeldOutsideShift[]) => HeldOutsideShift[]) =>
    setDraft((d) => ({ ...d, heldOutsideShifts: next(d.heldOutsideShifts ?? []) }));
  // A date with the person's outside shift removes it (a held one just
  // leaves the draft); any other records the selected type for them. In a
  // Rebuild, one that clashes only with the schedule being rebuilt comes back
  // held: it stays in the draft until Run saves it with the rebuilt schedule.
  const clickDay = (date: string) => {
    const theirs = shown.find((o) => o.userId === person.id && o.date === date);
    setRefusal('');
    if (theirs?.held) {
      setHeld((held) => held.filter((h) => !(h.userId === person.id && h.date === date)));
      return;
    }
    if (!theirs && !selected) return;
    const record = { userId: person.id, date, outsideShiftTypeId: selected };
    const call = theirs
      ? () => api.deleteOutsideShift(theirs.id)
      : () => api.addOutsideShift(rebuildId ? { ...record, rebuildingScheduleId: rebuildId } : record).then((r: { held?: boolean }) => {
        if (r.held) setHeld((held) => [...held, record]);
      });
    act(() => call().catch((e: Error) => setRefusal(e.message)));
  };
  return (
    <>
      <div className="seat-cal-head outside-step-head">
        <label>
          <span className="stat-label">Person</span>{' '}
          <select aria-label="Person" value={person.id} onChange={(e) => pick(e.target.value)}>
            {people.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
        </label>
        {types.length > 0
          ? <AddTypeSelect options={types.map((t) => ({ value: t.id, label: t.name }))} value={selected} onChange={setTypeId} />
          : <span className="muted small">No outside shift types for {person.name}'s roles.</span>}
        <span className="muted small">
          Click a date to record an outside shift for {person.name}, or click one of theirs to remove it. Saved straight away
          {rebuildId ? ', except one that clashes only with this schedule: that is held until the rebuild is saved.' : '.'}
        </span>
      </div>
      <ul className="outside-lines">
        {outsideShiftSummary(draft, db, block).map((l) => (
          <li key={l.user.id} className="outside-line">
            <span className="dot" style={{ background: safeBg(l.user.color) }} /> <strong>{l.user.name}</strong>
            {' '}<span className="muted small">{plural(l.outsideShifts, 'outside shift')} · Required {l.required.trim() || 'none'}</span>
            {l.short && (
              <>
                {' '}<span className="away-flag">Only {plural(l.schedulableDays, 'schedulable day')} for {plural(l.owed, 'required shift')}</span>
                {' '}<button type="button" className="link-btn" onClick={() => goToStep('people')}>Back to People</button>
              </>
            )}
          </li>
        ))}
      </ul>
      {refusal && <p className="note-error small" role="alert">{refusal}</p>}
      <div className="cal-grid seat-cal">
        {DOW.map((d) => <div key={d} className="cal-dow">{d}</div>)}
        {calendarDays(block).map((date) => {
          const inBlock = date >= block.startDate && date <= block.endDate;
          const open = inBlock && date >= today; // outside shifts are recorded from today on
          const onDate = shown.filter((o) => o.date === date);
          return (
            <div
              key={date} data-date={date} className={`cal-cell ${open ? 'clickable' : 'out'}`}
              onClick={() => open && clickDay(date)}
            >
              <div className="cal-day">{inBlock ? prettyDate(date) : Number(date.slice(8))}</div>
              {onDate.map((o) => (
                <div
                  key={o.id} className={`chip chip-outside ${o.userId === person.id ? 'picked' : ''} ${o.held ? 'held' : ''}`}
                  title={o.held ? 'Held: saved when the rebuild is saved' : undefined}
                >
                  🏥 {nameOf(o.userId)} · {typeName(o.outsideShiftTypeId)}{o.held && <span className="muted"> · pending</span>}
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </>
  );
}

// Step 4: the block as a month-style calendar (weeks as rows, Sun–Sat), each
// day listing one line per seat of its included shifts; a seat marked as a
// contractor shift becomes a chip with an optional name and a release ✕.
function ContractorStep({ draft, setDraft, db, block }: StepProps) {
  if (!block) return null;
  const seats = seatsByDate(draft, db, block);
  const days = calendarDays(block);
  const n = draft.contractorShifts.length;
  return (
    <>
      <div className="seat-cal-head">
        <strong data-testid="contractor-count">{n} contractor shift{n === 1 ? '' : 's'}</strong>
        <span className="muted small">Mark each seat a contractor covers; the generator leaves it alone.</span>
      </div>
      <div className="cal-grid seat-cal">
        {DOW.map((d) => <div key={d} className="cal-dow">{d}</div>)}
        {days.map((date) => {
          const inBlock = date >= block.startDate && date <= block.endDate;
          return (
            <div key={date} className={`cal-cell ${inBlock ? '' : 'out'}`} data-date={date}>
              <div className="cal-day">{inBlock ? prettyDate(date) : Number(date.slice(8))}</div>
              {inBlock && (seats.get(date) || []).flatMap(({ shiftType, seats: count, contractors }) =>
                Array.from({ length: count }, (_, k) => {
                  const label = shiftLabel(shiftType);
                  const ci = contractors[k];
                  if (ci === undefined) {
                    return (
                      <div key={`${shiftType.id}-${k}`} className="seat">
                        <span>{label}</span>
                        <button
                          type="button" className="btn sm" aria-label={`Contractor: ${label}`}
                          onClick={() => setDraft((d) => withContractor(d, { date, shiftTypeId: shiftType.id }))}
                        >
                          Contractor
                        </button>
                      </div>
                    );
                  }
                  return (
                    <div key={`${shiftType.id}-${k}`} className="seat chip chip-contractor">
                      <span>{label}</span>
                      <button
                        type="button" className="seat-release" aria-label={`Release contractor shift: ${label}`}
                        onClick={() => setDraft((d) => withoutContractor(d, ci))}
                      >
                        ✕
                      </button>
                      <input
                        aria-label={`Contractor name: ${label}`} placeholder="Contractor" maxLength={80}
                        value={draft.contractorShifts[ci].label}
                        onChange={(e) => {
                          const v = e.target.value;
                          setDraft((d) => withContractorLabel(d, ci, v));
                        }}
                      />
                    </div>
                  );
                })
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}

// How the counting seats left to fill compare with the included people's
// required shifts. Fewer seats: a warning (Run stays enabled), someone will
// end up short. More seats: information, the rest are left open for people to
// pick up (the generator gives no one more than their required shifts, ADR
// 0012). Equal: nothing.
function CapacityLine({ draft, db, block }: StepProps) {
  if (!block) return null;
  const request = buildRequest(draft, db);
  // Held outside shifts make days unschedulable as saved ones do.
  const capacity = scheduleCapacity({ ...db, outsideShifts: outsideShiftsWithHeld(draft, db) }, {
    startDate: block.startDate,
    endDate: block.endDate,
    shiftTypeIds: request.shiftTypeIds,
    contractorShifts: request.contractorShifts,
    personValues: Object.fromEntries(request.people.map(({ userId, requiredShifts }) => [userId, { requiredShifts }])),
  });
  const { seatsToFill, required } = capacity;
  const leftOpen = seatsLeftOpen(capacity);
  if (leftOpen > 0) {
    return (
      <p className="build-open-seats muted" role="status" data-testid="capacity-open-seats">
        {plural(seatsToFill, 'seat')}, {plural(required, 'required shift')}: {leftOpen} will be left open for people to pick up.
      </p>
    );
  }
  if (seatsToFill >= required) return null;
  return (
    <p className="build-capacity" role="status" data-testid="capacity-warning">
      ⚠ Fewer seats than required shifts: {plural(seatsToFill, 'seat')} to fill, {plural(required, 'required shift')}.
      {' '}Some people will end up with a shortfall. You can still run it.
    </p>
  );
}

function ConfirmStep({ draft, db, block }: StepProps) {
  const types = db.shiftTypes.filter((s) => draft.shiftTypeIds.includes(s.id));
  const leftOutTypes = shiftTypesInUse(db.shiftTypes).filter((s) => !draft.shiftTypeIds.includes(s.id));
  const ids = includedUserIds(draft);
  const people = db.users.filter((u) => ids.includes(u.id));
  const leftOutPeople = db.users.filter((u) => !ids.includes(u.id));
  const awayAll = block ? people.filter((u) => awayInBlock(db, u.id, block, draft.shiftTypeIds).entireBlock) : [];
  // Each value changed from someone's usual one, highlighted below the names.
  const changes = people.flatMap((u) => (['required', 'max'] as const)
    .filter((field) => changedFrom(u, draft.people[u.id], field) !== undefined)
    .map((field) => ({ user: u, field, value: draft.people[u.id][field].trim() || 'none' })));
  const contractors = buildRequest(draft, db).contractorShifts!;
  return (
    <dl className="build-summary">
      <dt>Block</dt>
      <dd>{block ? blockLabel(block) : '—'}</dd>
      <dt>Shift types</dt>
      <dd>
        {types.map(shiftLabel).join(', ')}
        {leftOutTypes.length > 0 && (
          <div className="muted small">Left out: {leftOutTypes.map((s) => s.name).join(', ')}</div>
        )}
      </dd>
      <dt>People ({people.length})</dt>
      <dd>
        {people.map((u) => u.name).join(', ')}
        {awayAll.length > 0 && (
          <div className="away-flag-line">Away entire block: {awayAll.map((u) => u.name).join(', ')}</div>
        )}
        {changes.length > 0 && (
          <ul className="build-changes">
            {changes.map(({ user, field, value }) => (
              <li key={`${user.id}-${field}`} className="build-changed">
                {user.name}: <mark>{FIELD_LABEL[field]} {value}</mark> (usual: {usualLabel(user, field)})
              </li>
            ))}
          </ul>
        )}
        {leftOutPeople.length > 0 && (
          <div className="muted small">Left out: {leftOutPeople.map((u) => u.name).join(', ')}</div>
        )}
      </dd>
      <dt>Contractor shifts ({contractors.length})</dt>
      <dd>
        {contractors.length === 0 ? 'None' : (
          <ul className="contractor-list">
            {contractors.map((c, i) => {
              const st = db.shiftTypes.find((s) => s.id === c.shiftTypeId);
              return <li key={i}>{prettyDate(c.date)} · {st ? st.name : '?'} · {contractorLabel(c)}</li>;
            })}
          </ul>
        )}
      </dd>
    </dl>
  );
}

// A Rebuild's confirmation: what Run discards, with counts, and the "I
// understand" tick Run waits for when any count is above zero.
function DiscardsAck({ discards, acknowledged, setAcknowledged }: StepProps) {
  if (!discards) return null;
  if (!discardsAnything(discards))
    return <p className="muted small build-discards">Rebuilding discards nothing: the schedule has no trades, extra-day elections or giveaway vacation charges.</p>;
  return (
    <div className="build-discards" data-testid="rebuild-discards">
      <p>
        <strong>Rebuilding discards</strong> this schedule's {discardsText(discards)}.
      </p>
      <label className="include-item">
        <input type="checkbox" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} />
        I understand
      </label>
    </div>
  );
}
