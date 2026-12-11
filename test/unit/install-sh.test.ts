import { expect } from 'chai';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  RELEASE_FIXTURES,
  type FixtureServer,
  readFixture,
  startFixtureServer,
} from '../helpers/release-fixture-server.js';

/**
 * install.sh's release-signature check, run as users run it: a real shell
 * executing the script against a stand-in download host. The script's own
 * release keys are swapped for the fixture keys, and FIRST_SIGNED for 9.0.0,
 * so the fixture releases (9.9.0 stable, 9.9.1-beta.1 beta) count as signed.
 */
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FIRST_SIGNED = '9.0.0';

const ASSET = `dcd-${process.platform}-${process.arch}`;

/** The absolute path of a command, or '' (spawn looks a bare name up in the child's PATH). */
function which(name: string): string {
  return spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
}

// `sh` is dash on Debian/Ubuntu and bash in POSIX mode on macOS.
const SHELLS: string[][] = [[which('sh')]];
if (which('dash')) SHELLS.push([which('dash')]);
if (which('bash')) SHELLS.push([which('bash'), '--posix']);

/** install.sh with the fixture P-256 keys in place of the release keys. */
function installerWithTestKeys(): string {
  const script = fs.readFileSync(path.join(ROOT, 'install.sh'), 'utf8');
  const pem = (keyId: string) =>
    fs
      .readFileSync(path.join(RELEASE_FIXTURES, `${keyId}.pem`), 'utf8')
      .trim()
      .split('\n')
      .map((line) => `'${line}'`)
      .join(' ');
  const block = [
    '# >>> release keys >>>',
    'release_key_pem() {',
    '  case "$1" in',
    `    test-stable-p256-a) printf '%s\\n' ${pem('test-stable-p256-a')} ;;`,
    `    test-beta-p256-a) printf '%s\\n' ${pem('test-beta-p256-a')} ;;`,
    '    *) return 1 ;;',
    '  esac',
    '}',
    'release_key_scope() {',
    '  case "$1" in',
    '    test-stable-p256-a) printf "stable\\n" ;;',
    '    test-beta-p256-a) printf "beta\\n" ;;',
    '    *) return 1 ;;',
    '  esac',
    '}',
    '# <<< release keys <<<',
  ].join('\n');
  const swapped = script
    .replace(/# >>> release keys >>>[\s\S]*# <<< release keys <<</, block)
    .replace(/^FIRST_SIGNED=.*$/m, `FIRST_SIGNED=${FIRST_SIGNED}`);
  expect(swapped).to.include('test-stable-p256-a').and.include(`FIRST_SIGNED=${FIRST_SIGNED}`);
  return swapped;
}

/** A PATH with every tool the installer uses except openssl. */
function pathWithoutOpenssl(dir: string): string {
  const tools = [
    'awk', 'cat', 'chmod', 'curl', 'grep', 'head', 'mkdir', 'mktemp', 'mv', 'rm', 'sed',
    'sha256sum', 'shasum', 'tr', 'uname', 'wc',
  ];
  for (const tool of tools) {
    const found = which(tool);
    if (found) fs.symlinkSync(found, path.join(dir, tool));
  }
  return dir;
}

interface Run {
  installed: Buffer | null;
  status: null | number;
  stderr: string;
  stdout: string;
}

describe('install.sh release signature check', function () {
  if (process.platform === 'win32') return;
  this.timeout(30_000);

  let server: FixtureServer;
  let work: string;
  let script: string;

  before(async () => {
    server = await startFixtureServer();
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'dcd-install-sh-'));
    script = path.join(work, 'install.sh');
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

  async function install(shell: string[], env: Record<string, string> = {}): Promise<Run> {
    const home = fs.mkdtempSync(path.join(work, 'home-'));
    const tmp = fs.mkdtempSync(path.join(work, 'tmp-'));
    const installDir = path.join(home, 'bin');
    const child = spawn(shell[0], [...shell.slice(1), script], {
      env: {
        DCD_DOWNLOAD_BASE: server.url,
        DCD_INSTALL_DIR: installDir,
        HOME: home,
        NO_COLOR: '1',
        PATH: process.env.PATH ?? '',
        SHELL: '/bin/sh',
        TMPDIR: tmp,
        ...env,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const status = await new Promise<null | number>((resolve) => child.on('close', resolve));
    // Nothing is left behind in TMPDIR, whatever the outcome.
    expect(fs.readdirSync(tmp), 'leftover temp files').to.deep.equal([]);
    const target = path.join(installDir, 'dcd');
    return { installed: fs.existsSync(target) ? fs.readFileSync(target) : null, status, stderr, stdout };
  }

  for (const shell of SHELLS) {
    describe(shell.map((part) => path.basename(part)).join(' '), () => {
      it('installs the latest stable release once its signature verifies', async () => {
        server.latest.stable = '9.9.0';
        server.releases.set('9.9.0', { dir: 'stable' });
        const run = await install(shell);
        expect(run.status, run.stderr).to.equal(0);
        expect(run.stdout).to.include('Release signature verified (test-stable-p256-a)');
        expect(run.installed).to.deep.equal(readFixture('stable', ASSET));
      });

      it('installs a beta signed with a beta key', async () => {
        server.latest.beta = '9.9.1-beta.1';
        server.releases.set('9.9.1-beta.1', { dir: 'beta' });
        const run = await install(shell, { DCD_BETA: '1' });
        expect(run.status, run.stderr).to.equal(0);
        expect(run.stdout).to.include('Release signature verified (test-beta-p256-a)');
        expect(run.installed).to.deep.equal(readFixture('beta', ASSET));
      });

      it('accepts a pinned version with a leading v', async () => {
        server.releases.set('9.9.0', { dir: 'stable' });
        const run = await install(shell, { DCD_VERSION: 'v9.9.0' });
        expect(run.status, run.stderr).to.equal(0);
        expect(run.stdout).to.include('Release signature verified');
      });

      it('refuses an altered SHA256SUMS', async () => {
        server.releases.set('9.9.0', { dir: 'stable', tamper: ['SHA256SUMS'] });
        const run = await install(shell, { DCD_VERSION: '9.9.0' });
        expect(run.status).to.equal(1);
        expect(run.stderr).to.include('does not match release 9.9.0');
        expect(run.installed).to.equal(null);
      });

      it('refuses a binary that does not match the signed SHA256SUMS', async () => {
        server.releases.set('9.9.0', { dir: 'stable', tamper: [ASSET] });
        const run = await install(shell, { DCD_VERSION: '9.9.0' });
        expect(run.status).to.equal(1);
        expect(run.stderr).to.include('Checksum mismatch');
        expect(run.installed).to.equal(null);
      });

      it('refuses a signed release served under another version', async () => {
        server.releases.set('9.9.2', { dir: 'stable' });
        const run = await install(shell, { DCD_VERSION: '9.9.2' });
        expect(run.status).to.equal(1);
        expect(run.stderr).to.include('does not match release 9.9.2');
        expect(run.installed).to.equal(null);
      });

      it('refuses a beta key on a stable version', async () => {
        server.releases.set('9.9.1', { dir: 'beta' });
        const run = await install(shell, { DCD_VERSION: '9.9.1' });
        expect(run.status).to.equal(1);
        expect(run.stderr).to.include("beta key test-beta-p256-a, which can't sign a stable release");
        expect(run.installed).to.equal(null);
      });

      it('refuses a signature file with no trusted key', async () => {
        server.releases.set('9.9.0', {
          dir: 'stable',
          replace: { 'SHA256SUMS.sig': 'dcd-cli-release-signature/v1\n' },
        });
        const run = await install(shell, { DCD_VERSION: '9.9.0' });
        expect(run.status).to.equal(1);
        expect(run.stderr).to.include('no signature from a key this installer trusts');
      });

      it('refuses a malformed signature line', async () => {
        server.releases.set('9.9.0', {
          dir: 'stable',
          replace: { 'SHA256SUMS.sig': 'dcd-cli-release-signature/v1\necdsa-p256-sha256 test-stable-p256-a * x\n' },
        });
        const run = await install(shell, { DCD_VERSION: '9.9.0' });
        expect(run.status).to.equal(1);
        expect(run.stderr).to.include('malformed line');
      });

      it('refuses a missing signature on a version that should be signed', async () => {
        server.releases.set('9.9.0', { dir: 'stable', omit: ['SHA256SUMS.sig'] });
        const run = await install(shell, { DCD_VERSION: '9.9.0' });
        expect(run.status).to.equal(1);
        expect(run.stderr).to.include('has no SHA256SUMS.sig');
        expect(run.installed).to.equal(null);
      });

      it('warns, and still checks the checksum, for a release from before signing', async () => {
        server.releases.set('8.0.0', { dir: 'stable', omit: ['SHA256SUMS.sig'] });
        const run = await install(shell, { DCD_VERSION: '8.0.0' });
        expect(run.status, run.stderr).to.equal(0);
        expect(run.stderr).to.include('Release signature not checked: release 8.0.0 is older than signed releases');
        expect(run.stdout).to.include('Checksum verified');
      });

      it('treats a prerelease of FIRST_SIGNED as older', async () => {
        server.releases.set(`${FIRST_SIGNED}-beta.1`, { dir: 'beta', omit: ['SHA256SUMS.sig'] });
        const run = await install(shell, { DCD_VERSION: `${FIRST_SIGNED}-beta.1` });
        expect(run.status, run.stderr).to.equal(0);
        expect(run.stderr).to.include('Release signature not checked');
      });

      it('refuses an unsigned old release when DCD_REQUIRE_SIGNATURE is set', async () => {
        server.releases.set('8.0.0', { dir: 'stable', omit: ['SHA256SUMS.sig'] });
        const run = await install(shell, { DCD_REQUIRE_SIGNATURE: '1', DCD_VERSION: '8.0.0' });
        expect(run.status).to.equal(1);
        expect(run.stderr).to.include('DCD_REQUIRE_SIGNATURE is set');
        expect(run.installed).to.equal(null);
      });

      // Only a version the user pinned may come from before signing: the
      // manifest that names the latest version is served by the same host as
      // the release files, so it can't choose to skip the signature.
      it('refuses an unsigned release that the stable channel names, even one from before signing', async () => {
        server.latest.stable = '8.0.0';
        server.releases.set('8.0.0', { dir: 'stable', omit: ['SHA256SUMS.sig'] });
        const run = await install(shell);
        expect(run.status).to.equal(1);
        expect(run.stderr).to.include('Release 8.0.0 has no SHA256SUMS.sig');
        expect(run.installed).to.equal(null);
      });

      it('refuses an unsigned prerelease that the beta channel names, even one from before signing', async () => {
        server.latest.beta = `${FIRST_SIGNED}-beta.1`;
        server.releases.set(`${FIRST_SIGNED}-beta.1`, { dir: 'beta', omit: ['SHA256SUMS.sig'] });
        const run = await install(shell, { DCD_BETA: '1' });
        expect(run.status).to.equal(1);
        expect(run.stderr).to.include(`Release ${FIRST_SIGNED}-beta.1 has no SHA256SUMS.sig`);
        expect(run.installed).to.equal(null);
      });

      it('treats a version number too large for shell arithmetic as signed', async () => {
        // Every part overflows, so no comparison with FIRST_SIGNED can succeed.
        const huge = Array.from({ length: 3 }, () => '9'.repeat(20)).join('.');
        server.releases.set(huge, { dir: 'stable', omit: ['SHA256SUMS.sig'] });
        const run = await install(shell, { DCD_VERSION: huge });
        expect(run.status).to.equal(1);
        expect(run.stderr).to.include(`Release ${huge} has no SHA256SUMS.sig`);
        expect(run.stderr).to.not.include('Release signature not checked');
        expect(run.installed).to.equal(null);
      });

      it('warns without openssl, and refuses when DCD_REQUIRE_SIGNATURE is set', async () => {
        server.releases.set('9.9.0', { dir: 'stable' });
        const shim = fs.mkdtempSync(path.join(work, 'path-'));
        const noOpenssl = pathWithoutOpenssl(shim);

        const relaxed = await install(shell, { DCD_VERSION: '9.9.0', PATH: noOpenssl });
        expect(relaxed.status, relaxed.stderr).to.equal(0);
        expect(relaxed.stderr).to.include('Release signature not checked: openssl is not installed');

        const strict = await install(shell, { DCD_REQUIRE_SIGNATURE: '1', DCD_VERSION: '9.9.0', PATH: noOpenssl });
        expect(strict.status).to.equal(1);
        expect(strict.installed).to.equal(null);
      });

      it('refuses a prerelease offered on the stable channel', async () => {
        server.latest.stable = '9.9.1-beta.1';
        server.releases.set('9.9.1-beta.1', { dir: 'beta' });
        const run = await install(shell);
        expect(run.status).to.equal(1);
        expect(run.stderr).to.include('The stable channel returned prerelease 9.9.1-beta.1');
      });
    });
  }
});
