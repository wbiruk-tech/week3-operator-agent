import fs from 'node:fs';
import path from 'node:path';
import { ZodType } from 'zod';
import {
  OwnerRecord,
  OwnerRecordSchema,
  PolicyTier,
  ProductClaim,
  ProductRecord,
  ProductRecordSchema,
  RawAgentRecord,
  RawAgentRecordSchema,
  ResolvedAgentRecord,
  ResolvedAgentRecordSchema,
  ToolPermission
} from './schemas';

export class RegistryValidationError extends Error {
  constructor(message: string, public readonly sourcePath?: string) {
    super(sourcePath ? `${message} (${sourcePath})` : message);
    this.name = 'RegistryValidationError';
  }
}

export interface LoadRegistryOptions {
  /**
   * Optional map from productId -> local repo root directory.
   * When supplied, every non-empty evidenceRef cited in product claims/objections
   * is checked to exist on disk.
   */
  evidenceBaseDirs?: Record<string, string>;
}

export interface RegistryBundle {
  owners: Map<string, OwnerRecord>;
  products: Map<string, ProductRecord>;
  /** All concrete (non-abstract) resolved agents keyed by id. */
  agents: Map<string, ResolvedAgentRecord>;
  /** Raw agent definitions (including abstract bases) keyed by id. */
  rawAgents: Map<string, RawAgentRecord>;
}

const POLICY_STRICTNESS: Record<PolicyTier, number> = {
  act: 0,
  act_and_notify: 1,
  wait_for_owner: 2,
  never: 3
};

function readJsonDirectory<T>(dirPath: string, schema: ZodType<T>): Array<{ data: T; filePath: string }> {
  if (!fs.existsSync(dirPath)) {
    throw new RegistryValidationError(`Registry directory does not exist: ${dirPath}`, dirPath);
  }
  const files = fs
    .readdirSync(dirPath)
    .filter((f) => f.endsWith('.json'))
    .sort();

  const results: Array<{ data: T; filePath: string }> = [];
  for (const file of files) {
    const filePath = path.join(dirPath, file);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (err) {
      throw new RegistryValidationError(
        `Invalid JSON in registry file: ${err instanceof Error ? err.message : String(err)}`,
        filePath
      );
    }
    const parsed = schema.safeParse(parsedJson);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
        .join('; ');
      throw new RegistryValidationError(`Schema validation failed: ${issues}`, filePath);
    }
    results.push({ data: parsed.data, filePath });
  }
  return results;
}

function uniqueStrings(...groups: Array<readonly string[] | undefined>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    if (!group) continue;
    for (const item of group) {
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return out;
}

function mergeTools(
  parentTools: ToolPermission[],
  childTools: ToolPermission[] | undefined,
  childId: string,
  childPath: string
): ToolPermission[] {
  if (!childTools) return parentTools.map((t) => ({ ...t }));

  const merged = new Map<string, ToolPermission>();
  for (const t of parentTools) {
    merged.set(t.name, { ...t });
  }

  for (const override of childTools) {
    const existing = merged.get(override.name);
    if (existing) {
      const parentLocked = existing.locked || existing.policyTier === 'never';
      if (parentLocked && POLICY_STRICTNESS[override.policyTier] < POLICY_STRICTNESS[existing.policyTier]) {
        throw new RegistryValidationError(
          `Agent "${childId}" cannot weaken locked tool "${override.name}" from "${existing.policyTier}" to "${override.policyTier}"`,
          childPath
        );
      }
      merged.set(override.name, {
        ...override,
        locked: existing.locked || override.locked
      });
    } else {
      merged.set(override.name, { ...override });
    }
  }
  return Array.from(merged.values());
}

function resolveAgentMerged(
  id: string,
  rawMap: Map<string, { data: RawAgentRecord; filePath: string }>,
  cache: Map<string, Record<string, unknown>>,
  visiting: Set<string>
): Record<string, unknown> {
  const cached = cache.get(id);
  if (cached) return cached;

  const entry = rawMap.get(id);
  if (!entry) {
    throw new RegistryValidationError(`Referenced parent agent "${id}" does not exist`);
  }
  if (visiting.has(id)) {
    throw new RegistryValidationError(`Circular agent inheritance detected involving "${id}"`, entry.filePath);
  }

  visiting.add(id);
  const raw = entry.data;
  const parent = raw.extends
    ? (resolveAgentMerged(raw.extends, rawMap, cache, visiting) as Partial<ResolvedAgentRecord>)
    : undefined;
  visiting.delete(id);

  const mergedSafety = uniqueStrings(parent?.immutableSafetyRules, raw.immutableSafetyRules);
  const candidate: Record<string, unknown> = {
    schemaVersion: raw.schemaVersion,
    id: raw.id,
    version: raw.version,
    name: raw.name,
    abstract: raw.abstract,
    ...(raw.extends ? { extends: raw.extends } : {}),
    ...(raw.role ?? parent?.role ? { role: raw.role ?? parent?.role } : {}),
    ...(raw.goal ?? parent?.goal ? { goal: raw.goal ?? parent?.goal } : {}),
    ...(raw.instructions ?? parent?.instructions
      ? { instructions: raw.instructions ?? parent?.instructions }
      : {}),
    modelConfig: {
      ...(parent?.modelConfig ?? {}),
      ...(raw.modelConfig ?? {})
    },
    allowedTools: mergeTools(parent?.allowedTools ?? [], raw.allowedTools, raw.id, entry.filePath),
    approvalRequirements: uniqueStrings(parent?.approvalRequirements, raw.approvalRequirements),
    immutableSafetyRules: mergedSafety,
    contextRecipe: {
      ...(parent?.contextRecipe ?? {}),
      ...(raw.contextRecipe ?? {}),
      includeSources: raw.contextRecipe?.includeSources ?? parent?.contextRecipe?.includeSources,
      excludeSources: uniqueStrings(parent?.contextRecipe?.excludeSources, raw.contextRecipe?.excludeSources),
      protectedKeys: uniqueStrings(parent?.contextRecipe?.protectedKeys, raw.contextRecipe?.protectedKeys)
    },
    ...(raw.memoryScopes ?? parent?.memoryScopes
      ? { memoryScopes: raw.memoryScopes ?? parent?.memoryScopes }
      : {}),
    triggers: raw.triggers ?? parent?.triggers ?? [],
    skills: uniqueStrings(parent?.skills, raw.skills),
    evalCases: uniqueStrings(parent?.evalCases, raw.evalCases),
    enabled: raw.enabled ?? parent?.enabled ?? true,
    lineage: raw.lineage
  };

  cache.set(id, candidate);
  return candidate;
}

function resolveConcreteAgent(
  id: string,
  rawMap: Map<string, { data: RawAgentRecord; filePath: string }>,
  mergedCache: Map<string, Record<string, unknown>>
): ResolvedAgentRecord {
  const entry = rawMap.get(id);
  const candidate = resolveAgentMerged(id, rawMap, mergedCache, new Set());
  const parsed = ResolvedAgentRecordSchema.safeParse(candidate);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
      .join('; ');
    throw new RegistryValidationError(
      `Resolved agent "${id}" failed validation: ${issues}`,
      entry?.filePath
    );
  }
  return parsed.data;
}

export function loadOwnerRegistry(ownersDir: string): Map<string, OwnerRecord> {
  const entries = readJsonDirectory(ownersDir, OwnerRecordSchema);
  const map = new Map<string, OwnerRecord>();
  for (const { data, filePath } of entries) {
    if (map.has(data.id)) {
      throw new RegistryValidationError(`Duplicate owner id "${data.id}"`, filePath);
    }
    map.set(data.id, data);
  }
  return map;
}

export function loadProductRegistry(productsDir: string): Map<string, ProductRecord> {
  const entries = readJsonDirectory(productsDir, ProductRecordSchema);
  const map = new Map<string, ProductRecord>();
  for (const { data, filePath } of entries) {
    if (map.has(data.id)) {
      throw new RegistryValidationError(`Duplicate product id "${data.id}"`, filePath);
    }
    map.set(data.id, data);
  }
  return map;
}

export function loadAgentRegistry(agentsDir: string): {
  agents: Map<string, ResolvedAgentRecord>;
  rawAgents: Map<string, RawAgentRecord>;
} {
  const entries = readJsonDirectory(agentsDir, RawAgentRecordSchema);
  const rawWithPaths = new Map<string, { data: RawAgentRecord; filePath: string }>();
  const rawAgents = new Map<string, RawAgentRecord>();

  for (const entry of entries) {
    if (rawWithPaths.has(entry.data.id)) {
      throw new RegistryValidationError(`Duplicate agent id "${entry.data.id}"`, entry.filePath);
    }
    rawWithPaths.set(entry.data.id, entry);
    rawAgents.set(entry.data.id, entry.data);
  }

  const mergedCache = new Map<string, Record<string, unknown>>();
  const agents = new Map<string, ResolvedAgentRecord>();

  for (const [id, entry] of rawWithPaths) {
    if (entry.data.abstract) continue;
    const resolved = resolveConcreteAgent(id, rawWithPaths, mergedCache);
    agents.set(id, resolved);
  }

  return { agents, rawAgents };
}

export function loadRegistryBundle(
  registriesRootDir: string,
  options: LoadRegistryOptions = {}
): RegistryBundle {
  const owners = loadOwnerRegistry(path.join(registriesRootDir, 'owners'));
  const products = loadProductRegistry(path.join(registriesRootDir, 'products'));
  const { agents, rawAgents } = loadAgentRegistry(path.join(registriesRootDir, 'agents'));

  // Cross-reference validation: every product must reference an existing owner & concrete agents.
  for (const product of products.values()) {
    if (!owners.has(product.ownerId)) {
      throw new RegistryValidationError(
        `Product "${product.id}" references unknown ownerId "${product.ownerId}"`
      );
    }
    for (const agentId of product.servingAgents) {
      if (!agents.has(agentId)) {
        throw new RegistryValidationError(
          `Product "${product.id}" references unknown or abstract serving agent "${agentId}"`
        );
      }
    }

    const baseDir = options.evidenceBaseDirs?.[product.id];
    if (baseDir) {
      const refs = new Set<string>();
      for (const claim of product.claims) {
        for (const ref of claim.evidenceRefs) refs.add(ref);
      }
      for (const obj of product.objections) {
        for (const ref of obj.evidenceRefs) refs.add(ref);
      }
      for (const ref of refs) {
        const fullPath = path.join(baseDir, ref);
        if (!fs.existsSync(fullPath)) {
          throw new RegistryValidationError(
            `Product "${product.id}" cites missing evidence file "${ref}" under "${baseDir}"`
          );
        }
      }
    }
  }

  return { owners, products, agents, rawAgents };
}

/**
 * Returns only claims that are backed by evidence and marked `supported`.
 * Unverified or partially supported claims must not be presented as proven facts.
 */
export function getSendableClaims(product: ProductRecord): ProductClaim[] {
  return product.claims.filter((c) => c.status === 'supported' && c.evidenceRefs.length > 0);
}
