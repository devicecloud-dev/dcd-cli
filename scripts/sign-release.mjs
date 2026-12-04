#!/usr/bin/env node
/**
 * Signs a release's SHA256SUMS and writes SHA256SUMS.sig next to it.
 *
 *   node scripts/sign-release.mjs --version 5.17.0 --channel stable --dir dist-bin
 *
 * Runs in the signing job of the release workflows, which holds the keys in a
 * GitHub environment that only one branch may use (stable: `production`,
 * beta: `dev`). Reads:
 *
 *   CLI_SIGNING_KEY_P256        PKCS#8 PEM, ECDSA P-256
 *   CLI_SIGNING_KEY_MLDSA65     PKCS#8 PEM, ML-DSA-65
 *   CLI_SIGNING_KEY_ID_P256     e.g. stable-p256-a
 *   CLI_SIGNING_KEY_ID_MLDSA65  e.g. stable-mldsa65-a
 *
 * It refuses a key id that doesn't belong to the channel, a private key whose
 * public half isn't the one committed in release-keys/<id>.pem, a stable
 * channel version with a prerelease part, and a beta version without one.
 *
 * Node built-ins only (ML-DSA needs Node 24 or later), so the signing job
 * installs no packages. The format is described in
 * src/utils/release-signature.ts; scripts/verify-release.ts checks the output
 * with the same code the CLI runs.
 */
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const RELEASE_MESSAGE_HEADER = 'dcd-cli-release/v1';
export const SIGNATURE_FILE_HEADER = 'dcd-cli-release-signature/v1';
const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$/;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The algorithms a release is signed with, and how each key id is named. */
export const SIGNERS = [
  { alg: 'ecdsa-p256-sha256', idPart: 'p256', keyType: 'ec', env: 'P256' },
  { alg: 'ml-dsa-65', idPart: 'mldsa65', keyType: 'ml-dsa-65', env: 'MLDSA65' },
];

export function releaseMessage(version, sumsSha256) {
  return Buffer.from(
    `${RELEASE_MESSAGE_HEADER}\nversion=${version}\nsha256sums=${sumsSha256}\n`,
    'utf8',
  );
}

function signWith(alg, key, message) {
  return alg === 'ecdsa-p256-sha256'
    ? sign('sha256', message, { key, dsaEncoding: 'der' })
    : sign(null, message, key);
}

function verifyWith(alg, key, message, signature) {
  return alg === 'ecdsa-p256-sha256'
    ? verify('sha256', message, { key, dsaEncoding: 'der' }, signature)
    : verify(null, message, key, signature);
}

/**
 * @param {object} options
 * @param {string} options.version  no leading `v`
 * @param {'stable'|'beta'} options.channel
 * @param {Buffer} options.sums     the exact SHA256SUMS bytes
 * @param {{ keyId: string, privateKeyPem: string }[]} options.keys  one per SIGNERS entry, same order
 * @param {(keyId: string) => string} options.publicKeyPem  the committed public key for an id
 * @returns {string} the SHA256SUMS.sig contents
 */
export function signRelease({ version, channel, sums, keys, publicKeyPem }) {
  if (!VERSION_RE.test(version)) throw new Error(`'${version}' is not a release version (no leading v)`);
  if (channel !== 'stable' && channel !== 'beta') throw new Error(`unknown channel '${channel}'`);
  const prerelease = version.includes('-');
  if (channel === 'stable' && prerelease) throw new Error(`stable releases can't be prereleases (${version})`);
  if (channel === 'beta' && !prerelease) throw new Error(`beta releases must be prereleases (${version})`);
  if (keys.length !== SIGNERS.length) throw new Error(`expected ${SIGNERS.length} keys, got ${keys.length}`);

  const message = releaseMessage(version, createHash('sha256').update(sums).digest('hex'));
  const lines = [SIGNATURE_FILE_HEADER];
  SIGNERS.forEach((signer, index) => {
    const { keyId, privateKeyPem } = keys[index];
    const idRe = new RegExp(`^${channel}-${signer.idPart}-[a-z]$`);
    if (!idRe.test(keyId ?? '')) {
      throw new Error(`key id '${keyId}' is not a ${channel} ${signer.alg} key id (${idRe})`);
    }
    const privateKey = createPrivateKey(privateKeyPem);
    if (privateKey.asymmetricKeyType !== signer.keyType) {
      throw new Error(`${keyId}: expected a ${signer.keyType} key, got ${privateKey.asymmetricKeyType}`);
    }
    if (signer.keyType === 'ec' && privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
      throw new Error(`${keyId}: expected a P-256 key`);
    }
    const committed = createPublicKey(publicKeyPem(keyId));
    const derived = createPublicKey(privateKey);
    const der = (key) => key.export({ type: 'spki', format: 'der' });
    if (!der(derived).equals(der(committed))) {
      throw new Error(`${keyId}: the private key does not match release-keys/${keyId}.pem`);
    }
    const signature = signWith(signer.alg, privateKey, message);
    if (!verifyWith(signer.alg, committed, message, signature)) {
      throw new Error(`${keyId}: the new signature does not verify`);
    }
    lines.push(`${signer.alg} ${keyId} ${signature.toString('base64')}`);
  });
  return `${lines.join('\n')}\n`;
}

function main() {
  const { values } = parseArgs({
    options: {
      channel: { type: 'string' },
      dir: { type: 'string' },
      version: { type: 'string' },
    },
  });
  if (!values.version || !values.channel || !values.dir) {
    throw new Error('usage: sign-release.mjs --version X.Y.Z --channel stable|beta --dir dist-bin');
  }
  const keys = SIGNERS.map((signer) => {
    const privateKeyPem = process.env[`CLI_SIGNING_KEY_${signer.env}`];
    const keyId = process.env[`CLI_SIGNING_KEY_ID_${signer.env}`];
    if (!privateKeyPem) throw new Error(`CLI_SIGNING_KEY_${signer.env} is not set`);
    if (!keyId) throw new Error(`CLI_SIGNING_KEY_ID_${signer.env} is not set`);
    return { keyId, privateKeyPem };
  });
  const sumsPath = path.join(values.dir, 'SHA256SUMS');
  const signatureFile = signRelease({
    version: values.version,
    channel: values.channel,
    sums: readFileSync(sumsPath),
    keys,
    publicKeyPem: (keyId) => readFileSync(path.join(REPO_ROOT, 'release-keys', `${keyId}.pem`), 'utf8'),
  });
  writeFileSync(path.join(values.dir, 'SHA256SUMS.sig'), signatureFile);
  console.log(`Signed ${values.version} (${values.channel}) with ${keys.map((k) => k.keyId).join(', ')}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    main();
  } catch (error) {
    console.error(`sign-release: ${error.message}`);
    process.exit(1);
  }
}
