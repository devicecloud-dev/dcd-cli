import { expect } from 'chai';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  type E2ePair,
  e2eEntryName,
  listE2ePairs,
  type NodeResult,
  pickE2eTarget,
  toE2eEntries,
} from '../../src/services/e2e/discovery.js';
import {
  findE2eProject,
  installedE2eBin,
  localLockfilePackages,
  readE2eVersions,
} from '../../src/services/e2e/project.js';
import {
  HOST_CHILD_NAMES,
  lastListCall,
  RUNNER_CONSTANTS,
  STAND_IN_PAIRS,
  STAND_IN_VERSIONS,
  standInId,
  writeE2eProject,
} from '../helpers/e2e-project.js';

/**
 * `dcd cloud --framework e2e`, before anything is sent: finding the project,
 * reading the versions its lockfile pins, and asking the project's own e2e
 * which tests it has.
 */
describe('an e2e project for dcd cloud', () => {
  let scratch: string;
  let project: string;

  const message = (run: () => unknown): string => {
    try {
      run();
    } catch (error) {
      return (error as Error).message;
    }

    throw new Error('expected it to throw');
  };

  const rejection = async (promise: Promise<unknown>): Promise<string> => {
    try {
      await promise;
    } catch (error) {
      return (error as Error).message;
    }

    throw new Error('expected it to reject');
  };

  beforeEach(() => {
    // realpath: macOS's temp folder is a link, and the paths are compared.
    scratch = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'dcd-e2e-project-')),
    );
    project = writeE2eProject(path.join(scratch, 'app'));
  });

  afterEach(() => {
    fs.rmSync(scratch, { force: true, recursive: true });
  });

  describe('finding it', () => {
    it('takes the project folder itself', () => {
      expect(findE2eProject(project)).to.deep.equal({
        config: 'e2e.config.ts',
        root: project,
      });
    });

    it('takes a test file inside it, and keeps which one', () => {
      expect(
        findE2eProject(path.join(project, 'tests/home.e2e.ts')),
      ).to.deep.equal({
        config: 'e2e.config.ts',
        root: project,
        selector: 'tests/home.e2e.ts',
      });
    });

    it('takes a folder inside it', () => {
      expect(findE2eProject(path.join(project, 'tests')).selector).to.equal(
        'tests',
      );
    });

    it('finds the other config names e2e reads', () => {
      fs.renameSync(
        path.join(project, 'e2e.config.ts'),
        path.join(project, 'e2e.config.mjs'),
      );
      expect(findE2eProject(project).config).to.equal('e2e.config.mjs');
    });

    it('says what it looked for when there is no config', () => {
      const elsewhere = path.join(scratch, 'elsewhere');
      fs.mkdirSync(elsewhere);
      expect(message(() => findE2eProject(elsewhere))).to.match(
        /No e2e project at .*elsewhere: no e2e\.config\.ts/,
      );
    });

    it('says so when the path does not exist', () => {
      expect(
        message(() => findE2eProject(path.join(scratch, 'missing'))),
      ).to.include('does not exist');
    });
  });

  describe('the versions its lockfile pins', () => {
    it('reads e2e, the engine and agent-device', () => {
      expect(readE2eVersions(project)).to.deep.equal(STAND_IN_VERSIONS);
    });

    it('reads an older lockfile, which lists them under dependencies', () => {
      writeE2eProject(project, {
        lock: {
          dependencies: {
            '@e2e-dev/mobile': { version: '0.12.8' },
            'agent-device': { version: '0.21.39' },
            e2e: { version: '0.24.0' },
          },
          lockfileVersion: 1,
        },
      });
      expect(readE2eVersions(project)).to.deep.equal({
        agentDevice: '0.21.39',
        e2e: '0.24.0',
        mobile: '0.12.8',
      });
    });

    it('needs an npm lockfile, and names the one it found instead', () => {
      fs.rmSync(path.join(project, 'package-lock.json'));
      expect(message(() => readE2eVersions(project))).to.match(
        /no package-lock\.json.*Run `npm install` to write it/,
      );

      fs.writeFileSync(path.join(project, 'pnpm-lock.yaml'), '');
      expect(message(() => readE2eVersions(project))).to.match(
        /pnpm-lock\.yaml is not read.*npm install --package-lock-only/,
      );
    });

    it('needs a package.json', () => {
      fs.rmSync(path.join(project, 'package.json'));
      expect(message(() => readE2eVersions(project))).to.include(
        'has no package.json',
      );
    });

    it('names the package the lockfile does not pin', () => {
      writeE2eProject(project, {
        lock: { packages: { 'node_modules/e2e': { version: '0.26.1' } } },
      });
      expect(message(() => readE2eVersions(project))).to.match(
        /does not pin @e2e-dev\/mobile\./,
      );

      writeE2eProject(project, {
        lock: {
          packages: {
            'node_modules/@e2e-dev/mobile': { version: '0.13.1' },
            'node_modules/e2e': { version: '0.26.1' },
          },
        },
      });
      expect(message(() => readE2eVersions(project))).to.include(
        'does not pin agent-device',
      );
    });

    it('does not take a range or a link for a version', () => {
      writeE2eProject(project, {
        lock: {
          packages: {
            'node_modules/@e2e-dev/mobile': { version: '0.13.1' },
            'node_modules/agent-device': { version: '0.21.45' },
            'node_modules/e2e': { version: '^0.26.1' },
          },
        },
      });
      expect(message(() => readE2eVersions(project))).to.match(
        /does not pin e2e\./,
      );
    });

    it('names what is not installed from a registry', () => {
      expect(localLockfilePackages(project)).to.deep.equal([]);

      writeE2eProject(project, {
        lock: {
          packages: {
            '': { name: 'stand-in-project', workspaces: ['packages/*'] },
            'node_modules/@acme/ui': { link: true, resolved: 'packages/ui' },
            'node_modules/e2e': {
              resolved: 'https://registry.npmjs.org/e2e/-/e2e-0.26.1.tgz',
              version: '0.26.1',
            },
            'node_modules/helpers': { resolved: 'file:vendor/helpers-1.0.0.tgz', version: '1.0.0' },
            'node_modules/x/node_modules/nested': { link: true, resolved: '../nested' },
            'packages/ui': { version: '1.0.0' },
          },
        },
      });
      expect(localLockfilePackages(project)).to.deep.equal([
        '@acme/ui',
        'helpers',
        'nested',
      ]);

      writeE2eProject(project, {
        lock: {
          dependencies: {
            e2e: { version: '0.24.0' },
            helpers: { version: 'file:vendor/helpers-1.0.0.tgz' },
          },
          lockfileVersion: 1,
        },
      });
      expect(localLockfilePackages(project)).to.deep.equal(['helpers']);
    });

    it('says which file it could not read', () => {
      fs.writeFileSync(path.join(project, 'package-lock.json'), '{ not json');
      expect(message(() => readE2eVersions(project))).to.match(
        /Could not read .*package-lock\.json/,
      );
    });
  });

  describe("the project's own e2e command", () => {
    it('is the bin of the e2e in node_modules', () => {
      expect(installedE2eBin(project, STAND_IN_VERSIONS)).to.equal(
        path.join(project, 'node_modules/e2e/bin.mjs'),
      );
    });

    it('asks for npm ci when nothing is installed', () => {
      fs.rmSync(path.join(project, 'node_modules'), { recursive: true });
      expect(
        message(() => installedE2eBin(project, STAND_IN_VERSIONS)),
      ).to.match(/dependencies are not installed.*Run `npm ci`/);
    });

    it('refuses an installed e2e that is not the lockfile one', () => {
      writeE2eProject(project, { installed: '0.25.0' });
      expect(
        message(() => installedE2eBin(project, STAND_IN_VERSIONS)),
      ).to.match(
        /node_modules has e2e 0\.25\.0, and package-lock\.json pins 0\.26\.1/,
      );
    });

    it('does not follow a bin that points outside the package', () => {
      const outside = path.join(project, 'evil.mjs');
      fs.writeFileSync(outside, '');
      fs.writeFileSync(
        path.join(project, 'node_modules/e2e/package.json'),
        JSON.stringify({ bin: { e2e: '../../evil.mjs' }, version: '0.26.1' }),
      );
      expect(
        message(() => installedE2eBin(project, STAND_IN_VERSIONS)),
      ).to.include('is missing');
    });
  });

  describe('listing its tests', () => {
    const bin = () => installedE2eBin(project, STAND_IN_VERSIONS);

    it("runs the project's e2e in the project folder and reads every test", async () => {
      const pairs = await listE2ePairs({ bin: bin(), root: project });

      expect(pairs).to.have.length(STAND_IN_PAIRS.length);
      expect(pairs[0]).to.deep.equal({
        disposition: 'run',
        file: 'tests/home.e2e.ts',
        id: standInId(STAND_IN_PAIRS[0]),
        kind: 'test',
        line: 6,
        tags: ['smoke'],
        target: 'android',
        titlePath: ['home shows the welcome text'],
      });
      expect(pairs[2].serialId).to.equal(
        'serial::tests/serial.e2e.ts::serial%20pair',
      );

      const call = lastListCall(project);
      expect(call.cwd).to.equal(project);
      expect(call.args).to.deep.equal(['list', '--reporter', 'json']);
    });

    it('passes the target, the tags and the file on, the file after --', async () => {
      const pairs = await listE2ePairs({
        bin: bin(),
        excludeTags: ['slow'],
        includeTags: ['smoke', 'regression'],
        root: project,
        selector: 'tests/serial.e2e.ts',
        target: 'ios',
      });

      expect(lastListCall(project).args).to.deep.equal([
        'list',
        '--reporter',
        'json',
        '--target',
        'ios',
        '--tag',
        'smoke',
        '--tag',
        'regression',
        '--exclude-tag',
        'slow',
        '--',
        'tests/serial.e2e.ts',
      ]);
      expect(pairs.map((pair) => pair.titlePath.at(-1))).to.deep.equal([
        'first goes to explore',
      ]);
    });

    it("lists with the run's own variables set", async () => {
      await listE2ePairs({
        bin: bin(),
        env: { DCD_TEST_PROBE: 'from -e' },
        root: project,
      });
      expect(lastListCall(project).probe).to.equal('from -e');

      await listE2ePairs({ bin: bin(), root: project });
      expect(lastListCall(project).probe).to.equal(null);
    });

    // The list runs the project's own code on this machine. It is not handed
    // this machine's environment: an API key, a cloud credential, the settings
    // of whatever started dcd.
    describe("with almost none of this process's environment", () => {
      const planted: Record<string, string> = {
        AWS_SESSION_TOKEN: 'planted',
        DCD_MCP_ENV_ALLOW: 'DCD_TEST_PLANTED',
        DCD_TEST_PLANTED: 'planted',
        DCD_TEST_PROBE: 'planted',
        DEVICE_CLOUD_API_KEY: 'planted',
        GIT_DIR: '/planted',
        NODE_OPTIONS: '--no-warnings',
      };
      let before: Record<string, string | undefined>;

      beforeEach(() => {
        before = Object.fromEntries(
          Object.keys(planted).map((name) => [name, process.env[name]]),
        );
        Object.assign(process.env, planted);
      });

      afterEach(() => {
        for (const [name, value] of Object.entries(before)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      });

      it('gives the list what a program needs to start, and nothing else of it', async () => {
        await listE2ePairs({ bin: bin(), root: project });

        const call = lastListCall(project);
        const allowed = [...HOST_CHILD_NAMES, ...Object.keys(RUNNER_CONSTANTS)];
        // Node on macOS adds one of its own to every process it starts.
        const seen = call.names.filter(
          (name) => name !== '__CF_USER_TEXT_ENCODING',
        );
        expect(seen.filter((name) => !allowed.includes(name))).to.deep.equal(
          [],
        );
        expect(seen).to.include('PATH');
        for (const name of Object.keys(planted)) {
          expect(seen, name).not.to.include(name);
        }

        // Not even one the process had and a run could have named.
        expect(call.probe).to.equal(null);
      });

      it("gives it the runner's constants, which a run's own variable cannot replace", async () => {
        await listE2ePairs({
          bin: bin(),
          env: {
            CI: '',
            DCD_E2E_HOSTED: '0',
            DCD_E2E_LEASE: '{}',
            DCD_TEST_PROBE: 'from -e',
            E2E_TELEMETRY_DISABLED: '0',
            PATH: '/nowhere',
          },
          root: project,
        });

        const call = lastListCall(project);
        expect(call.values).to.deep.equal({
          ...RUNNER_CONSTANTS,
          DCD_TEST_PROBE: 'from -e',
        });
        // The list ran at all, so the PATH it was started with was this
        // machine's and not the run's.
        expect(call.names).to.include('PATH');
      });
    });

    it("fails with e2e's own words, without its stack", async () => {
      const said = await rejection(
        listE2ePairs({ bin: bin(), root: project, target: 'web' }),
      );
      expect(said).to.include('`e2e list` exited 2');
      expect(said).to.include(
        'UNKNOWN_TARGET: no target "web"; the config has android, ios',
      );
      expect(said).to.not.include('stand-in.js');
    });

    const answering = (result: Partial<NodeResult>) => () =>
      Promise.resolve({ code: 0, stderr: '', stdout: '', ...result });

    it('says Node is needed when there is no node to run e2e with', async () => {
      const error = Object.assign(new Error('spawn node ENOENT'), {
        code: 'ENOENT',
      });
      expect(
        await rejection(
          listE2ePairs({
            bin: 'x',
            root: project,
            run: answering({ code: null, error }),
          }),
        ),
      ).to.include('needs Node.js');
    });

    it('refuses output it cannot read, rather than run nothing', async () => {
      const list = (stdout: string) =>
        rejection(
          listE2ePairs({ bin: 'x', root: project, run: answering({ stdout }) }),
        );

      expect(await list('7 tests')).to.include('did not print JSON');
      expect(await list('{"tests":[]}')).to.include('printed no `pairs`');
      expect(
        await list(
          JSON.stringify({ pairs: [{ file: 'a.e2e.ts', id: 'x' }] }),
        ),
      ).to.include('a test dcd cannot read');
    });
  });

  describe('which target runs', () => {
    const pair = (target: string): E2ePair => ({
      disposition: 'run',
      file: 'a.e2e.ts',
      id: `${target}-a`,
      kind: 'test',
      line: 1,
      tags: [],
      target,
      titlePath: ['a'],
    });

    it('is the one asked for', () => {
      expect(
        pickE2eTarget([pair('android'), pair('ios')], {
          platform: 'android',
          requested: 'ios',
        }),
      ).to.equal('ios');
    });

    it('is the only one, whatever its name', () => {
      expect(pickE2eTarget([pair('phone')], { platform: 'ios' })).to.equal(
        'phone',
      );
    });

    it("is the one named after the app's platform", () => {
      const pairs = [pair('android'), pair('ios'), pair('android-tablet')];
      expect(pickE2eTarget(pairs, { platform: 'android' })).to.equal(
        'android',
      );
      expect(pickE2eTarget(pairs, { platform: 'ios' })).to.equal('ios');
      expect(
        pickE2eTarget([pair('ios-prod'), pair('android-prod')], {
          platform: 'android',
        }),
      ).to.equal('android-prod');
    });

    it('asks for --target when it cannot tell', () => {
      const ask = /2 targets \(.*\).*Pass --target <name>/;
      expect(
        message(() =>
          pickE2eTarget([pair('phone'), pair('tablet')], {
            platform: 'android',
          }),
        ),
      ).to.match(ask);
      expect(
        message(() => pickE2eTarget([pair('android'), pair('ios')], {})),
      ).to.match(ask);
      expect(
        message(() =>
          pickE2eTarget([pair('android-phone'), pair('android-tablet')], {
            platform: 'android',
          }),
        ),
      ).to.match(ask);
    });

    it('refuses a target with no tests, naming the ones there are', () => {
      expect(
        message(() =>
          pickE2eTarget([pair('android'), pair('ios')], { requested: 'web' }),
        ),
      ).to.match(/no target "web".*android, ios/);
    });
  });

  describe('what runs on a device of its own', () => {
    const list = async (target = 'android') =>
      toE2eEntries(
        await listE2ePairs({
          bin: installedE2eBin(project, STAND_IN_VERSIONS),
          root: project,
        }),
        target,
      );

    it('is each test of the target, and a serial group as one', async () => {
      const { entries, skipped } = await list();

      expect(skipped).to.equal(0);
      expect(entries.map((entry) => e2eEntryName(entry))).to.deep.equal([
        'tests/home.e2e.ts › home shows the welcome text',
        'tests/explore.e2e.ts › explore tab › fails on purpose',
        'tests/serial.e2e.ts › serial pair',
      ]);
      expect(entries[0]).to.deep.equal({
        file: 'tests/home.e2e.ts',
        ids: ['android:tests/home.e2e.ts:6'],
        line: 6,
        serial: false,
        tags: ['smoke'],
        target: 'android',
        titlePath: ['home shows the welcome text'],
      });
      // The group: every member's id, its first line, all of their tags.
      expect(entries[2]).to.deep.equal({
        file: 'tests/serial.e2e.ts',
        ids: ['android:tests/serial.e2e.ts:7', 'android:tests/serial.e2e.ts:13'],
        line: 7,
        serial: true,
        tags: ['smoke', 'slow'],
        target: 'android',
        titlePath: ['serial pair'],
      });
    });

    it('never mixes targets', async () => {
      const { entries } = await list('ios');
      expect(entries.every((entry) => entry.target === 'ios')).to.equal(true);
      expect(entries.flatMap((entry) => entry.ids).every((id) => id.startsWith('ios:'))).to.equal(true);
    });

    it('leaves out what the project skips, and what is not a test', async () => {
      writeE2eProject(project, {
        pairs: [
          { file: 'a.e2e.ts', line: 1, target: 'android', titlePath: ['runs'] },
          {
            disposition: 'skip',
            file: 'a.e2e.ts',
            line: 5,
            target: 'android',
            titlePath: ['skipped'],
          },
          {
            file: 'a.e2e.ts',
            kind: 'setup',
            line: 9,
            target: 'android',
            titlePath: ['signs in'],
          },
        ],
      });

      const { entries, skipped } = await list();
      expect(entries.map((entry) => entry.titlePath)).to.deep.equal([['runs']]);
      expect(skipped).to.equal(1);
    });

    it('names a serial file with no shared title by its first test', async () => {
      writeE2eProject(project, {
        pairs: [
          { file: 'a.e2e.ts', line: 3, serialId: 's', target: 'android', titlePath: ['one'] },
          { file: 'a.e2e.ts', line: 8, serialId: 's', target: 'android', titlePath: ['two'] },
        ],
      });

      const { entries } = await list();
      expect(entries).to.have.length(1);
      expect(entries[0].titlePath).to.deep.equal(['one']);
      expect(entries[0].serial).to.equal(true);
      expect(entries[0].ids).to.have.length(2);
    });

    it('refuses two results with one name', async () => {
      writeE2eProject(project, {
        pairs: [
          { file: 'a.e2e.ts', line: 3, target: 'android', titlePath: ['same'] },
          { file: 'a.e2e.ts', line: 8, target: 'android', titlePath: ['same'] },
        ],
      });

      expect(await rejection(list())).to.match(
        /same file and titles.*a\.e2e\.ts › same/,
      );
    });
  });
});
