// The Claude agent (#124 builds it): the agent pass's tool-use loop on the
// stored key, implementing SchedulingAgent (./agent.ts) as the scripted
// agent does. Until then a run outside the test hooks stops at once, as
// failed, and the generator draft can still be saved.
import type Anthropic from '@anthropic-ai/sdk';
import { AgentStopped, type SchedulingAgent } from './agent.js';

export function claudeAgent(_client: Anthropic): SchedulingAgent {
  return {
    run: async () => {
      throw new AgentStopped("The Claude agent pass isn't available yet. The generator draft can still be saved.");
    },
  };
}
