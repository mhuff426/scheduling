// What an agent pass may be started with (#124): the model and the three
// limits, and the run instructions (#125). Shared so the Build modal offers the same choices and defaults the
// server accepts; the modal always starts from these defaults, never from
// the last run's values.
import type { AgentLimits, AgentModel } from './types.js';

export const AGENT_MODELS: { id: AgentModel; label: string }[] = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
];
export const DEFAULT_AGENT_MODEL: AgentModel = 'claude-opus-5-5';

export const AGENT_LIMITS: Record<keyof AgentLimits, { label: string; min: number; max: number; default: number }> = {
  moves: { label: 'Moves', min: 1, max: 1000, default: 300 },
  turns: { label: 'Agent turns', min: 1, max: 100, default: 40 },
  minutes: { label: 'Minutes', min: 1, max: 30, default: 15 },
};
export const DEFAULT_AGENT_LIMITS: AgentLimits = {
  moves: AGENT_LIMITS.moves.default,
  turns: AGENT_LIMITS.turns.default,
  minutes: AGENT_LIMITS.minutes.default,
};

/** Why an agent pass can't be started or offered: no Anthropic API key is set. */
export const NO_ANTHROPIC_KEY = 'Set an Anthropic API key on the Admin screen';

/** Run instructions (GLOSSARY.md): for one run only, never screened, at most this long once trimmed. */
export const RUN_INSTRUCTIONS_MAX = 2000;

export const runInstructionsTooLong = (length: number) =>
  `Run instructions can be at most ${RUN_INSTRUCTIONS_MAX.toLocaleString('en-US')} characters ` +
  `(these have ${length.toLocaleString('en-US')}).`;

/** The preview's warning for a name in the run instructions that wasn't swapped for an id. */
export const couldntMatchName = (name: string) => `Couldn't match a name: '${name}'`;

export interface AgentSettings {
  model: AgentModel;
  limits: AgentLimits;
  // Run instructions as the admin wrote them (trimmed); '' for none.
  runInstructions: string;
}

/** The settings as sent with a start: unchecked, any part may be left out. */
export type AgentSettingsInput = { [K in keyof AgentSettings]?: unknown };

/** The settings off the wire: left-out parts take the defaults; else what's wrong, in words. */
export function parseAgentSettings(input: AgentSettingsInput): { ok: true; value: AgentSettings } | { ok: false; message: string } {
  const model = input.model ?? DEFAULT_AGENT_MODEL;
  const known = AGENT_MODELS.find((m) => m.id === model);
  if (!known) return { ok: false, message: `The agent pass runs on ${AGENT_MODELS.map((m) => m.label).join(' or ')}.` };
  const given = (input.limits ?? {}) as Record<string, unknown>;
  if (typeof given !== 'object' || given === null) return { ok: false, message: 'The limits are missing.' };
  const limits = { ...DEFAULT_AGENT_LIMITS };
  for (const key of Object.keys(AGENT_LIMITS) as (keyof AgentLimits)[]) {
    const { label, min, max } = AGENT_LIMITS[key];
    const v = given[key] ?? DEFAULT_AGENT_LIMITS[key];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max)
      return { ok: false, message: `${label} must be a whole number from ${min} to ${max}.` };
    limits[key] = v;
  }
  const written = input.runInstructions ?? '';
  if (typeof written !== 'string') return { ok: false, message: 'Run instructions must be text.' };
  const runInstructions = written.trim();
  if (runInstructions.length > RUN_INSTRUCTIONS_MAX) return { ok: false, message: runInstructionsTooLong(runInstructions.length) };
  return { ok: true, value: { model: known.id, limits, runInstructions } };
}
