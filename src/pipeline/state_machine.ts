import { OwnerRecord } from '../registries';

export type PipelineStage =
  | 'new'
  | 'researched'
  | 'outreach_pending'
  | 'contacted'
  | 'in_conversation'
  | 'call_booked'
  | 'pilot_proposed'
  | 'pilot_approved'
  | 'pilot_ordered'
  | 'review_proposed'
  | 'review_approved'
  | 'review_submitted'
  | 'declined'
  | 'opted_out'
  | 'handed_to_owner';

const TERMINAL_STAGES = new Set<PipelineStage>(['opted_out', 'declined']);

const ALLOWED_TRANSITIONS: Record<PipelineStage, readonly PipelineStage[]> = {
  new: ['researched', 'opted_out', 'declined', 'handed_to_owner'],
  researched: ['outreach_pending', 'opted_out', 'declined', 'handed_to_owner'],
  outreach_pending: ['contacted', 'opted_out', 'declined', 'handed_to_owner'],
  contacted: ['in_conversation', 'contacted', 'opted_out', 'declined', 'handed_to_owner'],
  in_conversation: [
    'in_conversation',
    'call_booked',
    'pilot_proposed',
    'opted_out',
    'declined',
    'handed_to_owner'
  ],
  call_booked: ['pilot_proposed', 'in_conversation', 'opted_out', 'declined', 'handed_to_owner'],
  pilot_proposed: ['pilot_approved', 'in_conversation', 'opted_out', 'declined', 'handed_to_owner'],
  pilot_approved: ['pilot_ordered', 'review_submitted', 'handed_to_owner', 'opted_out', 'declined'],
  pilot_ordered: ['pilot_ordered', 'handed_to_owner', 'opted_out'],
  review_proposed: ['review_approved', 'handed_to_owner', 'opted_out', 'declined'],
  review_approved: ['review_submitted', 'handed_to_owner', 'opted_out', 'declined'],
  review_submitted: ['review_approved', 'declined', 'handed_to_owner', 'opted_out'],
  handed_to_owner: ['in_conversation', 'pilot_approved', 'declined', 'opted_out'],
  declined: ['in_conversation', 'opted_out'],
  // Rule R03: once opted out, no automatic transition out is permitted.
  opted_out: []
};

export function canTransition(from: PipelineStage, to: PipelineStage): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function assertValidTransition(from: PipelineStage, to: PipelineStage): void {
  if (!canTransition(from, to)) {
    throw new Error(
      `Invalid pipeline transition "${from}" -> "${to}"${TERMINAL_STAGES.has(from) ? ' (terminal stage)' : ''}.`
    );
  }
}

export interface GoalStatusReport {
  metric: string;
  target: number;
  actual: number;
  windowWeeks: number;
  elapsedWeeks: number;
  expectedByNow: number;
  status: 'achieved' | 'on_track' | 'at_risk';
  plainEnglishSummary: string;
}

/**
 * Evaluates owner goal progress honestly and flags plainly when the goal is at risk (Core #1).
 */
export function evaluateGoalProgress(
  owner: OwnerRecord,
  actual: number,
  elapsedWeeks: number
): GoalStatusReport {
  const { metric, target, windowWeeks } = owner.goal;
  const clampedElapsed = Math.max(0, Math.min(windowWeeks, elapsedWeeks));
  const expectedByNow = Number(((target * clampedElapsed) / windowWeeks).toFixed(2));

  let status: GoalStatusReport['status'];
  let plainEnglishSummary: string;
  if (actual >= target) {
    status = 'achieved';
    plainEnglishSummary = `Goal achieved: ${actual}/${target} ${metric} reached in ${clampedElapsed}/${windowWeeks} weeks.`;
  } else if (actual >= expectedByNow) {
    status = 'on_track';
    plainEnglishSummary = `On track: ${actual}/${target} ${metric} (expected ${expectedByNow} by week ${clampedElapsed}).`;
  } else {
    status = 'at_risk';
    plainEnglishSummary = `GOAL AT RISK: ${actual}/${target} ${metric} after ${clampedElapsed}/${windowWeeks} weeks (behind expected pace of ${expectedByNow}).`;
  }

  return {
    metric,
    target,
    actual,
    windowWeeks,
    elapsedWeeks: clampedElapsed,
    expectedByNow,
    status,
    plainEnglishSummary
  };
}
