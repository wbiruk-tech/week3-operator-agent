/**
 * Northstar Operator Agent — Stage 1 Foundation Entrypoint
 *
 * This file verifies configuration defaults and reports the active runtime mode.
 * Full registry loading, shared executor, policy engine, persistence, and workflow
 * orchestration will be added in Stages 2–6.
 */

import dotenv from 'dotenv';

dotenv.config({ quiet: true });

export interface RuntimeSummary {
  project: string;
  mode: 'mock' | 'openrouter';
  openRouterConfigured: boolean;
  sandboxOnly: boolean;
  nodeVersion: string;
}

export function getRuntimeSummary(): RuntimeSummary {
  const rawMode = (process.env.OPERATOR_MODE || 'mock').toLowerCase();
  const mode: 'mock' | 'openrouter' = rawMode === 'openrouter' ? 'openrouter' : 'mock';
  const apiKey = process.env.OPENROUTER_API_KEY?.trim() || '';
  const openRouterConfigured = apiKey.length > 0 && apiKey !== 'your-openrouter-api-key-here';

  return {
    project: 'northstar-operator-agent',
    mode,
    openRouterConfigured,
    sandboxOnly: true,
    nodeVersion: process.version
  };
}

if (require.main === module) {
  const summary = getRuntimeSummary();
  console.log(JSON.stringify(summary, null, 2));
}
