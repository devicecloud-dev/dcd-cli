import { expect } from 'chai';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  type FixtureServer,
  readFixture,
  startFixtureServer,
} from '../helpers/release-fixture-server.js';

/**
 * install.ps1's release-signature check, run by Windows PowerShell 5.1 and by
 * PowerShell 7 against a stand-in download host, with the script's release
 * keys swapped for the fixture keys and $FirstSigned for 9.0.0.
 *
 * Windows CI only: install.ps1 adds its install directory to the user's PATH
 * in the registry, which a developer's machine should not collect from tests.
 */
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FIRST_SIGNED = '9.0.0';
const ASSET = 'dcd-windows-x64.exe';
const FIXTURE_KEYS = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'test/fixtures/release-signature/keys.json'), 'utf8'),
) as Record<string, { scope: string; spki: string }>;

/** install.ps1 with the fixture P-256 keys in place of the release keys. */
function installerWithTestKeys(): string {
  const script = fs.readFileSync(path.join(ROOT, 'install.ps1'), 'utf8');
  const entries = ['test-stable-p256-a', 'test-beta-p256-a'].map((keyId) => {
    // A P-256 SPKI ends with the uncompressed point: 0x04, X, Y.
    const point = Buffer.from(FIXTURE_KEYS[keyId].spki, 'base64').subarray(-64);
    const x = point.subarray(0, 32).toString('base64');
    const y = point.subarray(32).toString('base64');
    return `    '${keyId}' = @{ Scope = '${FIXTURE_KEYS[keyId].scope}'; X = '${x}'; Y = '${y}' }`;
  });
  const block = ['# >>> release keys >>>', '$ReleaseKeys = @{', ...entries, '}', '# <<< release keys <<<'].join('\n');
  const swapped = script
    .replace(/# >>> release keys >>>[\s\S]*# <<< release keys <<</, block)
    .replace(/^\$FirstSigned = '.*'$/m, `$FirstSigned = '${FIRST_SIGNED}'`);
  expect(swapped).to.include('test-stable-p256-a').and.include(`$FirstSigned = '${FIRST_SIGNED}'`);
  return swapped;
}

const SHELLS = ['powershell', 'pwsh'].filter(
  (shell) => process.platform === 'win32' && spawnSync(shell, ['-NoProfile', '-Command', 'exit 0']).status === 0,
);

interface Run {
  installed: Buffer | null;
  output: string;
  status: null | number;
}

describe('install.ps1 release signature check', function () {
  if (process.platform !== 'win32' || !process.env.CI) return;
  this.timeout(120_000);

  let server: FixtureServer;
  let work: string;
  let script: string;

  before(async () => {
    server = await startFixtureServer();
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'dcd-install-ps1-'));
    script = path.join(work, 'install.ps1');
    fs.writeFileSync(script, installerWithTestKeys());
  });

  after(async () => {
    await server.close();
    fs.rmSync(work, { recursive: true, force: true });
  });

  beforeEach(() => {
    server.releases.clear();
    server.latest.stable = null;
    server.latest.beta = null;
  });

  async function install(shell: string, env: Record<string, string> = {}): Promise<Run> {
    const installDir = fs.mkdtempSync(path.join(work, 'bin-'));
    // Each shell builds its own PSModulePath, as in a fresh session. One
    // inherited from a PowerShell 7 parent (the CI step) points Windows
    // PowerShell 5.1 at PowerShell 7's modules, and Get-FileHash fails to load.
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath'),
    );
    const child = spawn(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], {
      env: {
        ...inherited,
        DCD_BETA: '',
        DCD_DOWNLOAD_BASE: server.url,
        DCD_INSTALL_DIR: installDir,
        DCD_REQUIRE_SIGNATURE: '',
        DCD_VERSION: '',
        ...env,
      },
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    const status = await new Promise<null | number>((resolve) => child.on('close', resolve));
    const target = path.join(installDir, 'dcd.exe');
    return { installed: fs.existsSync(target) ? fs.readFileSync(target) : null, output, status };
  }

  for (const shell of SHELLS) {
    describe(shell, () => {
      it('installs the latest stable release once its signature verifies', async () => {
        server.latest.stable = '9.9.0';
        server.releases.set('9.9.0', { dir: 'stable' });
        const run = await install(shell);
        expect(run.status, run.output).to.equal(0);
        expect(run.output).to.include('Release signature verified (test-stable-p256-a)');
        expect(run.installed).to.deep.equal(readFixture('stable', ASSET));
      });

      it('installs a beta signed with a beta key', async () => {
        server.latest.beta = '9.9.1-beta.1';
        server.releases.set('9.9.1-beta.1', { dir: 'beta' });
        const run = await install(shell, { DCD_BETA: '1' });
        expect(run.status, run.output).to.equal(0);
        expect(run.output).to.include('Release signature verified (test-beta-p256-a)');
      });

      it('refuses an altered SHA256SUMS', async () => {
        server.releases.set('9.9.0', { dir: 'stable', tamper: ['SHA256SUMS'] });
        const run = await install(shell, { DCD_VERSION: 'v9.9.0' });
        expect(run.status).to.not.equal(0);
        expect(run.output).to.include('does not match release 9.9.0');
        expect(run.installed).to.equal(null);
      });

      it('refuses a binary that does not match the signed SHA256SUMS', async () => {
        server.releases.set('9.9.0', { dir: 'stable', tamper: [ASSET] });
        const run = await install(shell, { DCD_VERSION: '9.9.0' });
        expect(run.status).to.not.equal(0);
        expect(run.output).to.include('Checksum mismatch');
        expect(run.installed).to.equal(null);
      });

      it('refuses a beta key on a stable version', async () => {
        server.releases.set('9.9.1', { dir: 'beta' });
        const run = await install(shell, { DCD_VERSION: '9.9.1' });
        expect(run.status).to.not.equal(0);
        expect(run.output).to.include("which can't sign a stable release");
      });

      it('refuses a missing signature on a version that should be signed', async () => {
        server.releases.set('9.9.0', { dir: 'stable', omit: ['SHA256SUMS.sig'] });
        const run = await install(shell, { DCD_VERSION: '9.9.0' });
        expect(run.status).to.not.equal(0);
        expect(run.output).to.include('has no SHA256SUMS.sig');
      });

      it('warns for a release from before signing, and refuses it under DCD_REQUIRE_SIGNATURE', async () => {
        server.releases.set('8.0.0', { dir: 'stable', omit: ['SHA256SUMS.sig'] });
        const relaxed = await install(shell, { DCD_VERSION: '8.0.0' });
        expect(relaxed.status, relaxed.output).to.equal(0);
        expect(relaxed.output).to.include('Release signature not checked');
        const strict = await install(shell, { DCD_REQUIRE_SIGNATURE: '1', DCD_VERSION: '8.0.0' });
        expect(strict.status).to.not.equal(0);
        expect(strict.output).to.include('DCD_REQUIRE_SIGNATURE is set');
      });

      // Only a version the user pinned may come from before signing: the
      // manifest that names the latest version is served by the same host as
      // the release files, so it can't choose to skip the signature.
      it('refuses an unsigned release that the stable channel names, even one from before signing', async () => {
        server.latest.stable = '8.0.0';
        server.releases.set('8.0.0', { dir: 'stable', omit: ['SHA256SUMS.sig'] });
        const run = await install(shell);
        expect(run.status).to.not.equal(0);
        expect(run.output).to.include('Release 8.0.0 has no SHA256SUMS.sig');
        expect(run.installed).to.equal(null);
      });

      it('refuses an unsigned prerelease that the beta channel names, even one from before signing', async () => {
        server.latest.beta = `${FIRST_SIGNED}-beta.1`;
        server.releases.set(`${FIRST_SIGNED}-beta.1`, { dir: 'beta', omit: ['SHA256SUMS.sig'] });
        const run = await install(shell, { DCD_BETA: '1' });
        expect(run.status).to.not.equal(0);
        expect(run.output).to.include(`Release ${FIRST_SIGNED}-beta.1 has no SHA256SUMS.sig`);
        expect(run.installed).to.equal(null);
      });

      it('treats a version number too large for [version] as signed', async () => {
        const huge = Array.from({ length: 3 }, () => '9'.repeat(20)).join('.');
        server.releases.set(huge, { dir: 'stable', omit: ['SHA256SUMS.sig'] });
        const run = await install(shell, { DCD_VERSION: huge });
        expect(run.status).to.not.equal(0);
        expect(run.output).to.include(`Release ${huge} has no SHA256SUMS.sig`);
        expect(run.installed).to.equal(null);
      });

      it('refuses a prerelease offered on the stable channel', async () => {
        server.latest.stable = '9.9.1-beta.1';
        server.releases.set('9.9.1-beta.1', { dir: 'beta' });
        const run = await install(shell);
        expect(run.status).to.not.equal(0);
        expect(run.output).to.include('The stable channel returned prerelease 9.9.1-beta.1');
      });
    });
  }
});
