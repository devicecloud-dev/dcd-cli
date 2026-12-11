/**
 * Known-answer inputs for the `v: 2` hybrid (x25519-mlkem768) DEK wrap.
 *
 * Every input is a fixed byte pattern, so anyone can rebuild the vector from
 * this file alone, and only SHA-256s of the results are pinned:
 *
 * - `kekPublicSha256`: of the 1216-byte KEK public key
 *   (`ML-KEM-768 keygen(mlkemSeed).ek ‖ X25519(x25519Priv).pub`).
 * - `wrappedSha256`: of the decoded 1180-byte `wrapped_key` that wrapping `dek`
 *   with that KEK and the given ephemeral key, ML-KEM randomness and IV gives.
 *
 * Used by test/unit/envelope.test.ts and by scripts/check-envelope.ts, which CI
 * runs on the Bun compiled into the release binaries. Fixed randomness is for
 * this vector only: a real wrap must never reuse any of it.
 */
export const KNOWN_ANSWER = {
  version: 7,
  mlkemSeed: Buffer.alloc(64, 0x11),
  x25519Priv: Buffer.alloc(32, 0x22),
  ephemeralPriv: Buffer.alloc(32, 0x33),
  mlkemRandomness: Buffer.alloc(32, 0x44),
  iv: Buffer.alloc(12, 0x55),
  dek: Buffer.alloc(32, 0x66),
  kekPublicSha256: '3ffa31bf187fd35cb370d365f39406c37ca0e021601f97ce51b4f45e4c3a7b61',
  wrappedSha256: 'ab9b9296ecb606013b5c33e7e54becb7cb68aaebe4e8688761a29580dadbd3e7',
} as const;
