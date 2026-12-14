import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { prettyDate } from '../dates';
import { isInUse, retiredLeftOut } from '../../../shared/shiftTypeLifecycle.js';
import type { AgentMove, AgentRunPreview, AppState, DaysOffHonoured, DraftMove, SeatHolder, ShiftType, VersionMetrics } from '../../../shared/types.js';
import type { Act } from '../App';

// The agent pass's runs (ADR 0007), polled while any is running. The
// Generate Schedule card lists them per block and opens the preview; the
// Schedule tab's schedules view shows each block's state (AgentRunsNotice).
const POLL_MS = 1000;

// Also refetched when the data shows another shift type retired, so a
// pending run that included it says so (retiredRunNote).
export function useAgentRuns(shiftTypes: ShiftType[]): { runs: AgentRunPreview[]; refresh: () => Promise<void> } {
  const [runs, setRuns] = useState<AgentRunPreview[]>([]);
  const refresh = useCallback(async () => {
    try { setRuns(await api.agentRuns()); } catch { /* the next poll retries */ }
  }, []);
  const retired = shiftTypes.filter((s) => !isInUse(s)).map((s) => s.id).join();
  useEffect(() => { refresh(); }, [refresh, retired]);
  const running = runs.some((r) => r.status === 'running');
  useEffect(() => {
    if (!running) return;
    const t = setInterval(refresh, POLL_MS);
    return () => clearInterval(t);
  }, [running, refresh]);
  return { runs, refresh };
}

/** How the list names a run's state. */
export const runStateLabel = (r: AgentRunPreview) =>
  r.status === 'running' ? 'Agent pass running' : r.status === 'failed' ? 'Agent pass failed — review' : 'Agent pass ready to review';

/**
 * The note for a pending run that included shift types retired since it
 * started (ADR 0009): its draft can't be saved, and running the pass again
 * leaves them out. '' when there are none.
 */
export const retiredRunNote = (r: AgentRunPreview) =>
  r.retiredShiftTypes ? `${retiredLeftOut(r.retiredShiftTypes)} — discard and run again` : '';

/**
 * For schedule builders on the schedules view: each block with an agent pass
 * pending and its state ("Agent pass running" and so on). Render it only for
 * schedule builders: employees can't read the runs.
 */
export function AgentRunsNotice({ shiftTypes }: { shiftTypes: ShiftType[] }) {
  const { runs } = useAgentRuns(shiftTypes);
  if (runs.length === 0) return null;
  return (
    <ul className="agent-runs-notice muted small" data-testid="schedules-agent-runs">
      {runs.map((r) => (
        <li key={r.id} data-agent-run={r.startDate}>
          {prettyDate(r.startDate)} → {prettyDate(r.endDate)} · <span data-testid="agent-run-state">{runStateLabel(r)}</span>
          {retiredRunNote(r) && <> · <span data-testid="agent-run-retired">{retiredRunNote(r)}</span></>}
          {' '}<span>(review it on Admin → Generate Schedule)</span>
        </li>
      ))}
    </ul>
  );
}

interface Props {
  db: AppState;
  act: Act;
  run: AgentRunPreview;
  refresh: () => Promise<void>;
  onClose: () => void;
}

// The figures each side shows, in order (VersionMetrics, worked out from the
// generator's own figures on the server).
const honoured = ({ honoured: n, of }: DaysOffHonoured) => `${n} of ${of}`;
export const METRICS: { key: string; label: string; value: (m: VersionMetrics) => string | number }[] = [
  { key: 'preferredOffFull', label: 'Preferred-off days honoured (full claim)', value: (m) => honoured(m.preferredOffHonoured.full) },
  { key: 'preferredOffDemoted', label: 'Preferred-off days honoured (over the outlier cap)', value: (m) => honoured(m.preferredOffHonoured.demoted) },
  { key: 'unaffordableMustOff', label: 'Unaffordable must-off days kept off', value: (m) => honoured(m.preferredOffHonoured.unaffordableMustOff) },
  { key: 'vacationCharges', label: 'Vacation charges', value: (m) => m.vacationCharges },
  { key: 'uncoveredShortfall', label: 'Uncovered shortfall', value: (m) => m.uncoveredShortfall },
  { key: 'openShifts', label: 'Open shifts', value: (m) => m.openShifts },
  { key: 'overnightTargetDistance', label: 'Distance from overnight targets (shifts)', value: (m) => m.overnightTargetDistance },
  { key: 'runSwitches', label: 'Shift-type switches within runs', value: (m) => m.runSwitches },
  { key: 'holidaySpread', label: 'Holidays worked this year (fewest–most)', value: (m) => `${m.holidaySpread.fewest}–${m.holidaySpread.most}` },
];

// The people a move touches: whoever gives up or takes a seat.
function peopleIn(move: DraftMove): string[] {
  if (move.kind === 'swap') return [move.first.userId, move.second.userId];
  return [move.from, move.to].flatMap((h) => (h.kind === 'person' ? [h.userId] : []));
}

// Each person the moves affect, in roster order, with those moves in the order the agent made them.
function movesByPerson(db: AppState, moves: AgentMove[]): { userId: string; name: string; moves: AgentMove[] }[] {
  const mine = new Map<string, AgentMove[]>();
  for (const m of moves) for (const id of new Set(peopleIn(m.move))) mine.set(id, [...(mine.get(id) ?? []), m]);
  const known = db.users.filter((u) => mine.has(u.id)).map((u) => ({ userId: u.id, name: u.name, moves: mine.get(u.id)! }));
  const unknown = [...mine.keys()].filter((id) => !db.users.some((u) => u.id === id))
    .map((id) => ({ userId: id, name: 'Someone', moves: mine.get(id)! }));
  return [...known, ...unknown];
}

// The agent pass's progress and preview, as a modal that can be closed at
// any time (the run goes on; the Generate Schedule card lists it). Once the
// agent stops: the draft and the agent version side by side, the moves
// person by person with the agent's reasons, and the three choices.
export default function AgentPassPreview({ db, act, run, refresh, onClose }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const running = run.status === 'running';

  const choose = async (call: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    const ok = await act(async () => {
      try { await call(); } catch (e) { setError((e as Error).message); throw e; }
    });
    setBusy(false);
    await refresh();
    if (ok) onClose();
  };
  const discard = () => {
    if (window.confirm('Discard this agent pass? Neither the agent version nor the generator draft is saved.'))
      choose(() => api.discardAgentRun(run.id));
  };

  return (
    <div className="modal-backdrop">
      <div
        className="card modal build-modal wide" role="dialog" aria-modal="true" aria-labelledby="agent-pass-title"
        data-testid="agent-pass" onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}
      >
        <div className="build-head">
          <h2 id="agent-pass-title">Agent pass</h2>
          <button type="button" className="btn ghost sm" aria-label="Close" onClick={onClose}>✕</button>
        </div>
        <p>
          {prettyDate(run.startDate)} → {prettyDate(run.endDate)}
          <span className="muted small" data-testid="agent-pass-status"> · {statusText(run)}</span>
        </p>
        {running && <p className="muted small">You can close this: the agent keeps working, and the Generate Schedule card shows when it's done.</p>}
        {run.error && <p className="build-error" role="status" data-testid="agent-pass-error">{run.error}</p>}
        {retiredRunNote(run) && <p className="build-notice" role="status" data-testid="agent-pass-retired">{retiredRunNote(run)}</p>}
        {run.instructionWarnings.length > 0 && (
          <div className="build-notice" role="status" data-testid="agent-pass-instruction-warnings">
            The run instructions were sent with these names as written, not as ids:
            <ul>{run.instructionWarnings.map((m) => <li key={m}>{m}</li>)}</ul>
          </div>
        )}

        <table className="agent-compare" data-testid="agent-pass-compare">
          <thead><tr><th></th><th>Generator draft</th><th>Agent version</th></tr></thead>
          <tbody>
            {METRICS.map(({ key, label, value }) => (
              <tr key={key} data-metric={key}>
                <th scope="row">{label}</th>
                <td>{value(run.draft)}</td>
                <td>{value(run.agentVersion)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {run.brokenLimits.length > 0 && (
          <div className="build-notice" role="status" data-testid="agent-pass-broken">
            The agent version is worse than the draft, so only the draft can be saved:
            <ul>{run.brokenLimits.map((m) => <li key={m}>{m}</li>)}</ul>
          </div>
        )}

        <h3>Moves ({run.moves.length})</h3>
        {run.moves.length === 0 ? <p className="muted small">No moves{running ? ' yet' : ''}.</p> : (
          <div className="agent-moves" data-testid="agent-pass-moves">
            {movesByPerson(db, run.moves).map((p) => (
              <section key={p.userId} data-testid="agent-pass-person" data-person={p.userId}>
                <h4>{p.name} <span className="muted small">· {p.moves.length} move{p.moves.length === 1 ? '' : 's'}</span></h4>
                <ul>
                  {p.moves.map((m, i) => (
                    <li key={i}><strong>{describeMove(db, m.move)}</strong> — {m.reason}</li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}
        {run.rejected.length > 0 && (
          <p className="muted small" data-testid="agent-pass-rejected">
            {run.rejected.length} proposed move{run.rejected.length === 1 ? ' was' : 's were'} blocked by the rules and not applied.
          </p>
        )}

        {error && <p className="build-error" role="alert">{error}</p>}
        <div className="build-foot">
          <button type="button" className="btn danger ghost" disabled={busy} onClick={discard}>Discard</button>
          <span className="build-foot-nav">
            <button type="button" className="btn" disabled={busy} onClick={() => choose(() => api.saveGeneratorDraft(run.id))}>
              Save generator draft
            </button>
            {run.canSaveAgentVersion && (
              <button type="button" className="btn primary" disabled={busy} onClick={() => choose(() => api.saveAgentVersion(run.id))}>
                Save agent version
              </button>
            )}
          </span>
        </div>
      </div>
    </div>
  );
}

function statusText(run: AgentRunPreview): string {
  if (run.status === 'running') return `Agent pass running… ${run.moves.length} move${run.moves.length === 1 ? '' : 's'} so far`;
  if (run.status === 'failed') return 'The agent pass stopped early';
  return 'The agent pass finished';
}

export function describeMove(db: AppState, move: DraftMove): string {
  const person = (id: string) => db.users.find((u) => u.id === id)?.name ?? 'Someone';
  const holder = (h: SeatHolder) => (h.kind === 'person' ? person(h.userId) : h.kind === 'open' ? 'open' : 'contractor');
  const shift = (shiftTypeId: string, date: string) =>
    `${db.shiftTypes.find((s) => s.id === shiftTypeId)?.name ?? 'Shift'} on ${prettyDate(date)}`;
  if (move.kind === 'reassign') return `${shift(move.shiftTypeId, move.date)}: ${holder(move.from)} → ${holder(move.to)}`;
  return `${person(move.first.userId)}'s ${shift(move.first.shiftTypeId, move.first.date)} ⇄ ${person(move.second.userId)}'s ${shift(move.second.shiftTypeId, move.second.date)}`;
}
