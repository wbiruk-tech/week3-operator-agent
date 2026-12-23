import crypto from 'node:crypto';

export interface IdempotencyKeyParts {
  namespace: string;
  actionKind: string;
  targetId: string;
  logicalId: string;
  version?: string;
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalStringify).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`).join(',')}}`;
}

/**
 * Canonical, deterministic idempotency-key derivation.
 *
 * Always produces the exact same key across retries, restarts, and different object
 * property insertion orders for the same logical business action.
 * Format: `idk:v1:<sanitized_action_kind>:<sha256_prefix_24>`
 */
export function deriveIdempotencyKey(parts: IdempotencyKeyParts): string {
  const normalized = {
    actionKind: parts.actionKind.trim().toLowerCase(),
    logicalId: parts.logicalId.trim(),
    namespace: parts.namespace.trim().toLowerCase(),
    targetId: parts.targetId.trim(),
    ...(parts.version ? { version: parts.version.trim() } : {})
  };

  const digest = crypto
    .createHash('sha256')
    .update(canonicalStringify(normalized), 'utf8')
    .digest('hex')
    .slice(0, 24);

  const safeKind = normalized.actionKind.replace(/[^a-z0-9_-]/g, '_');
  return `idk:v1:${safeKind}:${digest}`;
}

export function hashPayload(value: unknown): string {
  return crypto
    .createHash('sha256')
    .update(canonicalStringify(value), 'utf8')
    .digest('hex');
}
