import { expect } from 'chai';
import {
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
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
