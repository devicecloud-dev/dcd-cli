import { expect } from 'chai';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import StreamZip from 'node-stream-zip';

import type { E2eTestEntry } from '../../src/services/e2e/discovery.js';
import {
  formatBytes,
  leftOutReason,
  listProjectFiles,
  zipProjectFiles,
} from '../../src/services/e2e/package.js';
import {
  assertE2eVersionsSupported,
  e2eSupport,
  e2eTestMetadata,
  planE2eRun,
  submitE2eRun,
} from '../../src/services/e2e/run.js';
import { buildE2ePayload } from '../../src/services/e2e/submission.js';
import {
  rawX25519,
  refDecryptContainer,
  refUnwrapDek,
} from '../helpers/envelope-reference.js';
import {
  HOST_CHILD_NAMES,
  lastListCall,
  STAND_IN_PAIRS,
  STAND_IN_SUPPORT,
  STAND_IN_VERSIONS,
  writeE2eProject,
} from '../helpers/e2e-project.js';

/**
 * `dcd cloud --framework e2e`: what of a project is uploaded, what a run is
 * refused for before anything is sent, and what the submit says.
 */
describe('an e2e upload for dcd cloud', () => {
  let scratch: string;
  let project: string;

  const rejection = async (promise: Promise<unknown>): Promise<string> => {
    try {
      await promise;
    } catch (error) {
      return (error as Error).message;
    }

    throw new Error('expected it to reject');
  };

  const message = (run: () => unknown): string => {
    try {
      run();
    } catch (error) {
      return (error as Error).message;
    }

    throw new Error('expected it to throw');
  };

  const REQUIRED = ['e2e.config.ts', 'package.json', 'package-lock.json'];
  /** Not a git work tree, whatever folder the tests run in. */
  const noGit = () => Promise.resolve(undefined);

  beforeEach(() => {
    scratch = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'dcd-e2e-upload-')),
    );
    project = writeE2eProject(path.join(scratch, 'app'));
  });

  afterEach(() => {
    fs.rmSync(scratch, { force: true, recursive: true });
  });

  describe('what is never uploaded', () => {
    const why = (file: string) => leftOutReason(file)?.why;

    it('is dependencies, at any depth', () => {
      expect(leftOutReason('node_modules/e2e/bin.js')).to.deep.equal({
        folder: 'node_modules/',
        why: 'dependencies',
      });
      expect(leftOutReason('packages/a/node_modules/x/y.js')?.folder).to.equal(
        'packages/a/node_modules/',
      );
      // A file that only has the name is a file like any other.
      expect(why('docs/node_modules')).to.equal(undefined);
    });

    it("is e2e's own output, but for its replay cache", () => {
      expect(why('.e2e/report.json')).to.equal('e2e output');
      expect(why('.e2e/results/a/trace.md')).to.equal('e2e output');
      expect(why('.e2e/cache/steps.json')).to.equal(undefined);
    });

    it('is a git folder, at any depth', () => {
      expect(why('.git/config')).to.equal('version control');
      // A checkout inside the project has a config of its own, which can hold
      // a remote's token.
      expect(leftOutReason('vendor/lib/.git/config')).to.deep.equal({
        folder: 'vendor/lib/.git/',
        why: 'version control',
      });
      expect(leftOutReason('a/.git/objects/pack/x.pack')?.folder).to.equal('a/.git/');
      expect(why('.github/workflows/ci.yml')).to.equal(undefined);
      expect(why('.gitignore')).to.equal(undefined);
    });

    it('is a file whose name says it holds a secret', () => {
      for (const file of [
        '.env',
        '.env.local',
        'config/.env.production',
        '.envrc',
        '.npmrc',
        '.netrc',
        'keys/id_rsa',
        'keys/id_ed25519',
        'certs/server.pem',
        'certs/server.key',
        'ios/AuthKey_ABC123.p8',
        'ios/dist.p12',
        'android/release.jks',
        'android/release.keystore',
        'ios/app.mobileprovision',
      ]) {
        expect(why(file), file).to.equal('may hold secrets');
      }

      for (const file of [
        'tests/env.e2e.ts',
        'environment.ts',
        'docs/keys.md',
        'src/keystore.ts',
        'id_rsa.pub',
      ]) {
        expect(why(file), file).to.equal(undefined);
      }
    });
  });

  describe('the files of a project', () => {
    it('are everything in the folder but what is never uploaded', async () => {
      writeE2eProject(project, {
        files: {
          '.e2e/cache/steps.json': '{}',
          '.e2e/report.json': '{}',
          '.env': 'TOKEN=x',
          '.git/config': '[core]\n',
          'helpers/login.ts': 'export {};\n',
          'packages/a/node_modules/x/index.js': '',
          'vendor/lib/.git/config': '[remote "origin"]\n',
          'vendor/lib/index.ts': 'export {};\n',
        },
      });

      const set = await listProjectFiles(project, REQUIRED, { git: noGit });

      expect(set.from).to.equal('folder');
      expect(set.files.map((file) => file.path)).to.deep.equal([
        '.e2e/cache/steps.json',
        'e2e.config.ts',
        'helpers/login.ts',
        'package-lock.json',
        'package.json',
        'tests/explore.e2e.ts',
        'tests/home.e2e.ts',
        'tests/serial.e2e.ts',
        'vendor/lib/index.ts',
      ]);
      expect(set.leftOut).to.have.deep.members([
        { path: '.e2e/', why: 'e2e output' },
        { path: '.env', why: 'may hold secrets' },
        { path: '.git/', why: 'version control' },
        { path: 'node_modules/', why: 'dependencies' },
        { path: 'packages/a/node_modules/', why: 'dependencies' },
        { path: 'vendor/lib/.git/', why: 'version control' },
      ]);
      expect(set.files.find((f) => f.path === 'helpers/login.ts')?.bytes).to.equal(11);
    });

    it('leaves a link out, wherever it points', async function () {
      if (process.platform === 'win32') this.skip();
      fs.writeFileSync(path.join(scratch, 'outside.txt'), 'not the project');
      fs.symlinkSync(
        path.join(scratch, 'outside.txt'),
        path.join(project, 'notes.txt'),
      );

      const set = await listProjectFiles(project, REQUIRED, { git: noGit });

      expect(set.files.map((file) => file.path)).to.not.include('notes.txt');
      expect(set.leftOut).to.deep.include({ path: 'notes.txt', why: 'link' });
    });

    it('in a git work tree are what git would add: nothing it ignores', async function () {
      try {
        execFileSync('git', ['init', '-q', project], { stdio: 'ignore' });
      } catch {
        this.skip();
      }

      writeE2eProject(project, {
        files: {
          '.env': 'TOKEN=x',
          '.gitignore': 'node_modules\nbuild/\n*.log\n',
          'build/app.apk': 'binary',
          'debug.log': 'noise',
          'helpers/login.ts': 'export {};\n',
        },
      });

      const set = await listProjectFiles(project, REQUIRED);

      expect(set.from).to.equal('git');
      expect(set.files.map((file) => file.path)).to.deep.equal([
        '.gitignore',
        'e2e.config.ts',
        'helpers/login.ts',
        'package-lock.json',
        'package.json',
        'tests/explore.e2e.ts',
        'tests/home.e2e.ts',
        'tests/serial.e2e.ts',
      ]);
      // Not ignored by git, and still not sent.
      expect(set.leftOut).to.deep.equal([
        { path: '.env', why: 'may hold secrets' },
      ]);
    });

    // git runs a command a repository's own configuration names while it
    // lists files, and the project folder is whatever was pointed at.
    it("do not run a command the repository's configuration names", async function () {
      if (process.platform === 'win32') this.skip();
      const marker = path.join(scratch, 'fsmonitor-ran');
      const hook = path.join(scratch, 'fsmonitor.sh');
      // Harmless on purpose: it leaves an empty file in this test's own folder.
      fs.writeFileSync(hook, `#!/bin/sh\n: > "${marker}"\nexit 1\n`, {
        mode: 0o755,
      });
      const plain = ['ls-files', '-z', '--cached', '--others', '--exclude-standard'];
      try {
        execFileSync('git', ['init', '-q', project], { stdio: 'ignore' });
        for (const [key, value] of [
          ['core.fsmonitor', hook],
          ['core.untrackedCache', 'true'],
        ]) {
          execFileSync('git', ['-C', project, 'config', key, value]);
        }

        // This git does run it for the same listing, or there is nothing to show.
        execFileSync('git', ['-C', project, ...plain], { stdio: 'ignore' });
      } catch {
        this.skip();
      }

      if (!fs.existsSync(marker)) this.skip();
      fs.rmSync(marker);

      const set = await listProjectFiles(project, REQUIRED);

      expect(set.from).to.equal('git');
      expect(set.files.map((file) => file.path)).to.include('package.json');
      expect(fs.existsSync(marker), 'the command ran').to.equal(false);
    });

    it("start git with almost none of this process's environment", async function () {
      if (process.platform === 'win32') this.skip();
      const bin = path.join(scratch, 'bin');
      const saw = path.join(scratch, 'git-saw');
      fs.mkdirSync(bin);
      // A stand-in git, first on PATH: it writes down how it was started and
      // fails, so the folder is read as it is.
      fs.writeFileSync(
        path.join(bin, 'git'),
        `#!/bin/sh\nprintf '%s\\n' "$@" > "${saw}.args"\nenv | sed 's/=.*//' | sort > "${saw}.names"\nexit 1\n`,
        { mode: 0o755 },
      );
      const planted: Record<string, string> = {
        DCD_TEST_PLANTED: 'planted',
        DEVICE_CLOUD_API_KEY: 'planted',
        GIT_DIR: path.join(scratch, 'elsewhere'),
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
      };
      const before = Object.fromEntries(
        Object.keys(planted).map((name) => [name, process.env[name]]),
      );
      Object.assign(process.env, planted);
      let set;
      try {
        set = await listProjectFiles(project, REQUIRED);
      } finally {
        for (const [name, value] of Object.entries(before)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }

      expect(set.from).to.equal('folder');
      expect(fs.readFileSync(`${saw}.args`, 'utf8').split('\n').slice(0, 5)).to.deep.equal([
        '-c',
        'core.fsmonitor=false',
        '-C',
        project,
        'ls-files',
      ]);
      const names = fs.readFileSync(`${saw}.names`, 'utf8').split('\n').filter(Boolean);
      // The shell the stand-in runs in adds a few of its own.
      const shells = ['OLDPWD', 'PWD', 'SHLVL', '_', '__CF_USER_TEXT_ENCODING'];
      expect(
        names.filter((name) => ![...HOST_CHILD_NAMES, ...shells].includes(name)),
      ).to.deep.equal([]);
      expect(names).to.include('PATH');
      expect(names).to.include('HOME');
    });

    it('always include the config, package.json and the lockfile, ignored or not', async () => {
      const set = await listProjectFiles(project, REQUIRED, {
        git: () => Promise.resolve(['tests/home.e2e.ts']),
      });

      expect(set.files.map((file) => file.path)).to.deep.equal([
        'e2e.config.ts',
        'package-lock.json',
        'package.json',
        'tests/home.e2e.ts',
      ]);
    });

    it('skip a file git lists that is gone from disk', async () => {
      const set = await listProjectFiles(project, REQUIRED, {
        git: () => Promise.resolve(['tests/home.e2e.ts', 'tests/deleted.e2e.ts']),
      });

      expect(set.files.map((file) => file.path)).to.not.include(
        'tests/deleted.e2e.ts',
      );
    });

    it('cannot do without a required file', async function () {
      if (process.platform === 'win32') this.skip();
      fs.rmSync(path.join(project, 'package-lock.json'));
      fs.symlinkSync(
        path.join(project, 'package.json'),
        path.join(project, 'package-lock.json'),
      );

      expect(
        await rejection(listProjectFiles(project, REQUIRED, { git: noGit })),
      ).to.match(/package-lock\.json cannot be uploaded/);
    });

    it('zip under their paths inside the project', async () => {
      const set = await listProjectFiles(project, REQUIRED, { git: noGit });
      const zipFile = path.join(scratch, 'project.zip');
      fs.writeFileSync(zipFile, await zipProjectFiles(project, set.files));

      const reader = new StreamZip.async({ file: zipFile });
      try {
        expect(Object.keys(await reader.entries()).sort()).to.deep.equal(
          set.files.map((file) => file.path).sort(),
        );
        expect(
          (await reader.entryData('tests/home.e2e.ts')).toString('utf8'),
        ).to.equal('// tests/home.e2e.ts\n');
      } finally {
        await reader.close();
      }
    });

    it('have their sizes shown in KB and MB', () => {
      expect(formatBytes(1)).to.equal('1 KB');
      expect(formatBytes(16_782)).to.equal('16 KB');
      expect(formatBytes(5 * 1024 * 1024)).to.equal('5.0 MB');
    });
  });

  describe('what the API runs', () => {
    it('is nothing for an API from before e2e, or one that lists no version', () => {
      const refused = /DeviceCloud does not run e2e tests yet\./;
      expect(message(() => e2eSupport({}))).to.match(refused);
      expect(
        message(() => e2eSupport({ e2e: { supportedVersions: [] } })),
      ).to.match(refused);
      expect(message(() => e2eSupport({ e2e: {} }))).to.match(refused);
    });

    it('is the listed pairs and limits', () => {
      expect(e2eSupport({ e2e: STAND_IN_SUPPORT })).to.deep.equal({
        maxProjectBytes: 50 * 1024 * 1024,
        maxTests: 1000,
        versions: [STAND_IN_VERSIONS],
      });
    });

    it('reads an engine listed with more than its version, and skips an entry it cannot read', () => {
      const support = e2eSupport({
        e2e: {
          supportedVersions: [
            {
              agentDevice: { integrity: 'sha512-x', version: '0.21.45' } as unknown as string,
              e2e: '0.26.1',
              mobile: '0.13.1',
            },
            { e2e: '0.27.0' } as never,
          ],
        },
      });
      expect(support.versions).to.deep.equal([STAND_IN_VERSIONS]);
      // Limits an API does not name are the ones it applies.
      expect(support.maxTests).to.equal(1000);
      expect(support.maxProjectBytes).to.equal(50 * 1024 * 1024);
    });

    const support = e2eSupport({ e2e: STAND_IN_SUPPORT });

    it("takes the project's versions when it runs that exact pair", () => {
      expect(() =>
        assertE2eVersionsSupported(STAND_IN_VERSIONS, support),
      ).to.not.throw();
    });

    it('refuses another e2e or engine, and says what it does run', () => {
      for (const versions of [
        { ...STAND_IN_VERSIONS, e2e: '0.26.2' },
        { ...STAND_IN_VERSIONS, mobile: '0.13.0' },
      ]) {
        expect(
          message(() => assertE2eVersionsSupported(versions, support)),
        ).to.match(
          /which DeviceCloud does not run\. It runs: e2e 0\.26\.1 with @e2e-dev\/mobile 0\.13\.1\./,
        );
      }
    });

    it('refuses an agent-device that is not the one the engine pins', () => {
      expect(
        message(() =>
          assertE2eVersionsSupported(
            { ...STAND_IN_VERSIONS, agentDevice: '0.21.46' },
            support,
          ),
        ),
      ).to.match(/pins agent-device 0\.21\.46.*with agent-device 0\.21\.45/);
    });
  });

  describe('a plan', () => {
    const plan = (overrides: Partial<Parameters<typeof planE2eRun>[0]> = {}) =>
      planE2eRun({
        compatibility: { e2e: STAND_IN_SUPPORT },
        deps: { git: noGit },
        platform: 'android',
        projectPath: project,
        ...overrides,
      });

    it('is the target for the platform, its tests and the upload', async () => {
      const planned = await plan();

      expect(planned.target).to.equal('android');
      expect(planned.versions).to.deep.equal(STAND_IN_VERSIONS);
      expect(planned.entries).to.have.length(3);
      expect(planned.files.files.map((file) => file.path)).to.include(
        'tests/home.e2e.ts',
      );
      expect(planned.zip.subarray(0, 2).toString('latin1')).to.equal('PK');
    });

    it('refuses before it reads the project when the API does not run e2e', async () => {
      expect(
        await rejection(
          plan({ compatibility: {}, projectPath: path.join(scratch, 'nowhere') }),
        ),
      ).to.include('DeviceCloud does not run e2e tests yet.');
    });

    it('refuses versions the API does not run before it lists anything', async () => {
      const refused = await rejection(
        plan({
          compatibility: {
            e2e: {
              supportedVersions: [
                { agentDevice: '0.21.39', e2e: '0.24.0', mobile: '0.12.8' },
              ],
            },
          },
        }),
      );
      expect(refused).to.include('which DeviceCloud does not run');
      expect(
        fs.existsSync(path.join(project, 'node_modules/e2e/last-call.json')),
      ).to.equal(false);
    });

    it('refuses a dependency the runner could not install, before it lists anything', async () => {
      writeE2eProject(project, {
        lock: {
          packages: {
            'node_modules/@acme/ui': { link: true, resolved: 'packages/ui' },
            'node_modules/@e2e-dev/mobile': { version: STAND_IN_VERSIONS.mobile },
            'node_modules/agent-device': { version: STAND_IN_VERSIONS.agentDevice },
            'node_modules/e2e': { version: STAND_IN_VERSIONS.e2e },
          },
        },
      });

      expect(await rejection(plan())).to.match(
        /a package that is not installed from a registry: @acme\/ui\./,
      );
      expect(
        fs.existsSync(path.join(project, 'node_modules/e2e/last-call.json')),
      ).to.equal(false);
    });

    it('lists only the file or folder that was named', async () => {
      const planned = await plan({
        projectPath: path.join(project, 'tests/home.e2e.ts'),
      });
      expect(planned.entries.map((entry) => entry.file)).to.deep.equal([
        'tests/home.e2e.ts',
      ]);
      // The whole project still goes: a test may import any file of it.
      expect(planned.files.files.map((file) => file.path)).to.include(
        'tests/serial.e2e.ts',
      );
    });

    it("lists the tests with the run's variables set, as the runner will run them", async () => {
      await plan();
      expect(lastListCall(project).probe).to.equal(null);

      await plan({ env: ['DCD_TEST_PROBE=from-the-run', 'OTHER=1'] });
      expect(lastListCall(project).probe).to.equal('from-the-run');
    });

    it('sends the lockfile even when git ignores it: the runner installs from it', async () => {
      const tracked = [
        'e2e.config.ts',
        'package.json',
        ...new Set(STAND_IN_PAIRS.map((pair) => pair.file)),
      ];
      const planned = await plan({
        deps: { git: () => Promise.resolve(tracked) },
      });

      expect(planned.files.from).to.equal('git');
      expect(planned.files.files.map((file) => file.path)).to.include(
        'package-lock.json',
      );
    });

    it('refuses a test file that would not be in the upload', async () => {
      writeE2eProject(project, {
        pairs: [
          { file: 'tests/.env.e2e.ts', line: 1, target: 'android', titlePath: ['a'] },
        ],
      });

      expect(await rejection(plan())).to.match(
        /This test file is not in the upload.*tests\/\.env\.e2e\.ts/,
      );
    });

    it('refuses more tests than one upload runs', async () => {
      expect(
        await rejection(
          plan({ compatibility: { e2e: { ...STAND_IN_SUPPORT, maxTests: 2 } } }),
        ),
      ).to.match(/3 tests on target "android", and one upload runs up to 2/);
    });

    it('refuses a project too big to send, naming its largest files', async () => {
      // Random, so it does not compress away.
      fs.mkdirSync(path.join(project, 'assets'));
      fs.writeFileSync(path.join(project, 'assets/video.bin'), randomBytes(8192));

      const refused = await rejection(
        plan({
          compatibility: { e2e: { ...STAND_IN_SUPPORT, maxProjectBytes: 2048 } },
        }),
      );
      expect(refused).to.match(/The project upload is .* zipped, and DeviceCloud takes up to 2 KB zipped/);
      expect(refused).to.include('assets/video.bin');
    });

    it('does not zip a folder far past the limit', async () => {
      fs.writeFileSync(path.join(project, 'big.bin'), Buffer.alloc(64 * 1024));

      const refused = await rejection(
        plan({
          compatibility: { e2e: { ...STAND_IN_SUPPORT, maxProjectBytes: 1024 } },
        }),
      );
      expect(refused).to.match(/The project upload is .* of files/);
    });

    it('refuses a target name the API would not take', async () => {
      writeE2eProject(project, {
        pairs: [
          { file: 'a.e2e.ts', line: 1, target: 'Pixel 9 (prod)', titlePath: ['a'] },
        ],
      });

      expect(await rejection(plan())).to.match(
        /cannot run the target "Pixel 9 \(prod\)"/,
      );
    });

    it('says when the project skips every test of the target', async () => {
      writeE2eProject(project, {
        pairs: [
          {
            disposition: 'skip',
            file: 'a.e2e.ts',
            line: 1,
            target: 'android',
            titlePath: ['a'],
          },
        ],
      });

      expect(await rejection(plan())).to.match(
        /No test to run on target "android": the project skips its one test there\./,
      );
    });
  });

  describe('the submit', () => {
    const entries: E2eTestEntry[] = [
      {
        file: 'tests/home.e2e.ts',
        ids: ['id-home'],
        line: 6,
        serial: false,
        tags: ['smoke'],
        target: 'android',
        titlePath: ['home shows the welcome text'],
      },
      {
        file: 'tests/serial.e2e.ts',
        ids: ['id-first', 'id-second'],
        line: 7,
        serial: true,
        tags: ['smoke', 'slow'],
        target: 'android',
        titlePath: ['serial pair'],
      },
    ];
    const zip = Buffer.from('PK-not-really-a-zip');
    const base = {
      apiUrl: 'http://localhost:39281',
      appBinaryId: 'binary-id',
      cliVersion: '9.9.9',
      encrypt: false,
      entries,
      versions: STAND_IN_VERSIONS,
      zip,
    };

    it('says what runs: the versions and each test, a serial group marked', async () => {
      const { body, buffer } = await buildE2ePayload(base);

      expect(buffer.equals(zip)).to.equal(true);
      expect(body).to.deep.equal({
        appBinaryId: 'binary-id',
        config: JSON.stringify({ googlePlay: false, version: '9.9.9' }),
        e2e: {
          tests: [
            {
              file: 'tests/home.e2e.ts',
              ids: ['id-home'],
              line: 6,
              tags: ['smoke'],
              target: 'android',
              titlePath: ['home shows the welcome text'],
            },
            {
              file: 'tests/serial.e2e.ts',
              ids: ['id-first', 'id-second'],
              line: 7,
              serial: true,
              tags: ['smoke', 'slow'],
              target: 'android',
              titlePath: ['serial pair'],
            },
          ],
          versions: STAND_IN_VERSIONS,
        },
        env: '{}',
        framework: 'e2e',
        sha: createHash('sha256').update(zip).digest('hex'),
      });
    });

    it('carries the run options the API takes for e2e, and none of Maestro’s', async () => {
      const { body } = await buildE2ePayload({
        ...base,
        androidApiLevel: '34',
        androidDevice: 'pixel-7',
        androidNoSnapshot: true,
        cancelPrevious: true,
        deviceLocale: 'de_DE',
        disableAnimations: true,
        env: ['USER=alice', 'TOKEN=a=b c'],
        googlePlay: true,
        metadata: ['team=mobile'],
        name: 'Nightly',
        orientation: '90',
        priority: 'high',
        renderEngine: 'swiftshader',
        report: 'junit',
        retry: 2,
        runnerType: 'cpu1',
        showCrosshairs: true,
      });

      expect(JSON.parse(body.config as string)).to.deep.equal({
        androidNoSnapshot: true,
        autoRetriesRemaining: 2,
        deviceLocale: 'de_DE',
        disableAnimations: true,
        googlePlay: true,
        orientation: '90',
        renderEngine: 'swiftshader',
        report: 'junit',
        showCrosshairs: true,
        version: '9.9.9',
      });
      expect(body).to.include({
        androidApiLevel: '34',
        androidDevice: 'pixel-7',
        cancelPrevious: 'true',
        // In the order given; a value keeps every = after the first.
        env: JSON.stringify({ USER: 'alice', TOKEN: 'a=b c' }),
        metadata: JSON.stringify({ userMetadata: { team: 'mobile' } }),
        name: 'Nightly',
        priority: 'high',
        runnerType: 'cpu1',
      });
      // What the API refuses on this route.
      for (const field of [
        'testFileNames',
        'sequentialFlows',
        'flowMetadata',
        'testFileOverrides',
        'deviceMatrix',
        'workspaceConfig',
      ]) {
        expect(body, field).to.not.have.property(field);
      }
    });

    it('leaves out a normal priority and a cancel that was not asked for', async () => {
      const { body } = await buildE2ePayload({
        ...base,
        cancelPrevious: false,
        priority: 'normal',
      });
      expect(body).to.not.have.property('priority');
      expect(body).to.not.have.property('cancelPrevious');
    });

    describe('sealed', () => {
      const kek = rawX25519();
      let saved: string | undefined;

      before(() => {
        saved = process.env.DCD_BINARY_KEK_PUBLIC;
        process.env.DCD_BINARY_KEK_PUBLIC = `9:${kek.pubRaw.toString('base64')}`;
      });

      after(() => {
        if (saved === undefined) delete process.env.DCD_BINARY_KEK_PUBLIC;
        else process.env.DCD_BINARY_KEK_PUBLIC = saved;
      });

      it('uploads ciphertext, hashes what is uploaded, and seals the variables', async () => {
        const { body, buffer } = await buildE2ePayload({
          ...base,
          encrypt: true,
          env: ['MODEL_KEY=sk-not-a-real-key'],
        });

        expect(buffer.includes(zip)).to.equal(false);
        expect(body.sha).to.equal(
          createHash('sha256').update(buffer).digest('hex'),
        );

        const enc = JSON.parse(body.enc as string) as { wrapped_key: string };
        const dek = refUnwrapDek(enc.wrapped_key, kek.privRaw);
        expect(refDecryptContainer(buffer, dek).equals(zip)).to.equal(true);

        expect(body.env as string).to.not.include('sk-not-a-real-key');
        const sealedEnv = (
          JSON.parse(body.env as string) as {
            enc: { ciphertext: string; wrapped_key: string };
          }
        ).enc;
        const plain = refDecryptContainer(
          Buffer.from(sealedEnv.ciphertext, 'base64'),
          refUnwrapDek(sealedEnv.wrapped_key, kek.privRaw),
        );
        expect(JSON.parse(plain.toString('utf8'))).to.deep.equal({
          MODEL_KEY: 'sk-not-a-real-key',
        });
      });

      it('leaves an empty environment as it is', async () => {
        const { body } = await buildE2ePayload({ ...base, encrypt: true });
        expect(body.env).to.equal('{}');
      });

      it('is held to the limit as it is stored, and sends nothing past it', async () => {
        const planned = await planE2eRun({
          compatibility: { e2e: STAND_IN_SUPPORT },
          deps: { git: noGit },
          platform: 'android',
          projectPath: project,
        });
        // The zip is exactly at the limit; sealing adds a little.
        const atTheLimit = {
          ...planned,
          support: { ...planned.support, maxProjectBytes: planned.zip.length },
        };

        const realFetch = globalThis.fetch;
        let requests = 0;
        globalThis.fetch = () => {
          requests++;
          return Promise.reject(new Error('no request is expected here'));
        };
        try {
          const refused = await rejection(
            submitE2eRun({
              auth: { headers: { 'x-app-api-key': 'never-sent' }, mode: 'apiKey' },
              plan: atTheLimit,
              run: {
                apiUrl: 'http://localhost:39281',
                appBinaryId: 'binary-id',
                cliVersion: '9.9.9',
                encrypt: true,
              },
            }),
          );
          expect(refused).to.match(
            /The project upload is .* once sealed, and DeviceCloud takes up to/,
          );
          expect(requests).to.equal(0);
        } finally {
          globalThis.fetch = realFetch;
        }
      });
    });

    it('names each result for the poll: its titles, and its tags', () => {
      expect(e2eTestMetadata(entries)).to.deep.equal({
        'tests/home.e2e.ts › home shows the welcome text': {
          flowName: 'home shows the welcome text',
          tags: ['smoke'],
        },
        'tests/serial.e2e.ts › serial pair': {
          flowName: 'serial pair',
          tags: ['smoke', 'slow'],
        },
      });
    });
  });

  it('the stand-in project lists what these tests assume', () => {
    expect(STAND_IN_PAIRS.filter((pair) => pair.target === 'android')).to.have.length(4);
  });
});
