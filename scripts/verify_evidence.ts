/**
 * Evidence reference verifier (`npm.cmd run verify:evidence`).
 *
 * Checks every `evidenceRefs` file cited in every Product Registry record against disk.
 * Reports EXISTS / MISSING / ACCESS_DENIED / UNCONFIGURED honestly and never silently
 * passes an unchecked file.
 */

import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { loadRegistryBundle } from '../src/registries';

dotenv.config({ quiet: true });

const ROOT = path.resolve(__dirname, '../..');
const REGISTRIES_DIR = path.join(ROOT, 'registries');

interface CheckRow {
  productId: string;
  ref: string;
  status: 'EXISTS' | 'MISSING' | 'ACCESS_DENIED' | 'UNCONFIGURED';
  resolvedPath: string;
}

function checkFile(baseDir: string, ref: string): 'EXISTS' | 'MISSING' | 'ACCESS_DENIED' {
  const fullPath = path.join(baseDir, ref);
  try {
    fs.accessSync(fullPath, fs.constants.R_OK);
    return 'EXISTS';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') return 'ACCESS_DENIED';
    return 'MISSING';
  }
}

function main(): void {
  const bundle = loadRegistryBundle(REGISTRIES_DIR);
  const rows: CheckRow[] = [];

  for (const product of bundle.products.values()) {
    const refs = new Set<string>();
    for (const c of product.claims) {
      for (const r of c.evidenceRefs) refs.add(r);
    }
    for (const o of product.objections) {
      for (const r of o.evidenceRefs) refs.add(r);
    }

    let baseDir: string | undefined;
    if (product.evidenceRepoRootEnvVar) {
      baseDir = process.env[product.evidenceRepoRootEnvVar]?.trim();
      if (!baseDir) {
        for (const ref of refs) {
          rows.push({
            productId: product.id,
            ref,
            status: 'UNCONFIGURED',
            resolvedPath: `env:${product.evidenceRepoRootEnvVar}`
          });
        }
        continue;
      }
    } else {
      baseDir = ROOT;
    }

    for (const ref of refs) {
      const status = checkFile(baseDir, ref);
      rows.push({
        productId: product.id,
        ref,
        status,
        resolvedPath: path.join(baseDir, ref)
      });
    }
  }

  let ok = 0;
  let problems = 0;
  for (const row of rows) {
    const tag = row.status === 'EXISTS' ? '[OK]' : `[${row.status}]`;
    console.log(`${tag.padEnd(15)} ${row.productId} :: ${row.ref}`);
    if (row.status === 'EXISTS') ok += 1;
    else problems += 1;
  }

  console.log(`\nSummary: ${ok} verified on disk, ${problems} unverified/missing/inaccessible (total ${rows.length}).`);
  if (problems > 0) {
    process.exitCode = 2;
  }
}

main();
