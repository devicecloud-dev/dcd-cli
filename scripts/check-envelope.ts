/**
 * Checks this runtime builds the hybrid (`v: 2`, x25519-mlkem768) upload
 * envelope wrap byte for byte:
 *
 *   bun scripts/check-envelope.ts
 *
 * It rebuilds the known-answer vector in test/fixtures/envelope-v2/ with the
 * CLI's own wrap code and compares it with the pinned hashes. CI runs it on the
 * Bun pinned in .bun-version, the runtime compiled into the release binaries:
 * ML-KEM comes from @noble/post-quantum there, while X25519, HKDF and AES-GCM
 * come from the runtime's node:crypto, so this is what proves they agree.
 */
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';

import { KEK_ALG_HYBRID, wrapDekHybridWith } from '../src/utils/envelope.js';
import { KNOWN_ANSWER } from '../test/fixtures/envelope-v2/known-answer.js';

const PKCS8_X25519_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI_X25519_PREFIX_LEN = 12;

function runtimeName(): string {
  const versions = process.versions as { bun?: string; node: string };
  return versions.bun ? `bun ${versions.bun}` : `node ${versions.node}`;
}

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

const mlkem = Buffer.from(ml_kem768.keygen(KNOWN_ANSWER.mlkemSeed).publicKey);
const x25519 = createPublicKey(
  createPrivateKey({
    format: 'der',
    key: Buffer.concat([PKCS8_X25519_PREFIX, KNOWN_ANSWER.x25519Priv]),
    type: 'pkcs8',
  }),
)
  .export({ format: 'der', type: 'spki' })
  .subarray(SPKI_X25519_PREFIX_LEN);

const envelope = wrapDekHybridWith(
  KNOWN_ANSWER.dek,
  { alg: KEK_ALG_HYBRID, mlkem, version: KNOWN_ANSWER.version, x25519 },
  {
    ephemeralPrivate: KNOWN_ANSWER.ephemeralPriv,
    iv: KNOWN_ANSWER.iv,
    mlkemRandomness: KNOWN_ANSWER.mlkemRandomness,
  },
);

const problems: string[] = [];
const kekSha = sha256(Buffer.concat([mlkem, x25519]));
if (kekSha !== KNOWN_ANSWER.kekPublicSha256) {
  problems.push(`KEK public key SHA-256 is ${kekSha}, expected ${KNOWN_ANSWER.kekPublicSha256}`);
}
const wrappedSha = sha256(Buffer.from(envelope.wrapped_key, 'base64'));
if (wrappedSha !== KNOWN_ANSWER.wrappedSha256) {
  problems.push(`wrapped_key SHA-256 is ${wrappedSha}, expected ${KNOWN_ANSWER.wrappedSha256}`);
}
if (envelope.v !== 2 || envelope.alg !== KEK_ALG_HYBRID || envelope.kek !== KNOWN_ANSWER.version) {
  problems.push(`envelope header is ${JSON.stringify({ alg: envelope.alg, kek: envelope.kek, v: envelope.v })}`);
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`✗ ${problem}`);
  console.error(`${runtimeName()} does not build the x25519-mlkem768 envelope wrap byte for byte.`);
  process.exit(1);
}
console.log(`${runtimeName()}: x25519-mlkem768 envelope wrap matches the known answer`);
