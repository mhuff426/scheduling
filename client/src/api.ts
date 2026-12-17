import type { AgentRunLog, AgentRunPreview, PreferenceNoteReview, Slot } from '../../shared/types.js';
import { noteVersion } from './versions';
import { withConfirmedWarnings } from './confirmWarnings';

async function request(method: string, url: string, body?: any): Promise<any> {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // On 401 (except for the me endpoint which handles it itself), signal the
    // app to flip to the logged-out state.
    if (res.status === 401 && !url.includes('/api/auth/me')) {
      window.dispatchEvent(new CustomEvent('auth:required'));
    }
    // The error carries the server's `code` and body (e.g. the eligibility
    // warnings of a refusal that needs confirming).
    throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { code: data.code, data });
  }
  return data;
}

// A POST the server may refuse until the person confirms its eligibility
// warnings: asks them, then resends with the warnings they confirmed.
const confirmablePost = (url: string, body: any) =>
  withConfirmedWarnings((confirmedWarnings) => request('POST', url, { ...body, confirmedWarnings }));

export const api = {
  getState: () => request('GET', '/api/state'),
  addUser: (u: any) => request('POST', '/api/users', u),
  updateUser: (id: string, u: any) =>
    request('PUT', `/api/users/${id}`, u).then((r) => { noteVersion('users', id, r.version); return r; }),
  reviewPreferenceNote: (id: string, decision: PreferenceNoteReview, text: string) =>
    request('PUT', `/api/users/${id}/preference-note/review`, { decision, text }),
  deleteUser: (id: string) => request('DELETE', `/api/users/${id}`),
  addShiftType: (s: any) => request('POST', '/api/shift-types', s),
  updateShiftType: (id: string, s: any) =>
    request('PUT', `/api/shift-types/${id}`, s).then((r) => { noteVersion('shiftTypes', id, r.version); return r; }),
  deleteShiftType: (id: string) => request('DELETE', `/api/shift-types/${id}`),
  retireShiftType: (id: string) => request('POST', `/api/shift-types/${id}/retire`),
  addOutsideShiftType: (o: any) => request('POST', '/api/outside-shift-types', o),
  updateOutsideShiftType: (id: string, o: any) =>
    request('PUT', `/api/outside-shift-types/${id}`, o).then((r) => { noteVersion('outsideShiftTypes', id, r.version); return r; }),
  deleteOutsideShiftType: (id: string) => request('DELETE', `/api/outside-shift-types/${id}`),
  updateSettings: (s: any) =>
    request('PUT', '/api/settings', s).then((r) => { noteVersion('settings', 'settings', r.version); return r; }),
  addTimeOff: (t: any) => request('POST', '/api/timeoff', t),
  deleteTimeOff: (id: string) => request('DELETE', `/api/timeoff/${id}`),
  // Outside shifts: userId only when an admin records one for someone else;
  // rebuildingScheduleId in a Rebuild, where a clash with only that schedule
  // comes back held (not saved).
  addOutsideShift: (o: { userId?: string; date: string; outsideShiftTypeId: string; rebuildingScheduleId?: string }) =>
    request('POST', '/api/outside-shifts', o),
  deleteOutsideShift: (id: string) => request('DELETE', `/api/outside-shifts/${id}`),
  addRole: (r: any) => request('POST', '/api/roles', r),
  updateRole: (id: string, r: any) =>
    request('PUT', `/api/roles/${id}`, r).then((x) => { noteVersion('roles', id, x.version); return x; }),
  deleteRole: (id: string) => request('DELETE', `/api/roles/${id}`),
  addAwayTime: (a: any) => request('POST', '/api/awaytime', a),
  updateAwayTime: (id: string, a: any) =>
    request('PUT', `/api/awaytime/${id}`, a).then((r) => { noteVersion('awayTime', id, r.version); return r; }),
  deleteAwayTime: (id: string) => request('DELETE', `/api/awaytime/${id}`),
  addHoliday: (h: any) => request('POST', '/api/holidays', h),
  updateHoliday: (id: string, h: any) =>
    request('PUT', `/api/holidays/${id}`, h).then((r) => { noteVersion('holidays', id, r.version); return r; }),
  deleteHoliday: (id: string) => request('DELETE', `/api/holidays/${id}`),
  createSchedule: (s: any) => request('POST', '/api/schedules', s),
  rebuildSchedule: (id: string, body: any) => request('POST', `/api/schedules/${id}/rebuild`, body),
  reassign: (scheduleId: string, move: any) => confirmablePost(`/api/schedules/${scheduleId}/reassign`, move),
  createTrade: (t: any) => confirmablePost('/api/trades', t),
  respondTrade: (id: string, body: any) => confirmablePost(`/api/trades/${id}/respond`, body),
  withdrawResponse: (id: string, body: any) => request('POST', `/api/trades/${id}/withdraw`, body),
  acceptTrade: (id: string, body: any) => confirmablePost(`/api/trades/${id}/accept`, body),
  rejectTrade: (id: string, body: any) => request('POST', `/api/trades/${id}/reject`, body),
  claimTrade: (id: string, body: any) => confirmablePost(`/api/trades/${id}/claim`, body),
  cancelTrade: (id: string, body: any) => request('POST', `/api/trades/${id}/cancel`, body),
  // Auth
  me: () => request('GET', '/api/auth/me').catch(() => null),
  login: (email: string, password: string) => request('POST', '/api/auth/login', { email, password }),
  registerAccount: (body: { token?: string; email?: string; password: string }) =>
    request('POST', '/api/auth/register', body),
  logout: () => request('POST', '/api/auth/logout'),
  resendInvite: (id: string) => request('POST', `/api/users/${id}/resend-invite`),
  impersonate: (userId: string) => request('POST', '/api/dev/impersonate', { userId }),
  // Per-tab reads plus the two cross-tab resources (their own endpoints so
  // they can become SSE streams later without touching the tab payloads).
  getTab: (tab: string) => request('GET', `/api/tabs/${encodeURIComponent(tab)}`),
  getUsers: () => request('GET', '/api/users'),
  getNotifications: () => request('GET', '/api/notifications'),
  markNotificationsRead: () => request('PUT', '/api/notifications/read', {}),
  dismissNotification: (id: string) =>
    request('PUT', `/api/notifications/${id}/dismiss`, {}),
  dismissAllNotifications: () => request('PUT', '/api/notifications/dismiss', {}),
  electExtra: (scheduleId: string, body: any) => request('PUT', `/api/schedules/${scheduleId}/extra-election`, body),
  tradeOptions: (scheduleId: string, userId: string) =>
    request('GET', `/api/schedules/${scheduleId}/trade-options?userId=${encodeURIComponent(userId)}`),
  swapPartners: (scheduleId: string, userId: string, slot: Slot) =>
    request(
      'GET',
      `/api/schedules/${scheduleId}/swap-partners?userId=${encodeURIComponent(userId)}` +
        `&date=${encodeURIComponent(slot.date)}&shiftTypeId=${encodeURIComponent(slot.shiftTypeId)}`
    ),
  deleteSchedule: (id: string) => request('DELETE', `/api/schedules/${id}`),
  // The agent pass (ADR 0007): start a run on a Build or a Rebuild, poll the runs, then
  // save the agent version or the generator draft, or discard.
  startAgentPass: (body: any): Promise<AgentRunPreview> => request('POST', '/api/agent-runs', body),
  startRebuildAgentPass: (id: string, body: any): Promise<AgentRunPreview> => request('POST', `/api/schedules/${id}/agent-runs`, body),
  agentRuns: (): Promise<AgentRunPreview[]> => request('GET', '/api/agent-runs'),
  saveAgentVersion: (id: string) => request('POST', `/api/agent-runs/${id}/save-agent-version`, {}),
  saveGeneratorDraft: (id: string) => request('POST', `/api/agent-runs/${id}/save-draft`, {}),
  discardAgentRun: (id: string) => request('DELETE', `/api/agent-runs/${id}`),
  // Every log; a schedule's (with its block's unsaved runs'); or a block's unsaved runs' only.
  agentRunLogs: (of: { scheduleId?: string; startDate?: string } = {}): Promise<AgentRunLog[]> =>
    request('GET', `/api/agent-run-logs?${new URLSearchParams(of as Record<string, string>)}`),
  // The Anthropic API key: write-only, so each call returns only its status.
  anthropicKeyStatus: () => request('GET', '/api/anthropic-key'),
  saveAnthropicKey: (key: string) => request('PUT', '/api/anthropic-key', { key }),
  clearAnthropicKey: () => request('DELETE', '/api/anthropic-key'),
};
