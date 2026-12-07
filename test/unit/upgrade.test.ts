import { expect } from 'chai';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { installRelease, resolveUpgradeVersion } from '../../src/commands/upgrade.js';
import type { ReleaseKey } from '../../src/config/release-keys.js';
import { RELEASE_FIXTURES, readFixture } from '../helpers/release-fixture-server.js';

/**
 * `dcd upgrade` replaces the running binary, so it must refuse anything whose
 * signature or checksum doesn't hold up, and leave the old binary alone when
 * it does. installRelease is driven here against the signed fixture releases
 * in test/fixtures/release-signature/, served through a stubbed fetch.
 */
const FIXTURE_KEYS = JSON.parse(
  fs.readFileSync(path.join(RELEASE_FIXTURES, 'keys.json'), 'utf8'),
) as Record<string, ReleaseKey>;
const ASSET = 'dcd-linux-x64';
const BASE = 'https://get.example.test';
const OLD_BINARY = Buffer.from('the binary that is running now');

/** Serves fixture release `dir` for every version, with optional changes. */
function fixtureFetch(
  dir: 'beta' | 'stable',
  change: { omit?: string[]; replace?: Record<string, Buffer | string>; status?: Record<string, number> } = {},
) {
  const requested: string[] = [];
  const impl = (async (input: unknown) => {
    const url = String(input);
    requested.push(url);
    const file = url.split('/').pop() ?? '';
    if (change.status?.[file]) return new Response('error', { status: change.status[file] });
    if (change.omit?.includes(file)) return new Response('Not Found', { status: 404 });
    const body = change.replace?.[file] ?? readFixture(dir, file);
    return new Response(Buffer.from(body), { status: 200 });
  }) as typeof fetch;
  return { impl, requested };
}

describe('dcd upgrade', () => {
  let work: string;
  let destination: string;

  beforeEach(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'dcd-upgrade-'));
    destination = path.join(work, 'dcd');
    fs.writeFileSync(destination, OLD_BINARY, { mode: 0o755 });
  });

  afterEach(() => {
    fs.rmSync(work, { recursive: true, force: true });
  });

  // The P-256 key alone, so these run on Node 22 too; release-signature.test.ts
  // covers both algorithms together.
  const P256 = {
    keys: { 'test-stable-p256-a': FIXTURE_KEYS['test-stable-p256-a'], 'test-beta-p256-a': FIXTURE_KEYS['test-beta-p256-a'] },
    requiredAlgs: ['ecdsa-p256-sha256'] as const,
  };

  async function upgrade(dir: 'beta' | 'stable', version: string, change = {}) {
    const fetched = fixtureFetch(dir, change);
    const attempt = installRelease({ asset: ASSET, base: BASE, destination, fetchImpl: fetched.impl, version, ...P256 });
    return { attempt, requested: fetched.requested };
  }

  async function refusal(promise: Promise<unknown>): Promise<string> {
    try {
      await promise;
    } catch (error) {
      // Whatever went wrong, the running binary is untouched and nothing is left beside it.
      expect(fs.readFileSync(destination)).to.deep.equal(OLD_BINARY);
      expect(fs.readdirSync(work)).to.deep.equal(['dcd']);
      return (error as Error).message;
    }
    throw new Error('expected the upgrade to be refused');
  }

  it('installs a release whose signature and checksum verify', async () => {
    const { attempt, requested } = await upgrade('stable', '9.9.0');
    expect(await attempt).to.deep.equal({ keyIds: ['test-stable-p256-a'] });
    expect(fs.readFileSync(destination)).to.deep.equal(readFixture('stable', ASSET));
    // The signature is checked before the binary is downloaded.
    expect(requested).to.deep.equal([
      `${BASE}/download/9.9.0/SHA256SUMS`,
      `${BASE}/download/9.9.0/SHA256SUMS.sig`,
      `${BASE}/download/9.9.0/${ASSET}`,
    ]);
    expect(fs.statSync(destination).mode & 0o111).to.not.equal(0);
  });

  it('installs a beta signed with a beta key', async () => {
    const { attempt } = await upgrade('beta', '9.9.1-beta.1');
    expect(await attempt).to.deep.equal({ keyIds: ['test-beta-p256-a'] });
  });

  it('refuses an altered SHA256SUMS without downloading the binary', async () => {
    const sums = Buffer.from(readFixture('stable', 'SHA256SUMS'));
    sums[0] ^= 1;
    const { attempt, requested } = await upgrade('stable', '9.9.0', { replace: { SHA256SUMS: sums } });
    expect(await refusal(attempt)).to.include('release 9.9.0 failed its signature check');
    expect(requested.some((url) => url.endsWith(ASSET))).to.equal(false);
  });

  it('refuses a binary that does not match the signed SHA256SUMS', async () => {
    const { attempt } = await upgrade('stable', '9.9.0', { replace: { [ASSET]: 'something else' } });
    expect(await refusal(attempt)).to.include(`Checksum mismatch for ${ASSET}`);
  });

  it('refuses a signed release served under another version', async () => {
    const { attempt } = await upgrade('stable', '9.9.5');
    expect(await refusal(attempt)).to.include('does not match this release');
  });

  it('refuses a beta-signed release offered as a stable version', async () => {
    const { attempt } = await upgrade('beta', '9.9.1');
    expect(await refusal(attempt)).to.include("beta key test-beta-p256-a can't sign stable version 9.9.1");
  });

  it('refuses a release with no signature, saying it may still be publishing', async () => {
    const { attempt } = await upgrade('stable', '9.9.0', { omit: ['SHA256SUMS.sig'] });
    expect(await refusal(attempt)).to.include('release 9.9.0 has no SHA256SUMS.sig yet');
  });

  it('refuses a release with no SHA256SUMS', async () => {
    const { attempt } = await upgrade('stable', '9.9.0', { omit: ['SHA256SUMS'] });
    expect(await refusal(attempt)).to.include('release 9.9.0 has no SHA256SUMS yet');
  });

  it('reports a server error on the signature as an error, not as unpublished', async () => {
    const { attempt } = await upgrade('stable', '9.9.0', { status: { 'SHA256SUMS.sig': 500 } });
    expect(await refusal(attempt)).to.include('HTTP 500');
  });

  it('refuses an oversized signature file', async () => {
    const { attempt } = await upgrade('stable', '9.9.0', { replace: { 'SHA256SUMS.sig': Buffer.alloc(70_000, 65) } });
    expect(await refusal(attempt)).to.include('is larger than');
  });

  it('refuses an asset missing from SHA256SUMS', async () => {
    const fetched = fixtureFetch('stable');
    const attempt = installRelease({
      asset: 'dcd-plan9-x64',
      base: BASE,
      destination,
      fetchImpl: fetched.impl,
      version: '9.9.0',
      ...P256,
    });
    expect(await refusal(attempt)).to.include('SHA256SUMS has no entry for dcd-plan9-x64');
  });

  it('refuses everything against the built-in keys, which never signed the fixtures', async () => {
    const fetched = fixtureFetch('stable');
    const attempt = installRelease({ asset: ASSET, base: BASE, destination, fetchImpl: fetched.impl, version: '9.9.0' });
    expect(await refusal(attempt)).to.include('failed its signature check');
  });

  describe('resolveUpgradeVersion', () => {
    it('drops a leading v', () => {
      expect(resolveUpgradeVersion('v5.17.0', 'stable')).to.equal('5.17.0');
    });

    it('takes a prerelease on the beta channel', () => {
      expect(resolveUpgradeVersion('5.17.0-beta.2', 'beta')).to.equal('5.17.0-beta.2');
    });

    it('refuses a prerelease on the stable channel', () => {
      expect(() => resolveUpgradeVersion('5.17.0-beta.2', 'stable')).to.throw('prerelease 5.17.0-beta.2 on the stable channel');
    });

    it('refuses anything that is not a release version', () => {
      for (const bad of ['5.17', '5.17.0/../x', '5.17.0\n', 'latest']) {
        expect(() => resolveUpgradeVersion(bad, 'beta'), JSON.stringify(bad)).to.throw('invalid version');
      }
    });
  });
});
