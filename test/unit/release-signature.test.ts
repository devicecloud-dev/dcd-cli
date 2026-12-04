import { expect } from 'chai';
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  REQUIRED_RELEASE_ALGS,
  RELEASE_SIGNING_KEYS,
  type ReleaseKey,
} from '../../src/config/release-keys.js';
import {
  RELEASE_METADATA_MAX_BYTES,
  SIGNATURE_FILE_HEADER,
  checkReleaseKeys,
  parseSignatureFile,
  parseSums,
  releaseMessage,
  verifyReleaseSignature,
} from '../../src/utils/release-signature.js';
import { RELEASE_FIXTURES, readFixture } from '../helpers/release-fixture-server.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FIXTURE_KEYS = JSON.parse(
  fs.readFileSync(path.join(RELEASE_FIXTURES, 'keys.json'), 'utf8'),
) as Record<string, ReleaseKey>;
const P256_ONLY = ['ecdsa-p256-sha256'] as const;

/** Node 22 has no ML-DSA; Node 24+ and the Bun the binaries ship with do. */
const HAS_ML_DSA = (() => {
  try {
    generateKeyPairSync('ml-dsa-65' as Parameters<typeof generateKeyPairSync>[0]);
    return true;
  } catch {
    return false;
  }
})();

function needsMlDsa(this: Mocha.Context) {
  if (!HAS_ML_DSA) this.skip();
}

const stable = {
  sigFile: readFixture('stable', 'SHA256SUMS.sig'),
  sums: readFixture('stable', 'SHA256SUMS'),
  version: '9.9.0',
};
const beta = {
  sigFile: readFixture('beta', 'SHA256SUMS.sig'),
  sums: readFixture('beta', 'SHA256SUMS'),
  version: '9.9.1-beta.1',
};

function sigLines(file: Buffer): string[] {
  return file.toString('utf8').trimEnd().split('\n').slice(1);
}

function sigFileOf(...lines: string[]): Buffer {
  return Buffer.from(`${[SIGNATURE_FILE_HEADER, ...lines].join('\n')}\n`);
}

/** A P-256 key made for one test, with its ReleaseKey entry. */
function freshP256(scope: ReleaseKey['scope'] = 'stable') {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const key: ReleaseKey = {
    alg: 'ecdsa-p256-sha256',
    scope,
    spki: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  };
  const signLine = (keyId: string, version: string, sums: Buffer) => {
    const message = releaseMessage(version, createHash('sha256').update(sums).digest('hex'));
    const signature = sign('sha256', message, { key: privateKey, dsaEncoding: 'der' });
    return `ecdsa-p256-sha256 ${keyId} ${signature.toString('base64')}`;
  };
  return { key, signLine };
}

describe('release signatures', () => {
  describe('message', () => {
    it('is the documented three lines, each ending in LF', () => {
      expect(releaseMessage('5.17.0', 'ab'.repeat(32)).toString('utf8')).to.equal(
        `dcd-cli-release/v1\nversion=5.17.0\nsha256sums=${'ab'.repeat(32)}\n`,
      );
    });

    it('matches the one scripts/sign-release.mjs signs', async () => {
      const signer = await import('../../scripts/sign-release.mjs');
      const digest = 'cd'.repeat(32);
      expect(signer.releaseMessage('5.17.0-beta.2', digest)).to.deep.equal(
        releaseMessage('5.17.0-beta.2', digest),
      );
      expect(signer.SIGNATURE_FILE_HEADER).to.equal(SIGNATURE_FILE_HEADER);
    });
  });

  describe('golden vectors (test/fixtures/release-signature)', () => {
    it('verifies the stable release with both algorithms', function () {
      needsMlDsa.call(this);
      expect(verifyReleaseSignature({ ...stable, keys: FIXTURE_KEYS })).to.deep.equal({
        ok: true,
        keyIds: ['test-stable-p256-a', 'test-stable-mldsa65-a'],
      });
    });

    it('verifies the beta release with the beta keys', function () {
      needsMlDsa.call(this);
      expect(verifyReleaseSignature({ ...beta, keys: FIXTURE_KEYS })).to.deep.equal({
        ok: true,
        keyIds: ['test-beta-p256-a', 'test-beta-mldsa65-a'],
      });
    });

    it('verifies the P-256 signature on any runtime', () => {
      const p256Keys = { 'test-stable-p256-a': FIXTURE_KEYS['test-stable-p256-a'] };
      const result = verifyReleaseSignature({ ...stable, keys: p256Keys, requiredAlgs: P256_ONLY });
      expect(result).to.deep.equal({ ok: true, keyIds: ['test-stable-p256-a'] });
    });

    it('lists the fixture assets in SHA256SUMS', () => {
      expect(parseSums(stable.sums).map((entry) => entry.asset)).to.include.members([
        'dcd-darwin-arm64',
        'dcd-linux-x64',
        'dcd-windows-x64.exe',
      ]);
    });
  });

  describe('refuses', () => {
    const p256Keys = { 'test-stable-p256-a': FIXTURE_KEYS['test-stable-p256-a'] };
    const check = (overrides: Partial<Parameters<typeof verifyReleaseSignature>[0]>) =>
      verifyReleaseSignature({ ...stable, keys: p256Keys, requiredAlgs: P256_ONLY, ...overrides });

    it('an altered SHA256SUMS', () => {
      const sums = Buffer.from(stable.sums);
      sums[3] ^= 1;
      expect(check({ sums })).to.deep.include({ ok: false });
    });

    it('the same files under another version', () => {
      const result = check({ version: '9.9.1' });
      expect(result.ok).to.equal(false);
      expect(result).to.have.property('reason').that.includes('does not match');
    });

    it('a version with a leading v', () => {
      expect(check({ version: 'v9.9.0' })).to.deep.equal({ ok: false, reason: "'v9.9.0' is not a release version" });
    });

    it('a file missing a required algorithm', function () {
      needsMlDsa.call(this);
      const sigFile = sigFileOf(sigLines(stable.sigFile)[0]);
      expect(verifyReleaseSignature({ ...stable, keys: FIXTURE_KEYS, sigFile })).to.deep.equal({
        ok: false,
        reason: 'no ml-dsa-65 signature from a trusted key',
      });
    });

    it('a beta key on a stable version', () => {
      const keys = { 'test-beta-p256-a': FIXTURE_KEYS['test-beta-p256-a'] };
      const result = verifyReleaseSignature({ ...beta, keys, requiredAlgs: P256_ONLY, version: '9.9.1' });
      expect(result).to.deep.equal({ ok: false, reason: "beta key test-beta-p256-a can't sign stable version 9.9.1" });
    });

    it('a line whose algorithm is not its key’s', () => {
      const [line] = sigLines(stable.sigFile);
      const sigFile = sigFileOf(line.replace('ecdsa-p256-sha256', 'ml-dsa-65'));
      expect(check({ sigFile })).to.deep.equal({
        ok: false,
        reason: 'key test-stable-p256-a is a ecdsa-p256-sha256 key, but its line says ml-dsa-65',
      });
    });

    it('any failing line from a trusted key, even next to a good one', () => {
      const fresh = freshP256();
      const keys = { ...p256Keys, 'fresh-p256-a': fresh.key };
      const good = sigLines(stable.sigFile)[0];
      const wrong = fresh.signLine('fresh-p256-a', '9.9.9', stable.sums);
      const result = check({ keys, sigFile: sigFileOf(good, wrong) });
      expect(result).to.deep.equal({ ok: false, reason: 'the signature from fresh-p256-a does not match this release' });
    });

    it('a signature of the wrong length', () => {
      const sigFile = sigFileOf(`ecdsa-p256-sha256 test-stable-p256-a ${Buffer.alloc(100).toString('base64')}`);
      expect(check({ sigFile })).to.have.property('reason').that.includes('wrong length');
    });

    for (const [label, file, reason] of [
      ['a wrong header', 'dcd-cli-release-signature/v2\n', 'does not start with'],
      ['an extra field', `${SIGNATURE_FILE_HEADER}\necdsa-p256-sha256 test-stable-p256-a AAAA extra\n`, 'does not have 3 fields'],
      ['a doubled space', `${SIGNATURE_FILE_HEADER}\necdsa-p256-sha256  test-stable-p256-a AAAA\n`, 'does not have 3 fields'],
      ['a CRLF line ending', `${SIGNATURE_FILE_HEADER}\r\n`, 'does not start with'],
      ['an invalid key id', `${SIGNATURE_FILE_HEADER}\necdsa-p256-sha256 Test_Key AAAA\n`, 'invalid key id'],
      ['non-canonical base64', `${SIGNATURE_FILE_HEADER}\necdsa-p256-sha256 k AAB=\n`, 'invalid signature'],
      ['a blank line', `${SIGNATURE_FILE_HEADER}\n\n`, 'does not have 3 fields'],
      ['too many lines', `${SIGNATURE_FILE_HEADER}\n${'x k AAAA\n'.repeat(17)}`, 'more than 16'],
      ['an oversize file', `${SIGNATURE_FILE_HEADER}\n${'A'.repeat(RELEASE_METADATA_MAX_BYTES)}`, 'larger than'],
    ] as const) {
      it(`a signature file with ${label}`, () => {
        const result = check({ sigFile: Buffer.from(file) });
        expect(result.ok).to.equal(false);
        expect(result).to.have.property('reason').that.includes(reason);
      });
    }
  });

  describe('accepts', () => {
    const p256Keys = { 'test-stable-p256-a': FIXTURE_KEYS['test-stable-p256-a'] };

    it('a final line with no LF', () => {
      const sigFile = Buffer.from(stable.sigFile.toString('utf8').trimEnd());
      expect(verifyReleaseSignature({ ...stable, keys: p256Keys, requiredAlgs: P256_ONLY, sigFile }).ok).to.equal(true);
    });

    it('lines for keys and algorithms it does not know', () => {
      const sigFile = sigFileOf(
        'slh-dsa-shake-128s future-key-a AAAA',
        ...sigLines(stable.sigFile),
        'ecdsa-p256-sha256 stable-p256-z AAAA',
      );
      expect(verifyReleaseSignature({ ...stable, keys: p256Keys, requiredAlgs: P256_ONLY, sigFile }).ok).to.equal(true);
    });

    it('a stable key on a prerelease', () => {
      const fresh = freshP256('stable');
      const sigFile = sigFileOf(fresh.signLine('fresh-p256-a', '1.0.0-beta.1', stable.sums));
      const result = verifyReleaseSignature({
        keys: { 'fresh-p256-a': fresh.key },
        requiredAlgs: P256_ONLY,
        sigFile,
        sums: stable.sums,
        version: '1.0.0-beta.1',
      });
      expect(result).to.deep.equal({ ok: true, keyIds: ['fresh-p256-a'] });
    });
  });

  describe('parseSignatureFile', () => {
    it('decodes each line', () => {
      const parsed = parseSignatureFile(stable.sigFile);
      expect(parsed.ok).to.equal(true);
      if (!parsed.ok) return;
      expect(parsed.lines.map((line) => [line.alg, line.keyId, line.signature.length > 0])).to.deep.equal([
        ['ecdsa-p256-sha256', 'test-stable-p256-a', true],
        ['ml-dsa-65', 'test-stable-mldsa65-a', true],
      ]);
    });
  });

  describe('built-in keys', () => {
    const pemDir = path.join(ROOT, 'release-keys');
    const pemIds = fs.readdirSync(pemDir).map((file) => file.replace(/\.pem$/, '')).sort();

    it('requires one classical and one post-quantum signature', () => {
      expect([...REQUIRED_RELEASE_ALGS]).to.deep.equal(['ecdsa-p256-sha256', 'ml-dsa-65']);
    });

    it('has a PEM in release-keys/ for every key, and no other', () => {
      expect(pemIds).to.deep.equal(Object.keys(RELEASE_SIGNING_KEYS).sort());
      for (const id of pemIds) {
        const der = createPublicKey(fs.readFileSync(path.join(pemDir, `${id}.pem`))).export({ type: 'spki', format: 'der' });
        expect(der.toString('base64'), id).to.equal(RELEASE_SIGNING_KEYS[id].spki);
      }
    });

    it('names each key <scope>-<algorithm>-<letter>, matching its entry', () => {
      for (const [id, key] of Object.entries(RELEASE_SIGNING_KEYS)) {
        const match = id.match(/^(stable|beta)-(p256|mldsa65)-[a-z]$/);
        expect(match, id).to.not.equal(null);
        expect(key.scope, id).to.equal(match?.[1]);
        expect(key.alg, id).to.equal(match?.[2] === 'p256' ? 'ecdsa-p256-sha256' : 'ml-dsa-65');
      }
    });

    it('has a stable and a beta key for each algorithm', () => {
      for (const alg of REQUIRED_RELEASE_ALGS) {
        for (const scope of ['stable', 'beta']) {
          const found = Object.values(RELEASE_SIGNING_KEYS).some((key) => key.alg === alg && key.scope === scope);
          expect(found, `${scope} ${alg}`).to.equal(true);
        }
      }
    });

    it('loads every P-256 key on this runtime', () => {
      const p256 = Object.fromEntries(
        Object.entries(RELEASE_SIGNING_KEYS).filter(([, key]) => key.alg === 'ecdsa-p256-sha256'),
      );
      expect(checkReleaseKeys(p256)).to.deep.equal([]);
    });

    it('loads every ML-DSA key on a runtime that has ML-DSA', function () {
      needsMlDsa.call(this);
      expect(checkReleaseKeys()).to.deep.equal([]);
    });

    // From the keys in the source, not from file names: these ids are handed
    // to a shell. The test above holds the release-keys/ file names to the same list.
    const p256Ids = Object.keys(RELEASE_SIGNING_KEYS)
      .filter((id) => RELEASE_SIGNING_KEYS[id].alg === 'ecdsa-p256-sha256')
      .sort();

    it('embeds the same P-256 keys and scopes in install.sh', function () {
      if (process.platform === 'win32') this.skip();
      const script = fs.readFileSync(path.join(ROOT, 'install.sh'), 'utf8');
      const block = script.match(/# >>> release keys >>>[\s\S]*# <<< release keys <<</)?.[0];
      expect(block, 'release keys block').to.be.a('string');
      for (const id of p256Ids) {
        const pem = execFileSync('sh', ['-c', `${block}\nrelease_key_pem "$1"`, 'sh', id], { encoding: 'utf8' });
        expect(pem.trim(), id).to.equal(fs.readFileSync(path.join(pemDir, `${id}.pem`), 'utf8').trim());
        const scope = execFileSync('sh', ['-c', `${block}\nrelease_key_scope "$1"`, 'sh', id], { encoding: 'utf8' });
        expect(scope.trim(), id).to.equal(RELEASE_SIGNING_KEYS[id].scope);
      }
      const ids = [...block!.matchAll(/^ {4}([a-z0-9-]+)\) printf '%s\\n'/gm)].map((match) => match[1]);
      expect(ids.sort()).to.deep.equal(p256Ids);
    });

    it('embeds the same P-256 keys and scopes in install.ps1', () => {
      const script = fs.readFileSync(path.join(ROOT, 'install.ps1'), 'utf8');
      const block = script.match(/# >>> release keys >>>[\s\S]*# <<< release keys <<</)?.[0] ?? '';
      const entries = [...block.matchAll(/'([a-z0-9-]+)' = @\{ Scope = '(\w+)'; X = '([A-Za-z0-9+/=]+)'; Y = '([A-Za-z0-9+/=]+)' \}/g)];
      expect(entries.map((entry) => entry[1]).sort()).to.deep.equal(p256Ids);
      for (const [, id, scope, x, y] of entries) {
        const jwk = createPublicKey(fs.readFileSync(path.join(pemDir, `${id}.pem`))).export({ format: 'jwk' });
        expect(Buffer.from(x, 'base64').toString('base64url'), `${id} X`).to.equal(jwk.x);
        expect(Buffer.from(y, 'base64').toString('base64url'), `${id} Y`).to.equal(jwk.y);
        expect(scope, id).to.equal(RELEASE_SIGNING_KEYS[id].scope);
      }
    });
  });

  describe('scripts/sign-release.mjs', () => {
    type Signer = typeof import('../../scripts/sign-release.mjs');
    let signer: Signer;
    before(async () => {
      signer = await import('../../scripts/sign-release.mjs');
    });

    function makeKeys(channel: 'beta' | 'stable') {
      const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const pq = generateKeyPairSync('ml-dsa-65' as Parameters<typeof generateKeyPairSync>[0]);
      const pem = (key: typeof ec.privateKey, type: 'pkcs8' | 'spki') =>
        key.export({ type, format: 'pem' } as never) as unknown as string;
      const ids = { ec: `${channel}-p256-a`, pq: `${channel}-mldsa65-a` };
      const publicPems: Record<string, string> = {
        [ids.ec]: pem(ec.publicKey, 'spki'),
        [ids.pq]: pem(pq.publicKey, 'spki'),
      };
      const keys: Record<string, ReleaseKey> = {
        [ids.ec]: { alg: 'ecdsa-p256-sha256', scope: channel, spki: ec.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') },
        [ids.pq]: { alg: 'ml-dsa-65', scope: channel, spki: pq.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') },
      };
      return {
        keys,
        publicKeyPem: (keyId: string) => publicPems[keyId],
        signingKeys: [
          { keyId: ids.ec, privateKeyPem: pem(ec.privateKey, 'pkcs8') },
          { keyId: ids.pq, privateKeyPem: pem(pq.privateKey, 'pkcs8') },
        ],
      };
    }

    it('writes a file the CLI accepts', function () {
      needsMlDsa.call(this);
      const made = makeKeys('stable');
      const sigFile = signer.signRelease({
        channel: 'stable',
        keys: made.signingKeys,
        publicKeyPem: made.publicKeyPem,
        sums: stable.sums,
        version: '5.17.0',
      });
      expect(sigFile.startsWith(`${SIGNATURE_FILE_HEADER}\necdsa-p256-sha256 stable-p256-a `)).to.equal(true);
      const result = verifyReleaseSignature({
        keys: made.keys,
        sigFile: Buffer.from(sigFile),
        sums: stable.sums,
        version: '5.17.0',
      });
      expect(result).to.deep.equal({ ok: true, keyIds: ['stable-p256-a', 'stable-mldsa65-a'] });
    });

    it('refuses mistakes before signing', function () {
      needsMlDsa.call(this);
      const made = makeKeys('beta');
      const attempt = (overrides: Record<string, unknown>) => () =>
        signer.signRelease({
          channel: 'beta',
          keys: made.signingKeys,
          publicKeyPem: made.publicKeyPem,
          sums: stable.sums,
          version: '5.17.0-beta.1',
          ...overrides,
        });
      expect(attempt({})).to.not.throw();
      expect(attempt({ version: '5.17.0' })).to.throw('beta releases must be prereleases');
      expect(attempt({ channel: 'stable' })).to.throw("stable releases can't be prereleases");
      expect(attempt({ version: 'v5.17.0-beta.1' })).to.throw('is not a release version');
      expect(attempt({ channel: 'stable', version: '5.17.0' })).to.throw("is not a stable ecdsa-p256-sha256 key id");
      const other = makeKeys('beta');
      expect(attempt({ publicKeyPem: other.publicKeyPem })).to.throw('does not match release-keys/beta-p256-a.pem');
      expect(attempt({ keys: [...made.signingKeys].reverse() })).to.throw('is not a beta ecdsa-p256-sha256 key id');
    });
  });
});
