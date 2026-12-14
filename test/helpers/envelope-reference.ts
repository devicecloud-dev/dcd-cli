import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { expect } from 'chai';
import * as nodeCrypto from 'node:crypto';
import {
  type KeyObject,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';

/**
 * Reference implementation of the platform *decrypt* half of the upload
 * envelope: the API unwraps the DEK and the runner decrypts the container. If
 * the CLI's ciphertext round-trips through this, it is byte-compatible with
 * the platform.
 */
const SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const HKDF_INFO = Buffer.from('dcd-binary-dek-wrap-v1', 'ascii');
const HKDF_INFO_V2 = Buffer.from('dcd-binary-dek-wrap-v2', 'ascii');
/** PKCS#8 of an ML-KEM-768 private key in seed-only form, minus the 64-byte seed. */
const MLKEM768_SEED_PKCS8_PREFIX = Buffer.from(
  '3054020100300b060960864801650304040204428040',
  'hex',
);

type NodeKem = {
  decapsulate?: (key: KeyObject, ciphertext: Uint8Array) => Buffer;
};

/**
 * Whether this Node does ML-KEM itself (24.7+). Then the reference below runs
 * ML-KEM through OpenSSL, independently of the noble code the CLI ships; on
 * older Node it has to fall back to noble for that one step.
 */
export const nodeHasMlKem =
  typeof (nodeCrypto as NodeKem).decapsulate === 'function';

/** Decrypt a DCDE container with its DEK. */
export function refDecryptContainer(ciphertext: Buffer, dek: Buffer): Buffer {
  expect(ciphertext.subarray(0, 4).toString('ascii')).to.equal('DCDE');
  expect(ciphertext.readUInt8(4)).to.equal(1); // container version
  const chunkSize = ciphertext.readUInt32BE(6);
  const noncePrefix = ciphertext.subarray(10, 17);
  const body = ciphertext.subarray(17);
  const segBytes = chunkSize + 16;

  const out: Buffer[] = [];
  let off = 0;
  let index = 0;
  while (off < body.length) {
    const end = Math.min(off + segBytes, body.length);
    const seg = body.subarray(off, end);
    const isLast = end >= body.length;
    const ct = seg.subarray(0, seg.length - 16);
    const tag = seg.subarray(seg.length - 16);
    const nonce = Buffer.alloc(12);
    noncePrefix.copy(nonce, 0, 0, 7);
    nonce.writeUInt32BE(index, 7);
    nonce.writeUInt8(isLast ? 1 : 0, 11);
    const d = createDecipheriv('aes-256-gcm', dek, nonce);
    d.setAuthTag(tag);
    out.push(Buffer.concat([d.update(ct), d.final()]));
    off = end;
    index += 1;
  }
  return Buffer.concat(out);
}

/** Unwrap a DEK with the KEK's raw 32-byte X25519 private key. */
export function refUnwrapDek(wrappedB64: string, kekPrivRaw: Buffer): Buffer {
  const kekPriv = createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, kekPrivRaw]),
    format: 'der',
    type: 'pkcs8',
  });
  const blob = Buffer.from(wrappedB64, 'base64');
  const ephPubRaw = blob.subarray(0, 32);
  const iv = blob.subarray(32, 44);
  const ct = blob.subarray(44, 76);
  const tag = blob.subarray(76, 92);
  const ephPub = createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, ephPubRaw]),
    format: 'der',
    type: 'spki',
  });
  const shared = diffieHellman({ privateKey: kekPriv, publicKey: ephPub });
  const key = Buffer.from(
    hkdfSync('sha256', shared, Buffer.alloc(0), HKDF_INFO, 32),
  );
  const d = createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}

/** A throwaway X25519 key pair, as raw 32-byte keys. */
export function rawX25519(): { privRaw: Buffer; pubRaw: Buffer } {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  return {
    pubRaw: publicKey
      .export({ type: 'spki', format: 'der' })
      .subarray(SPKI_PREFIX.length),
    privRaw: privateKey
      .export({ type: 'pkcs8', format: 'der' })
      .subarray(PKCS8_PREFIX.length),
  };
}

/**
 * A hybrid ML-KEM-768 + X25519 KEK: its 1216-byte public key as the API
 * publishes it (`mlkem_pk ‖ x25519_pk`), and the private halves the API keeps
 * (the 64-byte FIPS 203 seed `d ‖ z`, and the raw X25519 key).
 */
export interface HybridKek {
  pubRaw: Buffer;
  mlkemSeed: Buffer;
  x25519PrivRaw: Buffer;
}

function x25519PubFromPrivRaw(privRaw: Buffer): Buffer {
  return createPublicKey(
    createPrivateKey({
      key: Buffer.concat([PKCS8_PREFIX, privRaw]),
      format: 'der',
      type: 'pkcs8',
    }),
  )
    .export({ type: 'spki', format: 'der' })
    .subarray(SPKI_PREFIX.length);
}

function mlkemPrivateFromSeed(seed: Buffer): KeyObject {
  return createPrivateKey({
    key: Buffer.concat([MLKEM768_SEED_PKCS8_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
}

/** The ML-KEM-768 encapsulation key for `seed`, from OpenSSL when it can. */
export function mlkemPublicFromSeed(seed: Buffer): Buffer {
  if (!nodeHasMlKem) return Buffer.from(ml_kem768.keygen(seed).publicKey);
  const jwk = createPublicKey(mlkemPrivateFromSeed(seed)).export({
    format: 'jwk',
  }) as { pub: string };
  return Buffer.from(jwk.pub, 'base64url');
}

/** A hybrid KEK from fixed seeds (random ones when left out). */
export function rawHybridKek(
  seeds: { mlkemSeed?: Buffer; x25519PrivRaw?: Buffer } = {},
): HybridKek {
  const mlkemSeed = seeds.mlkemSeed ?? randomBytes(64);
  const x25519PrivRaw = seeds.x25519PrivRaw ?? rawX25519().privRaw;
  return {
    mlkemSeed,
    pubRaw: Buffer.concat([
      mlkemPublicFromSeed(mlkemSeed),
      x25519PubFromPrivRaw(x25519PrivRaw),
    ]),
    x25519PrivRaw,
  };
}

/** Unwrap a `v: 2` (x25519-mlkem768) wrapped DEK with the KEK's private halves. */
export function refUnwrapDekV2(wrappedB64: string, kek: HybridKek): Buffer {
  const blob = Buffer.from(wrappedB64, 'base64');
  expect(blob.length).to.equal(1180);
  const mlkemCt = blob.subarray(0, 1088);
  const ephPubRaw = blob.subarray(1088, 1120);
  const iv = blob.subarray(1120, 1132);
  const ct = blob.subarray(1132, 1164);
  const tag = blob.subarray(1164, 1180);

  const ssM = nodeHasMlKem
    ? Buffer.from(
        (nodeCrypto as Required<NodeKem>).decapsulate(
          mlkemPrivateFromSeed(kek.mlkemSeed),
          mlkemCt,
        ),
      )
    : Buffer.from(
        ml_kem768.decapsulate(
          mlkemCt,
          ml_kem768.keygen(kek.mlkemSeed).secretKey,
        ),
      );
  const ssX = diffieHellman({
    privateKey: createPrivateKey({
      key: Buffer.concat([PKCS8_PREFIX, kek.x25519PrivRaw]),
      format: 'der',
      type: 'pkcs8',
    }),
    publicKey: createPublicKey({
      key: Buffer.concat([SPKI_PREFIX, ephPubRaw]),
      format: 'der',
      type: 'spki',
    }),
  });
  const kekX25519Pub = kek.pubRaw.subarray(1184);
  const key = Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.concat([ssM, ssX, ephPubRaw, kekX25519Pub]),
      Buffer.alloc(0),
      HKDF_INFO_V2,
      32,
    ),
  );
  const d = createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}
