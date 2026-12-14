import { expect } from 'chai';

import { resetCliConfigCache } from '../../src/config/cli-config.js';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  KEK_ALG_HYBRID,
  encryptEnv,
  encryptFileToPath,
  encryptFlowBuffer,
  generateDek,
  resolveKekPublicKey,
  wrapDek,
  wrapDekHybridWith,
} from '../../src/utils/envelope.js';
import { KNOWN_ANSWER } from '../fixtures/envelope-v2/known-answer.js';
import {
  type HybridKek,
  mlkemPublicFromSeed,
  nodeHasMlKem,
  rawHybridKek,
  rawX25519,
  refDecryptContainer,
  refUnwrapDek,
  refUnwrapDekV2,
} from '../helpers/envelope-reference.js';

describe('binary envelope encryption (#1138)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'dcd-enc-test-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    delete process.env.DCD_BINARY_KEK_PUBLIC;
  });

  const sizes: Array<[string, number]> = [
    ['sub-chunk', 500],
    ['exactly one chunk', 1024],
    ['one chunk + 1 byte', 1025],
    ['several chunks + remainder', 4096 + 321],
  ];

  for (const [label, size] of sizes) {
    it(`encrypts ${label} payloads into a DCDE container the platform decrypt recovers`, async () => {
      const plaintext = randomBytes(size);
      const src = path.join(dir, 'plain.bin');
      const dest = path.join(dir, 'cipher.enc');
      await writeFile(src, plaintext);

      const dek = generateDek();
      await encryptFileToPath(src, dest, dek, 1, 1024); // small chunk → multi-segment

      const ciphertext = await readFile(dest);
      expect(refDecryptContainer(ciphertext, dek).equals(plaintext)).to.equal(
        true,
      );
    });
  }

  it('round-trips the wikipedia.apk fixture at the 1 MiB default chunk size', async () => {
    const apk = await readFile(
      new URL('../fixtures/wikipedia.apk', import.meta.url),
    );
    const src = path.join(dir, 'wikipedia.apk');
    const dest = path.join(dir, 'wikipedia.apk.enc');
    await writeFile(src, apk);

    const dek = generateDek();
    await encryptFileToPath(src, dest, dek, 1);

    const ciphertext = await readFile(dest);
    // Ciphertext must differ from plaintext and be recoverable byte-for-byte.
    expect(ciphertext.subarray(0, 4).toString('ascii')).to.equal('DCDE');
    expect(refDecryptContainer(ciphertext, dek).equals(apk)).to.equal(true);
  });

  it('detects tampering (GCM tag mismatch)', async () => {
    const src = path.join(dir, 'p.bin');
    const dest = path.join(dir, 'c.enc');
    await writeFile(src, randomBytes(3000));
    const dek = generateDek();
    await encryptFileToPath(src, dest, dek, 1, 1024);
    const ciphertext = await readFile(dest);
    ciphertext[25] ^= 0xff; // flip a ciphertext byte
    expect(() => refDecryptContainer(ciphertext, dek)).to.throw();
  });

  it('wraps a DEK that the matching KEK private key unwraps', async () => {
    const { privRaw, pubRaw } = rawX25519();
    process.env.DCD_BINARY_KEK_PUBLIC = `3:${pubRaw.toString('base64')}`;
    const kek = await resolveKekPublicKey('https://api.devicecloud.dev');
    expect(kek).to.not.equal(null);

    const dek = generateDek();
    const envelope = wrapDek(dek, kek!);
    expect(envelope.v).to.equal(1);
    expect(envelope.kek).to.equal(3);
    expect(refUnwrapDek(envelope.wrapped_key, privRaw).equals(dek)).to.equal(
      true,
    );
  });

  it('resolves the KEK public key the API publishes on /cli-config', async () => {
    const { privRaw, pubRaw } = rawX25519();
    const realFetch = globalThis.fetch;
    const requested: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      requested.push(String(input));
      return new Response(
        JSON.stringify({
          supabase_publishable_key: 'sb_publishable_x',
          binary_kek_public_key: { version: 4, key: pubRaw.toString('base64') },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      resetCliConfigCache();
      const kek = await resolveKekPublicKey('https://api.example.test/');
      expect(kek).to.not.equal(null);
      expect(kek!.version).to.equal(4);
      expect(kek!.x25519.equals(pubRaw)).to.equal(true);
      expect(requested).to.deep.equal(['https://api.example.test/cli-config']);

      const dek = generateDek();
      const envelope = wrapDek(dek, kek!);
      expect(envelope.kek).to.equal(4);
      expect(refUnwrapDek(envelope.wrapped_key, privRaw).equals(dek)).to.equal(
        true,
      );
    } finally {
      globalThis.fetch = realFetch;
      resetCliConfigCache();
    }
  });
});

describe('flow + env envelope encryption (#1151, #1152)', () => {
  afterEach(() => {
    delete process.env.DCD_BINARY_KEK_PUBLIC;
  });

  it('encryptFlowBuffer produces a container the platform decrypts to the original zip', async () => {
    const { privRaw, pubRaw } = rawX25519();
    process.env.DCD_BINARY_KEK_PUBLIC = `2:${pubRaw.toString('base64')}`;
    const kek = (await resolveKekPublicKey('https://api.dev.devicecloud.dev'))!;

    const zip = randomBytes(5000);
    const { ciphertext, enc } = encryptFlowBuffer(zip, kek);

    expect(enc.v).to.equal(1);
    expect(enc.kek).to.equal(2);
    expect(ciphertext.subarray(0, 4).toString('ascii')).to.equal('DCDE');
    const dek = refUnwrapDek(enc.wrapped_key, privRaw);
    expect(refDecryptContainer(ciphertext, dek).equals(zip)).to.equal(true);
  });

  it('encryptEnv produces an inline envelope the platform decrypts back to the map', async () => {
    const { privRaw, pubRaw } = rawX25519();
    process.env.DCD_BINARY_KEK_PUBLIC = `1:${pubRaw.toString('base64')}`;
    const kek = (await resolveKekPublicKey('https://api.dev.devicecloud.dev'))!;

    const env = { API_TOKEN: 'secret', PASSWORD: 'p@ss word=1', EMPTY: '' };
    const enc = encryptEnv(env, kek);

    expect(enc.v).to.equal(1);
    expect(enc.kek).to.equal(1);
    // API unwraps the DEK from wrapped_key; runner decrypts the inline blob.
    const dek = refUnwrapDek(enc.wrapped_key, privRaw);
    const plain = refDecryptContainer(Buffer.from(enc.ciphertext, 'base64'), dek);
    expect(JSON.parse(plain.toString('utf8'))).to.deep.equal(env);
  });

  it('gives the flow zip and env their own distinct DEKs', async () => {
    const { pubRaw } = rawX25519();
    process.env.DCD_BINARY_KEK_PUBLIC = `1:${pubRaw.toString('base64')}`;
    const kek = (await resolveKekPublicKey('https://api.dev.devicecloud.dev'))!;

    const flow = encryptFlowBuffer(randomBytes(100), kek);
    const env = encryptEnv({ A: 'b' }, kek);
    // Independent sealed boxes → the wrapped keys must differ.
    expect(flow.enc.wrapped_key).to.not.equal(env.wrapped_key);
  });
});

describe('hybrid x25519-mlkem768 wrap (envelope v2)', () => {
  afterEach(() => {
    delete process.env.DCD_BINARY_KEK_PUBLIC;
  });

  async function hybridKekFromOverride(version: number, kek: HybridKek) {
    process.env.DCD_BINARY_KEK_PUBLIC = `${version}:${kek.pubRaw.toString('base64')}`;
    const resolved = await resolveKekPublicKey('https://api.devicecloud.dev');
    expect(resolved?.alg).to.equal(KEK_ALG_HYBRID);
    return resolved!;
  }

  it('wraps a DEK that only the matching hybrid KEK unwraps', async () => {
    const kek = rawHybridKek();
    const resolved = await hybridKekFromOverride(5, kek);

    const dek = generateDek();
    const envelope = wrapDek(dek, resolved);
    expect(envelope).to.have.keys(['v', 'alg', 'kek', 'wrapped_key']);
    expect(envelope.v).to.equal(2);
    expect(envelope.alg).to.equal('x25519-mlkem768');
    expect(envelope.kek).to.equal(5);
    expect(Buffer.from(envelope.wrapped_key, 'base64')).to.have.length(1180);
    expect(refUnwrapDekV2(envelope.wrapped_key, kek).equals(dek)).to.equal(true);
  });

  it('needs both private halves: the wrong ML-KEM or the wrong X25519 key fails', async () => {
    const kek = rawHybridKek();
    const other = rawHybridKek();
    const envelope = wrapDek(generateDek(), await hybridKekFromOverride(1, kek));

    expect(() =>
      refUnwrapDekV2(envelope.wrapped_key, { ...kek, mlkemSeed: other.mlkemSeed }),
    ).to.throw();
    expect(() =>
      refUnwrapDekV2(envelope.wrapped_key, { ...kek, x25519PrivRaw: other.x25519PrivRaw }),
    ).to.throw();
  });

  it('draws fresh randomness for every wrap', async () => {
    const resolved = await hybridKekFromOverride(1, rawHybridKek());
    const dek = generateDek();
    const a = Buffer.from(wrapDek(dek, resolved).wrapped_key, 'base64');
    const b = Buffer.from(wrapDek(dek, resolved).wrapped_key, 'base64');
    expect(a.subarray(0, 1088).equals(b.subarray(0, 1088))).to.equal(false); // ML-KEM ct
    expect(a.subarray(1088, 1120).equals(b.subarray(1088, 1120))).to.equal(false); // eph pub
    expect(a.subarray(1120, 1132).equals(b.subarray(1120, 1132))).to.equal(false); // iv
  });

  it('keeps the v1 X25519 envelope exactly as it was (no alg field)', async () => {
    const { pubRaw } = rawX25519();
    process.env.DCD_BINARY_KEK_PUBLIC = `1:${pubRaw.toString('base64')}`;
    const kek = (await resolveKekPublicKey('https://api.devicecloud.dev'))!;
    expect(kek.alg).to.equal('x25519');
    const envelope = wrapDek(generateDek(), kek);
    expect(envelope).to.have.keys(['v', 'kek', 'wrapped_key']);
    expect(Buffer.from(envelope.wrapped_key, 'base64')).to.have.length(92);
  });

  it('encrypts a flow zip and the env map under v2, in the same version-1 container', async () => {
    const kek = rawHybridKek();
    const resolved = await hybridKekFromOverride(9, kek);

    const zip = randomBytes(5000);
    const flow = encryptFlowBuffer(zip, resolved);
    expect(flow.enc).to.include({ v: 2, alg: 'x25519-mlkem768', kek: 9 });
    expect(flow.ciphertext.subarray(0, 4).toString('ascii')).to.equal('DCDE');
    expect(flow.ciphertext.readUInt8(4)).to.equal(1); // container version: unchanged
    expect(flow.ciphertext.readUInt8(5)).to.equal(9); // KEK version
    const flowDek = refUnwrapDekV2(flow.enc.wrapped_key, kek);
    expect(refDecryptContainer(flow.ciphertext, flowDek).equals(zip)).to.equal(true);

    const env = { API_TOKEN: 'secret', EMPTY: '' };
    const sealed = encryptEnv(env, resolved);
    expect(sealed).to.have.keys(['v', 'alg', 'kek', 'wrapped_key', 'ciphertext']);
    expect(sealed).to.include({ v: 2, alg: 'x25519-mlkem768', kek: 9 });
    const envDek = refUnwrapDekV2(sealed.wrapped_key, kek);
    const plain = refDecryptContainer(Buffer.from(sealed.ciphertext, 'base64'), envDek);
    expect(JSON.parse(plain.toString('utf8'))).to.deep.equal(env);
  });

  it('encrypts a binary file under v2', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'dcd-enc-v2-'));
    try {
      const kek = rawHybridKek();
      const resolved = await hybridKekFromOverride(3, kek);
      const plaintext = randomBytes(4096 + 17);
      const src = path.join(dir, 'app.bin');
      const dest = path.join(dir, 'app.enc');
      await writeFile(src, plaintext);

      const dek = generateDek();
      const envelope = wrapDek(dek, resolved);
      await encryptFileToPath(src, dest, dek, resolved.version, 1024);

      const unwrapped = refUnwrapDekV2(envelope.wrapped_key, kek);
      expect(refDecryptContainer(await readFile(dest), unwrapped).equals(plaintext)).to.equal(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('matches the known-answer vector', () => {
    const kek = rawHybridKek({
      mlkemSeed: KNOWN_ANSWER.mlkemSeed,
      x25519PrivRaw: KNOWN_ANSWER.x25519Priv,
    });
    const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    expect(sha256(kek.pubRaw)).to.equal(KNOWN_ANSWER.kekPublicSha256);

    const envelope = wrapDekHybridWith(
      KNOWN_ANSWER.dek,
      {
        alg: KEK_ALG_HYBRID,
        mlkem: kek.pubRaw.subarray(0, 1184),
        version: KNOWN_ANSWER.version,
        x25519: kek.pubRaw.subarray(1184),
      },
      {
        ephemeralPrivate: KNOWN_ANSWER.ephemeralPriv,
        iv: KNOWN_ANSWER.iv,
        mlkemRandomness: KNOWN_ANSWER.mlkemRandomness,
      },
    );
    expect(sha256(Buffer.from(envelope.wrapped_key, 'base64'))).to.equal(
      KNOWN_ANSWER.wrappedSha256,
    );
    expect(refUnwrapDekV2(envelope.wrapped_key, kek).equals(KNOWN_ANSWER.dek)).to.equal(true);
  });

  (nodeHasMlKem ? it : it.skip)(
    'agrees with OpenSSL on the ML-KEM-768 public key for a seed',
    () => {
      const seed = randomBytes(64);
      expect(
        Buffer.from(ml_kem768.keygen(seed).publicKey).equals(mlkemPublicFromSeed(seed)),
      ).to.equal(true);
    },
  );
});
