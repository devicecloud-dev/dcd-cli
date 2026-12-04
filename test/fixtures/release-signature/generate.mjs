#!/usr/bin/env node
/**
 * Regenerates the release-signature test vectors in this directory:
 *
 *   keys.json         the four throwaway public keys, in the RELEASE_SIGNING_KEYS shape
 *   *.pem             the two P-256 public keys, for the install script tests
 *   stable/           a signed fake release, version 9.9.0
 *   beta/             a signed fake prerelease, version 9.9.1-beta.1
 *
 * The private keys exist only in memory while this runs, so nothing here can
 * sign anything else. Run it (Node 24 or later, for ML-DSA) only when the
 * signature format changes:
 *
 *   node test/fixtures/release-signature/generate.mjs
 */
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { SIGNATURE_FILE_HEADER, releaseMessage } from '../../../scripts/sign-release.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = ['dcd-darwin-arm64', 'dcd-darwin-x64', 'dcd-linux-arm64', 'dcd-linux-x64', 'dcd-windows-x64.exe'];

const keys = {};
const privateKeys = {};
for (const scope of ['stable', 'beta']) {
  for (const [alg, idPart, make] of [
    ['ecdsa-p256-sha256', 'p256', () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' })],
    ['ml-dsa-65', 'mldsa65', () => generateKeyPairSync('ml-dsa-65')],
  ]) {
    const keyId = `test-${scope}-${idPart}-a`;
    const { privateKey, publicKey } = make();
    keys[keyId] = { alg, scope, spki: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
    privateKeys[keyId] = privateKey;
    if (idPart === 'p256') {
      writeFileSync(path.join(here, `${keyId}.pem`), publicKey.export({ type: 'spki', format: 'pem' }));
    }
  }
}
writeFileSync(path.join(here, 'keys.json'), `${JSON.stringify(keys, null, 2)}\n`);

for (const [scope, version] of [['stable', '9.9.0'], ['beta', '9.9.1-beta.1']]) {
  const dir = path.join(here, scope);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir);
  const sumsLines = [];
  for (const asset of ASSETS) {
    const body = Buffer.from(`#!/bin/sh\necho "dcd ${version} (test fixture, ${asset})"\n`);
    writeFileSync(path.join(dir, asset), body, { mode: 0o755 });
    sumsLines.push(`${createHash('sha256').update(body).digest('hex')}  ${asset}`);
  }
  const sums = Buffer.from(`${sumsLines.join('\n')}\n`);
  writeFileSync(path.join(dir, 'SHA256SUMS'), sums);

  const message = releaseMessage(version, createHash('sha256').update(sums).digest('hex'));
  const lines = [SIGNATURE_FILE_HEADER];
  for (const [keyId, key] of Object.entries(keys)) {
    if (key.scope !== scope) continue;
    const signature =
      key.alg === 'ecdsa-p256-sha256'
        ? sign('sha256', message, { key: privateKeys[keyId], dsaEncoding: 'der' })
        : sign(null, message, privateKeys[keyId]);
    lines.push(`${key.alg} ${keyId} ${signature.toString('base64')}`);
  }
  writeFileSync(path.join(dir, 'SHA256SUMS.sig'), `${lines.join('\n')}\n`);
}
console.log('Wrote release-signature fixtures to', here);
