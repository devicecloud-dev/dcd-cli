/**
 * Release signatures for the standalone binaries.
 *
 * A release publishes SHA256SUMS (one `<hex>  <asset>` line per binary) and
 * SHA256SUMS.sig. The signature covers this message, every line ending in LF:
 *
 *   dcd-cli-release/v1
 *   version=<version, no leading v>
 *   sha256sums=<lowercase hex SHA-256 of the exact SHA256SUMS bytes>
 *
 * The verifier rebuilds the message from the version it asked for, so a valid
 * signature for one release can't be replayed under another version.
 *
 * SHA256SUMS.sig is line-based so the install scripts can read it without jq:
 *
 *   dcd-cli-release-signature/v1
 *   <alg> <keyId> <base64 signature>
 *   ...
 *
 * `ecdsa-p256-sha256` is ECDSA over SHA-256 with a DER-encoded signature;
 * `ml-dsa-65` is ML-DSA-65 (FIPS 204) over the message, empty context.
 *
 * scripts/sign-release.mjs writes this format and install.sh / install.ps1
 * read it; keep all of them in step.
 */
import { type KeyObject, createHash, createPublicKey, verify } from 'node:crypto';

import {
  REQUIRED_RELEASE_ALGS,
  RELEASE_SIGNING_KEYS,
  type ReleaseKey,
  type ReleaseSignatureAlg,
} from '../config/release-keys.js';

export const RELEASE_MESSAGE_HEADER = 'dcd-cli-release/v1';
export const SIGNATURE_FILE_HEADER = 'dcd-cli-release-signature/v1';
export const SIGNATURE_FILE_NAME = 'SHA256SUMS.sig';
/** Upper bound for SHA256SUMS and SHA256SUMS.sig downloads. */
export const RELEASE_METADATA_MAX_BYTES = 64 * 1024;

const MAX_SIGNATURE_LINES = 16;
const ALG_RE = /^[a-z0-9-]{1,32}$/;
const KEY_ID_RE = /^[a-z0-9-]{1,64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
/** A release version as it appears in the signed message: no leading `v`. */
export const RELEASE_VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$/;

/** Decoded signature lengths each algorithm may have. */
const SIGNATURE_BYTES: Record<ReleaseSignatureAlg, { max: number; min: number }> = {
  'ecdsa-p256-sha256': { min: 8, max: 72 },
  'ml-dsa-65': { min: 3309, max: 3309 },
};

export interface SignatureLine {
  alg: string;
  keyId: string;
  signature: Buffer;
}

export type ParseResult =
  | { lines: SignatureLine[]; ok: true }
  | { ok: false; reason: string };

export type VerifyResult =
  | { keyIds: string[]; ok: true }
  | { ok: false; reason: string };

export interface VerifyOptions {
  keys?: Readonly<Record<string, ReleaseKey>>;
  requiredAlgs?: readonly ReleaseSignatureAlg[];
  /** The exact SHA256SUMS bytes as downloaded. */
  sums: Uint8Array;
  /** SHA256SUMS.sig as downloaded. */
  sigFile: Uint8Array;
  /** The version that was asked for, without a leading `v`. */
  version: string;
}

export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function releaseMessage(version: string, sumsSha256: string): Buffer {
  return Buffer.from(
    `${RELEASE_MESSAGE_HEADER}\nversion=${version}\nsha256sums=${sumsSha256}\n`,
    'utf8',
  );
}

/** Whether a version is a prerelease, which is all a beta key may sign. */
export function isPrerelease(version: string): boolean {
  return version.includes('-');
}

export function parseSignatureFile(data: Uint8Array): ParseResult {
  if (data.length > RELEASE_METADATA_MAX_BYTES) {
    return { ok: false, reason: `${SIGNATURE_FILE_NAME} is larger than ${RELEASE_METADATA_MAX_BYTES} bytes` };
  }
  const text = Buffer.from(data).toString('utf8');
  const rows = text.split('\n');
  // One LF after the last line is the normal ending; a missing one is fine too.
  if (rows.length > 1 && rows.at(-1) === '') rows.pop();
  if (rows[0] !== SIGNATURE_FILE_HEADER) {
    return { ok: false, reason: `${SIGNATURE_FILE_NAME} does not start with ${SIGNATURE_FILE_HEADER}` };
  }
  const body = rows.slice(1);
  if (body.length > MAX_SIGNATURE_LINES) {
    return { ok: false, reason: `${SIGNATURE_FILE_NAME} has more than ${MAX_SIGNATURE_LINES} signatures` };
  }
  const lines: SignatureLine[] = [];
  for (const [index, row] of body.entries()) {
    const fields = row.split(' ');
    const [alg, keyId, b64] = fields;
    const where = `${SIGNATURE_FILE_NAME} line ${index + 2}`;
    if (fields.length !== 3) return { ok: false, reason: `${where} does not have 3 fields` };
    if (!ALG_RE.test(alg)) return { ok: false, reason: `${where} has an invalid algorithm` };
    if (!KEY_ID_RE.test(keyId)) return { ok: false, reason: `${where} has an invalid key id` };
    if (!BASE64_RE.test(b64)) return { ok: false, reason: `${where} has an invalid signature` };
    const signature = Buffer.from(b64, 'base64');
    // Node's decoder skips characters it can't use; insist on a canonical encoding.
    if (signature.toString('base64') !== b64) {
      return { ok: false, reason: `${where} has an invalid signature` };
    }
    lines.push({ alg, keyId, signature });
  }
  return { ok: true, lines };
}

function loadKey(key: ReleaseKey): KeyObject {
  const keyObject = createPublicKey({
    key: Buffer.from(key.spki, 'base64'),
    format: 'der',
    type: 'spki',
  });
  const type = keyObject.asymmetricKeyType;
  const curve = keyObject.asymmetricKeyDetails?.namedCurve;
  const fits =
    key.alg === 'ecdsa-p256-sha256'
      ? type === 'ec' && curve === 'prime256v1'
      : type === key.alg;
  if (!fits) {
    throw new Error(`this runtime reads the ${key.alg} key as ${type ?? 'an unknown type'}`);
  }
  return keyObject;
}

/**
 * Loads every key with this runtime's crypto and returns what went wrong, if
 * anything. A runtime that can't read an ML-DSA key would build a binary that
 * can never upgrade, so the release workflows run this on the Bun they ship.
 */
export function checkReleaseKeys(keys: Readonly<Record<string, ReleaseKey>> = RELEASE_SIGNING_KEYS): string[] {
  const problems: string[] = [];
  for (const [keyId, key] of Object.entries(keys)) {
    try {
      loadKey(key);
    } catch (error) {
      problems.push(`${keyId}: ${(error as Error).message}`);
    }
  }
  return problems;
}

function verifyLine(alg: ReleaseSignatureAlg, keyObject: KeyObject, message: Buffer, signature: Buffer): boolean {
  if (alg === 'ecdsa-p256-sha256') {
    return verify('sha256', message, { key: keyObject, dsaEncoding: 'der' }, signature);
  }
  return verify(null, message, keyObject, signature);
}

/**
 * Checks SHA256SUMS.sig against SHA256SUMS for `version`. Never throws.
 *
 * Lines from keys this build doesn't know are skipped, so a later release can
 * add signatures. Every line from a known key must verify: a known key that
 * fails, signs with the wrong algorithm, or is a beta key on a stable version
 * rejects the whole file. Each required algorithm needs at least one good line.
 */
export function verifyReleaseSignature(options: VerifyOptions): VerifyResult {
  const keys = options.keys ?? RELEASE_SIGNING_KEYS;
  const requiredAlgs = options.requiredAlgs ?? REQUIRED_RELEASE_ALGS;
  const { version } = options;
  try {
    if (!RELEASE_VERSION_RE.test(version)) {
      return { ok: false, reason: `'${version}' is not a release version` };
    }
    const parsed = parseSignatureFile(options.sigFile);
    if (!parsed.ok) return parsed;

    const message = releaseMessage(version, sha256Hex(options.sums));
    const verified = new Map<string, string[]>();
    for (const line of parsed.lines) {
      if (!Object.hasOwn(keys, line.keyId)) continue;
      const key = keys[line.keyId];
      if (line.alg !== key.alg) {
        return { ok: false, reason: `key ${line.keyId} is a ${key.alg} key, but its line says ${line.alg}` };
      }
      if (key.scope === 'beta' && !isPrerelease(version)) {
        return { ok: false, reason: `beta key ${line.keyId} can't sign stable version ${version}` };
      }
      const { min, max } = SIGNATURE_BYTES[key.alg];
      if (line.signature.length < min || line.signature.length > max) {
        return { ok: false, reason: `the ${key.alg} signature from ${line.keyId} has the wrong length` };
      }
      if (!verifyLine(key.alg, loadKey(key), message, line.signature)) {
        return { ok: false, reason: `the signature from ${line.keyId} does not match this release` };
      }
      verified.set(key.alg, [...(verified.get(key.alg) ?? []), line.keyId]);
    }

    for (const alg of requiredAlgs) {
      if (!verified.has(alg)) {
        return { ok: false, reason: `no ${alg} signature from a trusted key` };
      }
    }
    return { ok: true, keyIds: [...verified.values()].flat() };
  } catch (error) {
    return { ok: false, reason: `could not check the signature: ${(error as Error).message}` };
  }
}

export interface SumsEntry {
  asset: string;
  sha256: string;
}

/** Parses SHA256SUMS (`<64 hex>  <asset>` per line). Unparseable lines are skipped. */
export function parseSums(data: Uint8Array): SumsEntry[] {
  const entries: SumsEntry[] = [];
  for (const line of Buffer.from(data).toString('utf8').split('\n')) {
    const match = line.match(/^([a-f0-9]{64}) {2}(\S+)$/);
    if (match) entries.push({ sha256: match[1], asset: match[2] });
  }
  return entries;
}
