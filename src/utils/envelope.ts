import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import {
  type KeyObject,
  createCipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { open, stat } from 'node:fs/promises';
import { cliConfigUrl, getCliConfig } from '../config/cli-config.js';

/**
 * Client-side envelope encryption of uploads (app binaries, flow zips and the
 * `--env` map) before they leave the machine.
 *
 * The CLI is the *encrypt* half of the contract; the platform (api +
 * simulators, in the `dcd` repo) is the *decrypt* half. This module MUST stay
 * byte-compatible with `api/src/common/crypto/envelope.ts` — the wire format is
 * specified in `dcd/docs/binary-envelope-encryption.md`.
 *
 * Scheme: a per-upload random 256-bit DEK encrypts the payload (chunked
 * AES-256-GCM, the DCDE container below); the DEK is then wrapped to the KEK
 * public key the API publishes on `GET /cli-config`. Only the API holds the KEK
 * private half, so every storage/transport tier sees ciphertext only.
 *
 * Two wraps exist. The envelope's `v` says which one was used:
 *
 * - `v: 1`, X25519 only (no `alg` field). HKDF-SHA256 info
 *   `dcd-binary-dek-wrap-v1`. `wrapped_key` is base64 of
 *   `eph_pub(32) ‖ iv(12) ‖ ct(32) ‖ tag(16)` = 92 bytes.
 *
 * - `v: 2`, `alg: "x25519-mlkem768"`: hybrid X25519 + ML-KEM-768 (FIPS 203), so
 *   unwrapping needs both to be broken. The KEK public key is
 *   `mlkem_pk(1184) ‖ x25519_pk(32)` = 1216 bytes. To wrap:
 *     (mlkem_ct, ss_M) = ML-KEM-768.Encaps(mlkem_pk)
 *     ss_X = X25519(eph_priv, x25519_pk)
 *     key  = HKDF-SHA256(ikm = ss_M ‖ ss_X ‖ eph_pub ‖ x25519_pk, salt = empty,
 *                        info = "dcd-binary-dek-wrap-v2", L = 32)
 *     ct ‖ tag = AES-256-GCM(key, iv, DEK)
 *   `wrapped_key` is base64 of `mlkem_ct(1088) ‖ eph_pub(32) ‖ iv(12) ‖ ct(32) ‖
 *   tag(16)` = 1180 bytes. The ephemeral and recipient X25519 keys go into the
 *   HKDF input as in X-Wing, since a raw X25519 shared secret does not bind
 *   them; ML-KEM's shared secret already binds its own ciphertext.
 *   From `v: 2` on, `alg` names the wrap, so a later algorithm needs a new
 *   `alg` value and no new envelope version.
 *
 * Both wraps use the same DCDE container (format version 1), so whoever
 * decrypts the payload with a released DEK never sees the difference.
 */

const MAGIC = Buffer.from('DCDE', 'ascii');
/** DCDE container format version: the header byte readers check. */
const CONTAINER_VERSION = 1;
/** Envelope `v` of an X25519-only wrap (no `alg` field). */
const ENVELOPE_V1 = 1;
/** Envelope `v` from which `alg` names the wrap. */
const ENVELOPE_V2 = 2;
const NONCE_LEN = 12;
const NONCE_PREFIX_LEN = 7;
const DEK_LEN = 32;
export const CHUNK_SIZE = 1024 * 1024; // 1 MiB plaintext segments

const HKDF_INFO_V1 = Buffer.from('dcd-binary-dek-wrap-v1', 'ascii');
const HKDF_INFO_V2 = Buffer.from('dcd-binary-dek-wrap-v2', 'ascii');
// DER prefixes that turn raw 32-byte X25519 keys into importable SPKI / PKCS#8.
const SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');

const X25519_KEY_LEN = 32;
const MLKEM768_PUBLIC_LEN = 1184;
const HYBRID_PUBLIC_LEN = MLKEM768_PUBLIC_LEN + X25519_KEY_LEN;
/** The container header stores the KEK version in one byte. */
const MAX_KEK_VERSION = 255;

/** X25519 only: the `v: 1` wrap. */
export const KEK_ALG_X25519 = 'x25519';
/** Hybrid X25519 + ML-KEM-768: the `v: 2` wrap. */
export const KEK_ALG_HYBRID = 'x25519-mlkem768';

/** `binaries.metadata.enc` / `uploads.metadata.enc` shape (binary + flow zip). */
export interface BinaryEnvelope {
  v: number;
  /** Set from `v: 2` on: the wrap that produced `wrapped_key`. */
  alg?: string;
  kek: number;
  wrapped_key: string;
}

/**
 * `results.env.enc` shape (#1152). Same wrapped-DEK fields as a binary, plus the
 * env ciphertext carried **inline** (the env map is tiny, so a single DCDE
 * segment rides in-column rather than as a separate uploaded blob).
 */
export interface EnvEnvelope extends BinaryEnvelope {
  /** base64 of a single-segment DCDE container of `JSON.stringify(env)`. */
  ciphertext: string;
}

/**
 * Whether a run's uploads were encrypted (dcd#1138); recorded in telemetry.
 * `always` is the normal case. `no_kek` means the API publishes no KEK public
 * key, so there was nothing to encrypt against. `off` means the command never
 * reached an upload.
 */
export type EncryptionSource = 'always' | 'no_kek' | 'off';

export interface EncryptionDecision {
  enabled: boolean;
  source: EncryptionSource;
  /** One line for the user: an ignored opt-out, or why encryption is skipped. */
  notice?: string;
}

/** `0`/`false` in any case: a value that used to turn encryption off. */
function isOptOutValue(value: string | undefined): boolean {
  const v = value?.trim().toLowerCase();
  return v === '0' || v === 'false';
}

/**
 * Uploads are always encrypted: the app binary, the flow zip and the env map
 * each get their own per-upload DEK, all wrapped under the same per-env KEK.
 *
 * There is no opt-out any more. `--no-encrypt` (seen here as `flag: false`)
 * and `DCD_ENCRYPT=0` / `DCD_ENCRYPT_BINARIES=0` are ignored with a warning,
 * so scripts that still pass them keep working. `--encrypt` is a no-op.
 */
export function resolveEncryption(opts: {
  env?: NodeJS.ProcessEnv;
  flag?: boolean;
} = {}): EncryptionDecision {
  const { env = process.env, flag } = opts;
  const ignored: string[] = [];
  if (flag === false) ignored.push('--no-encrypt');
  if (isOptOutValue(env.DCD_ENCRYPT)) ignored.push('DCD_ENCRYPT');
  if (isOptOutValue(env.DCD_ENCRYPT_BINARIES)) ignored.push('DCD_ENCRYPT_BINARIES');

  const decision: EncryptionDecision = { enabled: true, source: 'always' };
  if (ignored.length > 0) {
    decision.notice = `Ignoring ${ignored.join(' and ')}: uploads are always encrypted.`;
  }
  return decision;
}

/**
 * Check that `apiUrl` has a KEK before a run encrypts against it: either
 * `DCD_BINARY_KEK_PUBLIC` is set or the API publishes one on `GET /cli-config`
 * (see resolveKekPublicKey). An API that publishes no KEK gets plaintext
 * uploads with a notice: that is the server's own switch, and the only way to
 * turn encryption off. An API that cannot be asked at all is an error, since
 * silently falling back to plaintext would hide the failure.
 */
export async function checkKekForEncryption(
  decision: EncryptionDecision,
  apiUrl: string,
): Promise<EncryptionDecision> {
  if (!decision.enabled || (await resolveKekPublicKey(apiUrl))) return decision;

  return {
    enabled: false,
    notice: `Not encrypting uploads: ${apiUrl} does not publish a KEK public key. Set DCD_BINARY_KEK_PUBLIC to encrypt against it.`,
    source: 'no_kek',
  };
}

/**
 * A KEK public key, its algorithm, and the version the API unwraps it with.
 * Raw keys: X25519 is 32 bytes, ML-KEM-768 is 1184 (FIPS 203 encapsulation key).
 */
export type KekPublicKey =
  | { alg: typeof KEK_ALG_X25519; version: number; x25519: Buffer }
  | {
      alg: typeof KEK_ALG_HYBRID;
      version: number;
      mlkem: Buffer;
      x25519: Buffer;
    };

/** A KEK version the container header can carry (one byte). */
function isKekVersion(version: unknown): version is number {
  return (
    Number.isInteger(version) &&
    (version as number) >= 0 &&
    (version as number) <= MAX_KEK_VERSION
  );
}

/** Split raw public key bytes into a KEK, or null when the length doesn't fit `alg`. */
function kekFromRaw(
  alg: KekPublicKey['alg'],
  version: number,
  raw: Buffer,
): KekPublicKey | null {
  if (alg === KEK_ALG_X25519) {
    return raw.length === X25519_KEY_LEN ? { alg, version, x25519: raw } : null;
  }
  if (raw.length !== HYBRID_PUBLIC_LEN) return null;
  return {
    alg,
    version,
    mlkem: raw.subarray(0, MLKEM768_PUBLIC_LEN),
    x25519: raw.subarray(MLKEM768_PUBLIC_LEN),
  };
}

function x25519PublicFromRaw(raw: Buffer): KeyObject {
  return createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  });
}

function x25519PrivateFromRaw(raw: Buffer): KeyObject {
  return createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, raw]),
    format: 'der',
    type: 'pkcs8',
  });
}

function x25519RawPublic(publicKey: KeyObject): Buffer {
  return publicKey
    .export({ type: 'spki', format: 'der' })
    .subarray(SPKI_PREFIX.length);
}

/**
 * The newest well-formed hybrid KEK in `/cli-config`'s `binary_kek_public_keys`,
 * or null when it lists none. Entries of an algorithm this CLI doesn't know are
 * skipped, so the API can add one without breaking this release; a malformed
 * hybrid entry throws, as a malformed `binary_kek_public_key` does.
 */
function publishedHybridKek(
  published: unknown,
  apiUrl: string,
): KekPublicKey | null {
  if (published === undefined || published === null) return null;
  const malformed = (what: string) =>
    new Error(
      `CLI config from ${cliConfigUrl(apiUrl)} has a malformed binary_kek_public_keys: ${what}`,
    );
  if (!Array.isArray(published)) throw malformed('expected an array');

  let newest: KekPublicKey | null = null;
  for (const entry of published as unknown[]) {
    if (!entry || typeof entry !== 'object') continue;
    const { alg, version, key } = entry as {
      alg?: unknown;
      version?: unknown;
      key?: unknown;
    };
    if (alg !== KEK_ALG_HYBRID) continue;
    const raw = typeof key === 'string' ? Buffer.from(key, 'base64') : Buffer.alloc(0);
    const kek = isKekVersion(version) ? kekFromRaw(KEK_ALG_HYBRID, version, raw) : null;
    if (!kek) {
      throw malformed(
        `expected { alg: "${KEK_ALG_HYBRID}", version: integer 0-${MAX_KEK_VERSION}, key: base64 1216-byte ML-KEM-768 + X25519 public key }`,
      );
    }
    if (!newest || kek.version > newest.version) newest = kek;
  }
  return newest;
}

/**
 * Resolve the KEK public key for the API behind `apiUrl`. Order:
 *   1. `DCD_BINARY_KEK_PUBLIC` env override (`<version>:<base64>`, e.g. `1:AAAA…`)
 *      — lets the feature be exercised against an API that publishes nothing.
 *      A 32-byte key is X25519; a 1216-byte key is hybrid ML-KEM-768 + X25519.
 *   2. The API's own `GET /cli-config`, fetched once per process (see
 *      ../config/cli-config.ts), so a KEK rotation is an env change on the API
 *      and never a CLI release:
 *      a. a hybrid key from `binary_kek_public_keys`, when it lists one;
 *      b. else the X25519 `binary_kek_public_key`, which is also what CLIs
 *         without hybrid support read.
 * Returns null when the API publishes no key (encryption cannot proceed).
 * Throws when the API cannot be asked, or publishes something malformed.
 */
export async function resolveKekPublicKey(apiUrl: string): Promise<KekPublicKey | null> {
  const override = process.env.DCD_BINARY_KEK_PUBLIC;
  if (override) {
    const [versionPart, b64] = override.split(':');
    const version = Number(versionPart);
    if (b64 && isKekVersion(version)) {
      const raw = Buffer.from(b64, 'base64');
      const kek =
        kekFromRaw(KEK_ALG_X25519, version, raw) ??
        kekFromRaw(KEK_ALG_HYBRID, version, raw);
      if (kek) return kek;
    }
    throw new Error(
      `DCD_BINARY_KEK_PUBLIC must be "<version>:<base64 public key>": a version from 0 to ${MAX_KEK_VERSION}, and a 32-byte X25519 or 1216-byte ML-KEM-768 + X25519 public key`,
    );
  }

  const config = await getCliConfig(apiUrl);
  const hybrid = publishedHybridKek(config.binary_kek_public_keys, apiUrl);
  if (hybrid) return hybrid;

  const published = config.binary_kek_public_key;
  if (published === undefined || published === null) return null;
  const { version, key } = published as { version?: unknown; key?: unknown };
  const raw = typeof key === 'string' ? Buffer.from(key, 'base64') : Buffer.alloc(0);
  const kek = isKekVersion(version) ? kekFromRaw(KEK_ALG_X25519, version, raw) : null;
  if (!kek) {
    throw new Error(
      `CLI config from ${cliConfigUrl(apiUrl)} has a malformed binary_kek_public_key; expected { version: integer 0-${MAX_KEK_VERSION}, key: base64 32-byte X25519 public key }`,
    );
  }
  return kek;
}

/** Seal `dek` under `key` with AES-256-GCM: `ct(32) ‖ tag(16)`. */
function sealDek(dek: Buffer, key: Buffer, iv: Buffer): Buffer {
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(dek), cipher.final()]);
  return Buffer.concat([ct, cipher.getAuthTag()]);
}

/**
 * Wrap a DEK for the given KEK public key: the `v: 1` X25519 sealed box or the
 * `v: 2` hybrid wrap, as the KEK's algorithm says. Formats in the module comment.
 */
export function wrapDek(dek: Buffer, kek: KekPublicKey): BinaryEnvelope {
  if (kek.alg === KEK_ALG_HYBRID) {
    return wrapDekHybridWith(dek, kek, {
      ephemeralPrivate: generateKeyPairSync('x25519').privateKey,
      iv: randomBytes(NONCE_LEN),
      mlkemRandomness: randomBytes(32),
    });
  }

  const eph = generateKeyPairSync('x25519');
  const shared = diffieHellman({
    privateKey: eph.privateKey,
    publicKey: x25519PublicFromRaw(kek.x25519),
  });
  const key = Buffer.from(
    hkdfSync('sha256', shared, Buffer.alloc(0), HKDF_INFO_V1, 32),
  );
  const iv = randomBytes(NONCE_LEN);
  const wrapped = Buffer.concat([
    x25519RawPublic(eph.publicKey),
    iv,
    sealDek(dek, key, iv),
  ]).toString('base64');
  return { v: ENVELOPE_V1, kek: kek.version, wrapped_key: wrapped };
}

/** The random inputs of a hybrid wrap; see {@link wrapDekHybridWith}. */
export interface HybridWrapRandomness {
  /** Ephemeral X25519 private key: a KeyObject, or its raw 32 bytes. */
  ephemeralPrivate: Buffer | KeyObject;
  /** The 32-byte message ML-KEM-768 encapsulation draws (FIPS 203 `m`). */
  mlkemRandomness: Uint8Array;
  /** The 12-byte AES-GCM nonce. */
  iv: Buffer;
}

/**
 * The `v: 2` hybrid wrap with its randomness supplied, so known-answer tests
 * can pin its exact bytes. Production code calls {@link wrapDek}, which draws
 * fresh randomness for every wrap: reusing any of these values is unsafe.
 */
export function wrapDekHybridWith(
  dek: Buffer,
  kek: Extract<KekPublicKey, { alg: typeof KEK_ALG_HYBRID }>,
  randomness: HybridWrapRandomness,
): BinaryEnvelope {
  const { cipherText: mlkemCt, sharedSecret: ssM } = ml_kem768.encapsulate(
    kek.mlkem,
    randomness.mlkemRandomness,
  );
  const ephPrivate = Buffer.isBuffer(randomness.ephemeralPrivate)
    ? x25519PrivateFromRaw(randomness.ephemeralPrivate)
    : randomness.ephemeralPrivate;
  const ephPubRaw = x25519RawPublic(createPublicKey(ephPrivate));
  const ssX = diffieHellman({
    privateKey: ephPrivate,
    publicKey: x25519PublicFromRaw(kek.x25519),
  });
  const key = Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.concat([ssM, ssX, ephPubRaw, kek.x25519]),
      Buffer.alloc(0),
      HKDF_INFO_V2,
      32,
    ),
  );
  const wrapped = Buffer.concat([
    mlkemCt,
    ephPubRaw,
    randomness.iv,
    sealDek(dek, key, randomness.iv),
  ]).toString('base64');
  return {
    v: ENVELOPE_V2,
    alg: KEK_ALG_HYBRID,
    kek: kek.version,
    wrapped_key: wrapped,
  };
}

function segmentNonce(
  prefix: Buffer,
  index: number,
  isLast: boolean,
): Buffer {
  const nonce = Buffer.alloc(NONCE_LEN);
  prefix.copy(nonce, 0, 0, NONCE_PREFIX_LEN);
  nonce.writeUInt32BE(index, NONCE_PREFIX_LEN);
  nonce.writeUInt8(isLast ? 1 : 0, NONCE_PREFIX_LEN + 4);
  return nonce;
}

/**
 * Stream-encrypt `srcPath` into a DCDE container at `destPath` using `dek`, in
 * constant memory (one chunk buffered at a time). `kekVersion` is written into
 * the header (mirrors the wrapped-key's KEK version).
 */
export async function encryptFileToPath(
  srcPath: string,
  destPath: string,
  dek: Buffer,
  kekVersion: number,
  chunkSize: number = CHUNK_SIZE,
): Promise<void> {
  if (dek.length !== DEK_LEN) {
    throw new Error(`DEK must be ${DEK_LEN} bytes`);
  }
  const { size } = await stat(srcPath);
  const noncePrefix = randomBytes(NONCE_PREFIX_LEN);

  const header = Buffer.alloc(17);
  MAGIC.copy(header, 0);
  header.writeUInt8(CONTAINER_VERSION, 4);
  header.writeUInt8(kekVersion, 5);
  header.writeUInt32BE(chunkSize, 6);
  noncePrefix.copy(header, 10);

  const input = await open(srcPath, 'r');
  const output = await open(destPath, 'w');
  try {
    await output.write(header);
    const buf = Buffer.alloc(chunkSize);
    let index = 0;
    let readTotal = 0;
    // size 0 → no segments (matches the API's empty-input handling).
    while (readTotal < size) {
      const { bytesRead } = await input.read(buf, 0, chunkSize, null);
      if (bytesRead === 0) break;
      readTotal += bytesRead;
      const isLast = readTotal >= size;
      const cipher = createCipheriv(
        'aes-256-gcm',
        dek,
        segmentNonce(noncePrefix, index, isLast),
      );
      const ct = Buffer.concat([
        cipher.update(buf.subarray(0, bytesRead)),
        cipher.final(),
      ]);
      await output.write(ct);
      await output.write(cipher.getAuthTag());
      index += 1;
      if (isLast) break;
    }
  } finally {
    await input.close();
    await output.close();
  }
}

/**
 * In-memory twin of {@link encryptFileToPath}: encrypt `plaintext` into a DCDE
 * container Buffer using `dek`. Byte-identical wire format (same 17-byte header,
 * same per-segment nonce/tag scheme), for payloads already held in memory (flow
 * zips, the env map). A payload no larger than `chunkSize` is a single segment.
 */
export function encryptToContainer(
  plaintext: Buffer,
  dek: Buffer,
  kekVersion: number,
  chunkSize: number = CHUNK_SIZE,
): Buffer {
  if (dek.length !== DEK_LEN) {
    throw new Error(`DEK must be ${DEK_LEN} bytes`);
  }
  const noncePrefix = randomBytes(NONCE_PREFIX_LEN);

  const header = Buffer.alloc(17);
  MAGIC.copy(header, 0);
  header.writeUInt8(CONTAINER_VERSION, 4);
  header.writeUInt8(kekVersion, 5);
  header.writeUInt32BE(chunkSize, 6);
  noncePrefix.copy(header, 10);

  const parts: Buffer[] = [header];
  // size 0 → no segments (matches encryptFileToPath / the API's empty input).
  let index = 0;
  let offset = 0;
  while (offset < plaintext.length) {
    const end = Math.min(offset + chunkSize, plaintext.length);
    const isLast = end >= plaintext.length;
    const cipher = createCipheriv(
      'aes-256-gcm',
      dek,
      segmentNonce(noncePrefix, index, isLast),
    );
    const ct = Buffer.concat([
      cipher.update(plaintext.subarray(offset, end)),
      cipher.final(),
    ]);
    parts.push(ct, cipher.getAuthTag());
    offset = end;
    index += 1;
  }
  return Buffer.concat(parts);
}

/**
 * Encrypt a flow zip buffer with its own per-upload DEK. Returns the ciphertext
 * (a DCDE container) plus the envelope for `uploads.metadata.enc`. `uploads.sha`
 * must be recomputed from the returned ciphertext by the caller.
 */
export function encryptFlowBuffer(
  buffer: Buffer,
  kek: KekPublicKey,
): { ciphertext: Buffer; enc: BinaryEnvelope } {
  const dek = generateDek();
  const enc = wrapDek(dek, kek);
  const ciphertext = encryptToContainer(buffer, dek, kek.version);
  return { ciphertext, enc };
}

/**
 * Encrypt the `--env KEY=VALUE` map with its own per-submission DEK into the
 * `results.env.enc` envelope (#1152). The full map is serialized, encrypted as a
 * single-segment container, and carried inline as base64 `ciphertext`.
 */
export function encryptEnv(
  env: Record<string, string>,
  kek: KekPublicKey,
): EnvEnvelope {
  const dek = generateDek();
  const wrapped = wrapDek(dek, kek);
  const container = encryptToContainer(
    Buffer.from(JSON.stringify(env), 'utf8'),
    dek,
    kek.version,
  );
  return { ...wrapped, ciphertext: container.toString('base64') };
}

/** Generate a fresh per-upload DEK. */
export function generateDek(): Buffer {
  return randomBytes(DEK_LEN);
}
