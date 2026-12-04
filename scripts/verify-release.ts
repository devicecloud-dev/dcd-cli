/**
 * Checks release signatures with the same code `dcd upgrade` runs.
 *
 *   bun scripts/verify-release.ts <version> <dir>
 *     Verifies <dir>/SHA256SUMS.sig with the keys built into the CLI, then
 *     checks every file in <dir> is listed in SHA256SUMS with the right hash.
 *     The release workflows run this on the signed assets before uploading.
 *
 *   bun scripts/verify-release.ts --vectors
 *     Checks this runtime can load every built-in key and verify the golden
 *     vector in test/fixtures/release-signature/. CI runs it on the Bun pinned
 *     in .bun-version, the runtime compiled into the binaries, so a Bun that
 *     can't verify ML-DSA never ships.
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ReleaseKey } from '../src/config/release-keys.js';
import {
  SIGNATURE_FILE_NAME,
  checkReleaseKeys,
  parseSums,
  verifyReleaseSignature,
} from '../src/utils/release-signature.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = path.join(REPO_ROOT, 'test', 'fixtures', 'release-signature');

function runtimeName(): string {
  const versions = process.versions as { bun?: string; node: string };
  return versions.bun ? `bun ${versions.bun}` : `node ${versions.node}`;
}

function verifyDirectory(version: string, dir: string, keys?: Readonly<Record<string, ReleaseKey>>): string[] {
  const sums = readFileSync(path.join(dir, 'SHA256SUMS'));
  const sigFile = readFileSync(path.join(dir, SIGNATURE_FILE_NAME));
  const result = verifyReleaseSignature({ keys, sigFile, sums, version });
  if (!result.ok) return [`signature: ${result.reason}`];
  console.log(`signature OK for ${version} (${result.keyIds.join(', ')})`);

  const problems: string[] = [];
  const entries = parseSums(sums);
  const listed = new Set(entries.map((entry) => entry.asset));
  for (const file of readdirSync(dir)) {
    if (file === 'SHA256SUMS' || file === SIGNATURE_FILE_NAME) continue;
    if (!listed.has(file)) problems.push(`${file} is not listed in SHA256SUMS`);
  }
  for (const { asset, sha256 } of entries) {
    let actual: string;
    try {
      actual = createHash('sha256').update(readFileSync(path.join(dir, asset))).digest('hex');
    } catch {
      problems.push(`${asset} is listed in SHA256SUMS but missing`);
      continue;
    }
    if (actual !== sha256) problems.push(`${asset}: SHA-256 is ${actual}, SHA256SUMS says ${sha256}`);
  }
  return problems;
}

function checkVectors(): string[] {
  const problems = checkReleaseKeys().map((problem) => `built-in key ${problem}`);
  const keys = JSON.parse(readFileSync(path.join(FIXTURES, 'keys.json'), 'utf8')) as Record<string, ReleaseKey>;
  problems.push(...checkReleaseKeys(keys).map((problem) => `fixture key ${problem}`));

  for (const { dir, version } of [
    { dir: 'stable', version: '9.9.0' },
    { dir: 'beta', version: '9.9.1-beta.1' },
  ]) {
    const releaseDir = path.join(FIXTURES, dir);
    problems.push(...verifyDirectory(version, releaseDir, keys).map((p) => `${dir} vector: ${p}`));

    // The same files must fail as another version, or with one byte changed.
    const sums = readFileSync(path.join(releaseDir, 'SHA256SUMS'));
    const sigFile = readFileSync(path.join(releaseDir, SIGNATURE_FILE_NAME));
    const tampered = Buffer.from(sums);
    tampered[0] ^= 1;
    for (const [label, attempt] of [
      ['another version', { keys, sigFile, sums, version: '9.9.2' }],
      ['tampered SHA256SUMS', { keys, sigFile, sums: tampered, version }],
    ] as const) {
      if (verifyReleaseSignature(attempt).ok) problems.push(`${dir} vector: ${label} verified`);
    }
  }
  return problems;
}

function main(): number {
  const args = process.argv.slice(2);
  let problems: string[];
  if (args.length === 1 && args[0] === '--vectors') {
    problems = checkVectors();
  } else if (args.length === 2) {
    problems = verifyDirectory(args[0].replace(/^v/, ''), args[1]);
  } else {
    console.error('usage: verify-release.ts --vectors | verify-release.ts <version> <dir>');
    return 2;
  }
  for (const problem of problems) console.error(`✗ ${problem}`);
  if (problems.length > 0) return 1;
  console.log(`✓ all checks passed on ${runtimeName()}`);
  return 0;
}

process.exit(main());
