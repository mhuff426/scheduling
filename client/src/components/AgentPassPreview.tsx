import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { prettyDate } from '../dates';
import type { AgentRunPreview, AppState, DraftMove, SeatHolder, VersionMetrics } from '../../../shared/types.js';
import type { Act } from '../App';

// The agent pass's runs (ADR 0007), polled while any is running. Owned by the
// Generate Schedule card: its list shows "Agent pass running" per block and
// opens the preview.
const POLL_MS = 1000;

export function useAgentRuns(): { runs: AgentRunPreview[]; refresh: () => Promise<void> } {
  const [runs, setRuns] = useState<AgentRunPreview[]>([]);
  const refresh = useCallback(async () => {
    try { setRuns(await api.agentRuns()); } catch { /* the next poll retries */ }
  }, []);
  useEffect(() => { refresh(); }, [refresh]);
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

interface Props {
  db: AppState;
  act: Act;
  run: AgentRunPreview;
  refresh: () => Promise<void>;
  onClose: () => void;
}

// The figures each side shows, in order (#126 adds more rows).
const METRICS: { key: keyof VersionMetrics; label: string }[] = [
  { key: 'openShifts', label: 'Open shifts' },
  { key: 'vacationCharges', label: 'Vacation charges' },
  { key: 'uncoveredShortfall', label: 'Uncovered shortfall' },
];

// The agent pass's progress and preview, as a modal that can be closed at
// any time (the run goes on; the Generate Schedule card lists it). Once the
// agent stops: the draft and the agent version side by side, the moves with
// the agent's reasons, and the three choices.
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

        <table className="agent-compare" data-testid="agent-pass-compare">
          <thead><tr><th></th><th>Generator draft</th><th>Agent version</th></tr></thead>
          <tbody>
            {METRICS.map(({ key, label }) => (
              <tr key={key} data-metric={key}>
                <th scope="row">{label}</th>
                <td>{run.draft[key]}</td>
                <td>{run.agentVersion[key]}</td>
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
          <ul className="agent-moves" data-testid="agent-pass-moves">
            {run.moves.map((m, i) => (
              <li key={i}><strong>{describeMove(db, m.move)}</strong> — {m.reason}</li>
            ))}
          </ul>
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

function describeMove(db: AppState, move: DraftMove): string {
  const person = (id: string) => db.users.find((u) => u.id === id)?.name ?? 'Someone';
  const holder = (h: SeatHolder) => (h.kind === 'person' ? person(h.userId) : h.kind === 'open' ? 'open' : 'contractor');
  const shift = (shiftTypeId: string, date: string) =>
    `${db.shiftTypes.find((s) => s.id === shiftTypeId)?.name ?? 'Shift'} on ${prettyDate(date)}`;
  if (move.kind === 'reassign') return `${shift(move.shiftTypeId, move.date)}: ${holder(move.from)} → ${holder(move.to)}`;
  return `${person(move.first.userId)}'s ${shift(move.first.shiftTypeId, move.first.date)} ⇄ ${person(move.second.userId)}'s ${shift(move.second.shiftTypeId, move.second.date)}`;
}
