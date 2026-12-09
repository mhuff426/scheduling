import { useState } from 'react';
import { api } from '../api';
import { MONTHS, formatTime, prettyDate } from '../dates';
import { safeBg } from '../contrast';
import {
  STEPS, buildRequest, includedUserIds, isBuilt, newDraft, stepProblem,
  type BuildDraft, type StepId,
} from '../buildDraft';
import { awayInBlock, type AwayInBlock } from '../awayInBlock';
import type { Block } from '../../../shared/blocks.js';
import type { AppState, AwayTime, ShiftType } from '../../../shared/types.js';
import type { Act } from '../App';

interface Props {
  db: AppState;
  act: Act;
  blocks: Block[]; // the selectable window
  onClose: () => void;
}

const shiftLabel = (s: ShiftType) => `${s.name} · ${formatTime(s.startTime)}–${formatTime(s.endTime)}`;
const blockLabel = (b: Block) => `${prettyDate(b.startDate)} → ${prettyDate(b.endDate)}`;

// The build-schedule modal: one step at a time, Back/Next keep the draft,
// closing discards it (it lives only in this component), and nothing is saved
// until Run.
export default function BuildScheduleModal({ db, act, blocks, onClose }: Props) {
  const [draft, setDraft] = useState<BuildDraft>(() => newDraft(db, blocks));
  const [stepIdx, setStepIdx] = useState(0);
  const [busy, setBusy] = useState(false);
  const [runError, setRunError] = useState('');
  const step = STEPS[stepIdx];
  const problem = stepProblem(step.id, draft, db);
  const update = (patch: Partial<BuildDraft>) => setDraft((d) => ({ ...d, ...patch }));

  const run = async () => {
    setBusy(true);
    setRunError('');
    const ok = await act(async () => {
      try {
        await api.createSchedule(buildRequest(draft, db));
      } catch (e) {
        setRunError((e as Error).message);
        throw e;
      }
    });
    setBusy(false);
    if (ok) onClose();
  };

  return (
    <div className="modal-backdrop">
      <div
        className="card modal build-modal" role="dialog" aria-modal="true" aria-labelledby="build-modal-title"
        onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}
      >
        <div className="build-head">
          <h2 id="build-modal-title">Build schedule</h2>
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
          <StepBody step={step.id} draft={draft} update={update} db={db} blocks={blocks} />
        </div>

        {runError && <p className="build-error" role="alert">{runError}</p>}

        <div className="build-foot">
          <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
          <span className="build-foot-nav">
            {problem && <span className="muted small" role="status">{problem}</span>}
            {stepIdx > 0 && (
              <button type="button" className="btn" onClick={() => setStepIdx(stepIdx - 1)} disabled={busy}>Back</button>
            )}
            {step.id === 'confirm' ? (
              <button type="button" className="btn primary" onClick={run} disabled={busy}>
                {busy ? 'Running…' : 'Run'}
              </button>
            ) : (
              <button
                type="button" className="btn primary" disabled={!!problem} title={problem || undefined}
                onClick={() => setStepIdx(stepIdx + 1)}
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

interface StepProps {
  step: StepId;
  draft: BuildDraft;
  update: (patch: Partial<BuildDraft>) => void;
  db: AppState;
  blocks: Block[];
}

function StepBody(props: StepProps) {
  switch (props.step) {
    case 'block': return <BlockStep {...props} />;
    case 'people': return <PeopleStep {...props} />;
    case 'confirm': return <ConfirmStep {...props} />;
  }
}

function toggled(list: string[], id: string): string[] {
  return list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
}

function BlockStep({ draft, update, db, blocks }: StepProps) {
  return (
    <>
      <div className="form-grid">
        <label>
          Schedule block
          <select
            value={draft.blockIndex ?? ''}
            onChange={(e) => update({ blockIndex: e.target.value === '' ? null : Number(e.target.value) })}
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
      </div>
      <fieldset className="build-fieldset">
        <legend>Included shift types</legend>
        {db.shiftTypes.length === 0 && <p className="muted small">No shift types yet — add one under Shift Types.</p>}
        <div className="include-list">
          {db.shiftTypes.map((s) => (
            <label key={s.id} className="include-item">
              <input
                type="checkbox"
                checked={draft.shiftTypeIds.includes(s.id)}
                onChange={() => update({ shiftTypeIds: toggled(draft.shiftTypeIds, s.id) })}
              />
              {shiftLabel(s)}
            </label>
          ))}
        </div>
      </fieldset>
    </>
  );
}

function PeopleStep({ draft, update, db, blocks }: StepProps) {
  const block = blocks.find((b) => b.index === draft.blockIndex);
  return (
    <fieldset className="build-fieldset">
      <legend>Who can be scheduled in this block</legend>
      <div className="build-people">
        {db.users.map((u) => (
          <div key={u.id} className="build-person">
            <label className="include-item">
              <input
                type="checkbox"
                checked={!!draft.people[u.id]?.included}
                onChange={() => update({
                  people: { ...draft.people, [u.id]: { ...draft.people[u.id], included: !draft.people[u.id]?.included } },
                })}
              />
              <span className="dot" style={{ background: safeBg(u.color) }} /> {u.name}
            </label>
            {block && <AwayChips away={awayInBlock(db, u.id, block, draft.shiftTypeIds)} />}
          </div>
        ))}
      </div>
    </fieldset>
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

function ConfirmStep({ draft, db, blocks }: StepProps) {
  const block = blocks.find((b) => b.index === draft.blockIndex);
  const types = db.shiftTypes.filter((s) => draft.shiftTypeIds.includes(s.id));
  const leftOutTypes = db.shiftTypes.filter((s) => !draft.shiftTypeIds.includes(s.id));
  const ids = includedUserIds(draft);
  const people = db.users.filter((u) => ids.includes(u.id));
  const leftOutPeople = db.users.filter((u) => !ids.includes(u.id));
  const awayAll = block ? people.filter((u) => awayInBlock(db, u.id, block, draft.shiftTypeIds).entireBlock) : [];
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
        {leftOutPeople.length > 0 && (
          <div className="muted small">Left out: {leftOutPeople.map((u) => u.name).join(', ')}</div>
        )}
      </dd>
    </dl>
  );
}
