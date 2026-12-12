import { useEffect, useState } from 'react';
import { api } from '../api';
import { prettyDate } from '../dates';
import { METRICS, describeMove } from './AgentPassPreview';
import type { AgentRunLog, AppState } from '../../../shared/types.js';

// The agent pass run logs (#128), for schedule builders only. For a schedule:
// the runs whose result it saved, and the runs on its block that were
// discarded or failed. For a block with no saved schedule (`scheduleId` left
// out): its discarded and failed runs. Read from GET /api/agent-run-logs
// (employees get 403; the logs never ride on /api/state or a tab).

/** The schedule, or the block where none was saved, whose logs to show. */
export interface LogsOf {
  startDate: string;
  endDate: string;
  scheduleId?: string;
}

interface Props {
  db: AppState;
  of: LogsOf;
  onClose: () => void;
}

const OUTCOMES: Record<AgentRunLog['outcome'], string> = {
  'saved agent version': 'Saved the agent version',
  'saved draft': 'Saved the generator draft',
  discarded: 'Discarded',
  failed: 'Failed, then discarded',
};

const when = (iso: string) => new Date(iso).toLocaleString();

export default function AgentRunLogs({ db, of, onClose }: Props) {
  const [logs, setLogs] = useState<AgentRunLog[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api.agentRunLogs(of.scheduleId ? { scheduleId: of.scheduleId } : { startDate: of.startDate })
      .then(setLogs, (e) => setError((e as Error).message));
  }, [of.scheduleId, of.startDate]);
  const person = (id: string) => db.users.find((u) => u.id === id)?.name ?? 'Former employee';

  return (
    <div className="modal-backdrop">
      <div
        className="card modal build-modal wide" role="dialog" aria-modal="true" aria-labelledby="agent-run-logs-title"
        data-testid="agent-run-logs" onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}
      >
        <div className="build-head">
          <h2 id="agent-run-logs-title">Agent pass logs</h2>
          <button type="button" className="btn ghost sm" aria-label="Close" onClick={onClose}>✕</button>
        </div>
        <p>{prettyDate(of.startDate)} → {prettyDate(of.endDate)}{!of.scheduleId && <span className="muted small"> · no schedule saved</span>}</p>
        {error && <p className="build-error" role="alert">{error}</p>}
        {logs && logs.length === 0 && <p className="muted small">No agent pass has run on this block.</p>}
        {logs?.map((log) => (
          <details key={log.id} className="agent-run-log" data-testid="agent-run-log" data-outcome={log.outcome}>
            <summary>
              <strong>{OUTCOMES[log.outcome]}</strong>
              <span className="muted small"> · decided by {person(log.decidedBy)}, {when(log.decidedAt)}</span>
            </summary>
            <ul className="small">
              <li>Started by {person(log.startedBy)}, {when(log.startedAt)}</li>
              <li>Model: {log.model}</li>
              <li>Limits: {log.limits.moves} moves, {log.limits.turns} turns, {log.limits.minutes} minutes</li>
              <li>Tokens: {log.tokens.input} in, {log.tokens.output} out, {log.tokens.cacheRead} cache read, {log.tokens.cacheWrite} cache write</li>
              {log.error && <li data-testid="agent-run-log-error">Stopped early: {log.error}</li>}
            </ul>
            <h4>Run instructions</h4>
            {log.runInstructions
              ? <p className="small" data-testid="agent-run-log-instructions" style={{ whiteSpace: 'pre-wrap' }}>{log.runInstructions}</p>
              : <p className="muted small">None.</p>}

            <h4>Final comparison</h4>
            <table className="agent-compare">
              <thead><tr><th></th><th>Generator draft</th><th>Agent version</th></tr></thead>
              <tbody>
                {METRICS.map(({ key, label, value }) => (
                  <tr key={key} data-metric={key}>
                    <th scope="row">{label}</th>
                    <td>{value(log.comparison.draft)}</td>
                    <td>{value(log.comparison.agentVersion)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {log.comparison.brokenLimits.length > 0 && (
              <ul className="small">{log.comparison.brokenLimits.map((m) => <li key={m}>{m}</li>)}</ul>
            )}

            <h4>Moves ({log.moves.length})</h4>
            {log.moves.length === 0 ? <p className="muted small">None.</p> : (
              <ul className="small" data-testid="agent-run-log-moves">
                {log.moves.map((m, i) => <li key={i}><strong>{describeMove(db, m.move)}</strong> — {m.reason}</li>)}
              </ul>
            )}
            <h4>Blocked moves ({log.rejected.length})</h4>
            {log.rejected.length === 0 ? <p className="muted small">None.</p> : (
              <ul className="small" data-testid="agent-run-log-rejected">
                {log.rejected.map((m, i) => (
                  <li key={i}><strong>{describeMove(db, m.move)}</strong> — {m.reason} <em>Blocked: {m.blockingReason}</em></li>
                ))}
              </ul>
            )}
          </details>
        ))}
      </div>
    </div>
  );
}
