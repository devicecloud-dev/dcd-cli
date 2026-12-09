import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect } from 'chai';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import StreamZip from 'node-stream-zip';

import { getCliVersion } from '../../src/utils/cli.js';
import {
  rawX25519,
  refDecryptContainer,
  refUnwrapDek,
} from '../helpers/envelope-reference.js';
import {
  HOST_CHILD_NAMES,
  lastListCall,
  RUNNER_CONSTANTS,
  STAND_IN_SUPPORT,
  STAND_IN_VERSIONS,
  writeE2eProject,
} from '../helpers/e2e-project.js';
import {
  FAKE_API_KEY,
  FAKE_API_URL,
  FAKE_B2_UPLOAD_URL,
  FAKE_BINARY_ID,
  FAKE_UPLOAD_ID,
  TUS_PATH,
} from '../helpers/fake-api.js';
import type { RecordedRequest } from '../helpers/record-network.js';

/**
 * `dcd cloud --framework e2e` and the MCP tool with `framework: "e2e"`, whole:
 * the real entry point in a process of its own, against a stand-in API with
 * the network replaced (`test/helpers/record-network.ts`), on a project whose
 * `e2e` is a stand-in too (`test/helpers/e2e-project.ts`).
 *
 * What matters most is what is *not* sent: nothing at all to an API that does
 * not run e2e, and never a file that may hold a secret.
 */

const execFileAsync = promisify(execFile);
const REPO = path.resolve('.');

interface Recorded {
  body: Buffer;
  method: string;
  url: URL;
}

interface Run {
  code: number;
  requests: Recorded[];
  stderr: string;
  stdout: string;
  unanswered: string[];
}

type Json = Record<string, unknown>;

describe('dcd cloud --framework e2e, from the command line to the API', () => {
  const kek = rawX25519();
  let workDir: string;
  let project: string;
  let count = 0;

  before(() => {
    workDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'dcd-e2e-command-')),
    );
  });

  after(() => {
    fs.rmSync(workDir, { force: true, recursive: true });
  });

  beforeEach(() => {
    project = writeE2eProject(path.join(workDir, `project-${count}`), {
      files: {
        '.e2e/report.json': '{}',
        '.env': 'TOKEN=never-uploaded',
        'helpers/login.ts': 'export {};\n',
      },
    });
  });

  // By address: these processes run beside the project, outside the repo,
  // where a bare `tsx/esm` would not be found.
  const nodeArgs = (entry: string) => [
    '--import',
    import.meta.resolve('tsx/esm'),
    '--import',
    pathToFileURL(path.join(REPO, 'test/helpers/record-network.ts')).href,
    path.join(REPO, entry),
  ];

  /** A scratch folder for one process, and the environment it gets. */
  function prepare(extraEnv: Record<string, string>) {
    const dir = path.join(workDir, `run-${count++}`);
    fs.mkdirSync(dir);
    const recordFile = path.join(dir, 'requests.jsonl');
    fs.writeFileSync(recordFile, '');
    return {
      dir,
      // Not the developer's or the CI job's environment.
      env: {
        DCD_API_URL: FAKE_API_URL,
        DCD_CONFIG_DIR: dir,
        DCD_MANIFEST_URL: `${FAKE_API_URL}/manifest`,
        DCD_TELEMETRY_DISABLED: '1',
        DCD_TEST_KEK_PUBLIC: kek.pubRaw.toString('base64'),
        DCD_TEST_RECORD_FILE: recordFile,
        DEVICE_CLOUD_API_KEY: FAKE_API_KEY,
        HOME: dir,
        NO_COLOR: '1',
        PATH: process.env.PATH ?? '',
        TMPDIR: dir,
        ...extraEnv,
      },
      recordFile,
    };
  }

  function readRecord(recordFile: string) {
    const lines = fs
      .readFileSync(recordFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as RecordedRequest);
    return {
      requests: lines.map((line) => ({
        body: Buffer.from(line.body, 'base64'),
        method: line.method,
        url: new URL(line.url),
      })),
      unanswered: lines
        .filter((line) => !line.answered)
        .map((line) => `${line.method} ${line.url}`),
    };
  }

  const ON = { DCD_TEST_E2E: JSON.stringify(STAND_IN_SUPPORT) };

  /**
   * The variables the project's own code was listed with, apart from what
   * every list gets and the run's own. The process that listed them holds an
   * API key and the settings above: none of it is the project's to read.
   */
  const leaked = (dir: string, own: string[] = []): string[] =>
    lastListCall(dir).names.filter(
      (name) =>
        ![
          ...HOST_CHILD_NAMES,
          ...Object.keys(RUNNER_CONSTANTS),
          ...own,
          // Node on macOS adds this to every process it starts.
          '__CF_USER_TEXT_ENCODING',
        ].includes(name),
    );
  const BASE = ['cloud', '--api-url', FAKE_API_URL, '--framework', 'e2e'];
  const WITH_APP = [...BASE, '--app-binary-id', FAKE_BINARY_ID];

  /** Run `dcd <args>` beside the project and return what it printed and sent. */
  async function dcd(
    args: string[],
    extraEnv: Record<string, string> = {},
  ): Promise<Run> {
    const { env, recordFile } = prepare(extraEnv);
    const done = await execFileAsync(
      process.execPath,
      [...nodeArgs('src/index.ts'), ...args],
      // A command that never ends (one left polling for results) fails its
      // test here instead of holding the whole run open.
      { cwd: workDir, env, killSignal: 'SIGKILL', timeout: 45_000 },
    ).then(
      (ok) => ({ code: 0, stderr: ok.stderr, stdout: ok.stdout }),
      (error: { code?: number; stderr?: string; stdout?: string }) => ({
        code: typeof error.code === 'number' ? error.code : -1,
        stderr: error.stderr ?? '',
        stdout: error.stdout ?? '',
      }),
    );
    return { ...done, ...readRecord(recordFile) };
  }

  const sent = (run: { requests: Recorded[] }) =>
    run.requests.map(
      (request) =>
        `${request.method} ${request.url.origin === FAKE_API_URL ? request.url.pathname : request.url.host}`,
    );
  const uploads = (run: { requests: Recorded[] }) =>
    run.requests.filter((request) => request.method !== 'GET');

  /** The submit as the API would read it: JSON strings decoded, sealed parts opened. */
  async function openSubmit(run: { requests: Recorded[] }, dir: string) {
    const find = (test: (url: URL) => boolean) =>
      run.requests.filter(
        (request) => request.method === 'POST' && test(request.url),
      );
    const toBackblaze = find((url) => url.href === FAKE_B2_UPLOAD_URL);
    const toStorage = find((url) => url.pathname.startsWith(TUS_PATH));
    const submits = find(
      (url) =>
        url.origin === FAKE_API_URL &&
        url.pathname === '/uploads/submitE2eTest',
    );
    expect(toBackblaze, 'one Backblaze upload').to.have.length(1);
    expect(toStorage, 'one storage upload').to.have.length(1);
    expect(submits, 'one submit').to.have.length(1);

    const uploaded = toBackblaze[0].body;
    expect(toStorage[0].body.equals(uploaded)).to.equal(true);

    const body = JSON.parse(submits[0].body.toString('utf8')) as Json;
    expect(body.sha).to.equal(
      createHash('sha256').update(uploaded).digest('hex'),
    );
    expect(body.bytes).to.equal(uploaded.length);

    const enc = JSON.parse(body.enc as string) as { wrapped_key: string };
    const zip = refDecryptContainer(
      uploaded,
      refUnwrapDek(enc.wrapped_key, kek.privRaw),
    );
    const zipFile = path.join(dir, `opened-${count++}.zip`);
    fs.writeFileSync(zipFile, zip);
    const reader = new StreamZip.async({ file: zipFile });
    let files: string[];
    try {
      files = Object.keys(await reader.entries()).sort();
    } finally {
      await reader.close();
    }

    let env = JSON.parse(body.env as string) as Json;
    if ('enc' in env) {
      const sealed = env.enc as { ciphertext: string; wrapped_key: string };
      env = JSON.parse(
        refDecryptContainer(
          Buffer.from(sealed.ciphertext, 'base64'),
          refUnwrapDek(sealed.wrapped_key, kek.privRaw),
        ).toString('utf8'),
      ) as Json;
    }

    const { bytes: _bytes, enc: _enc, env: _env, sha: _sha, ...rest } = body;
    const fields: Json = {
      ...rest,
      config: JSON.parse(body.config as string) as Json,
      ...(typeof body.metadata === 'string'
        ? { metadata: JSON.parse(body.metadata) as Json }
        : {}),
    };
    return {
      fields,
      env,
      files,
      // Everything that left the process, as text, to search for a secret.
      wire: run.requests.map((request) => request.body.toString('latin1')).join('\n'),
    };
  }

  const ANDROID_TESTS = [
    {
      file: 'tests/home.e2e.ts',
      ids: ['android:tests/home.e2e.ts:6'],
      line: 6,
      tags: ['smoke'],
      target: 'android',
      titlePath: ['home shows the welcome text'],
    },
    {
      file: 'tests/explore.e2e.ts',
      ids: ['android:tests/explore.e2e.ts:15'],
      line: 15,
      tags: ['regression'],
      target: 'android',
      titlePath: ['explore tab', 'fails on purpose'],
    },
    {
      file: 'tests/serial.e2e.ts',
      ids: ['android:tests/serial.e2e.ts:7', 'android:tests/serial.e2e.ts:13'],
      line: 7,
      serial: true,
      tags: ['smoke', 'slow'],
      target: 'android',
      titlePath: ['serial pair'],
    },
  ];
  const PROJECT_FILES = [
    'e2e.config.ts',
    'helpers/login.ts',
    'package-lock.json',
    'package.json',
    'tests/explore.e2e.ts',
    'tests/home.e2e.ts',
    'tests/serial.e2e.ts',
  ];

  describe('an API that does not run e2e', () => {
    for (const [what, env] of [
      ['from before e2e', {}],
      [
        'that lists no version',
        { DCD_TEST_E2E: JSON.stringify({ supportedVersions: [] }) },
      ],
    ] as Array<[string, Record<string, string>]>) {
      it(`${what}: refused in its own words, with nothing uploaded`, async () => {
        const run = await dcd([...WITH_APP, project, '--android-device', 'pixel-7'], env);

        expect(run.code).to.equal(1);
        expect(run.stderr + run.stdout).to.include(
          'DeviceCloud does not run e2e tests yet.',
        );
        expect(uploads(run)).to.deep.equal([]);
        // Refused before the project is even read.
        expect(
          fs.existsSync(path.join(project, 'node_modules/e2e/last-call.json')),
        ).to.equal(false);
      });
    }
  });

  describe('flags', () => {
    it('refuses the ones that mean nothing to an e2e project, before any request', async () => {
      const run = await dcd(
        [...WITH_APP, project, '--maestro-version', '2.10.0', '--exclude-flows', 'wip'],
        ON,
      );

      expect(run.code).to.equal(1);
      expect(run.stderr).to.include(
        '--maestro-version, --exclude-flows apply to Maestro runs and cannot be used with --framework e2e.',
      );
      expect(run.requests).to.deep.equal([]);
    });

    it('refuses a device matrix and a report e2e runs do not have', async () => {
      const matrix = await dcd(
        [...WITH_APP, project, '--android-device-matrix', 'pixel-7:34'],
        ON,
      );
      expect(matrix.stderr).to.include('--ios-device-matrix/--android-device-matrix applies to Maestro runs');
      expect(matrix.requests).to.deep.equal([]);

      const report = await dcd([...WITH_APP, project, '--report', 'html'], ON);
      expect(report.stderr).to.include(
        '--report html is not available with --framework e2e. Use --report junit.',
      );
      expect(report.requests).to.deep.equal([]);
    });

    it('refuses --target on a run that is not e2e', async () => {
      const run = await dcd(
        ['cloud', '--api-url', FAKE_API_URL, '--app-binary-id', FAKE_BINARY_ID, '--target', 'ios', project],
        ON,
      );
      expect(run.code).to.equal(1);
      expect(run.stderr).to.include('--target requires --framework e2e');
      expect(run.requests).to.deep.equal([]);
    });

    it('asks for the project when only an app is given', async () => {
      const run = await dcd([...WITH_APP], ON);
      expect(run.code).to.equal(1);
      expect(run.stderr).to.include('You must provide the e2e project');
      expect(uploads(run)).to.deep.equal([]);
    });
  });

  it('a dry run lists the tests and every file, and uploads nothing', async () => {
    const run = await dcd(
      [...WITH_APP, project, '--android-device', 'pixel-7', '-e', 'TOKEN=hunter2hunter2', '--dry-run'],
      ON,
    );

    expect(run.code, run.stderr).to.equal(0);
    expect(uploads(run)).to.deep.equal([]);
    expect(run.stdout).to.include('--framework e2e is experimental');
    expect(run.stdout).to.include('Dry run mode');
    for (const line of [
      'tests/home.e2e.ts › home shows the welcome text',
      'tests/explore.e2e.ts › explore tab › fails on purpose',
      'tests/serial.e2e.ts › serial pair (serial group of 2, one device)',
      ...PROJECT_FILES,
      '.env may hold secrets',
      'node_modules/ dependencies',
      '.e2e/ e2e output',
    ]) {
      expect(run.stdout, line).to.include(line);
    }

    // The value of -e is masked, as in a Maestro run's summary.
    expect(run.stdout).to.include('TOKEN=***');
    expect(run.stdout).to.not.include('hunter2hunter2');
    expect(run.stdout).to.not.include('never-uploaded');
  });

  it('shows the notices that can apply to an e2e run, and none about Maestro versions', async () => {
    const notice = (slug: string, rules?: Json[]) => ({
      body: `${slug} body`,
      dismissible: false,
      id: slug,
      learnMoreUrl: null,
      level: 'info',
      match: rules ? { rules } : null,
      slug,
      title: `${slug} title`,
    });
    const run = await dcd(
      [...WITH_APP, project, '--android-device', 'pixel-7', '--dry-run'],
      {
        ...ON,
        DCD_TEST_NOTICES: JSON.stringify([
          notice('for-everyone'),
          notice('for-e2e', [{ field: 'framework', op: 'equals', value: 'e2e' }]),
          // Aimed at Maestro runs that name no version: without the filter
          // every e2e run would match it.
          notice('maestro-default', [
            { field: 'requested_maestro_version', op: 'absent' },
          ]),
          notice('for-ios', [{ field: 'platform', op: 'equals', value: 'ios' }]),
        ]),
      },
    );

    expect(run.code, run.stderr).to.equal(0);
    expect(run.stdout).to.include('for-everyone title');
    expect(run.stdout).to.include('for-e2e title');
    expect(run.stdout).to.not.include('maestro-default');
    expect(run.stdout).to.not.include('for-ios');
  });

  it('submits the tests of the target for the device, and the project without its secrets', async () => {
    const run = await dcd(
      [
        ...WITH_APP,
        '--flows',
        project,
        '--android-device',
        'pixel-7',
        '--android-api-level',
        '34',
        '--name',
        'Nightly e2e',
        '-e',
        'USERNAME=alice',
        '-m',
        'team=mobile',
        '--repo-name',
        'acme/shop',
        '--branch',
        'main',
        '--retry',
        '1',
        '--priority',
        'high',
        '--runner-type',
        'cpu1',
        '--report',
        'junit',
        '--async',
        '--json',
      ],
      ON,
    );

    expect(run.code, run.stderr).to.equal(0);
    expect(run.unanswered).to.deep.equal([]);
    expect(sent(run).filter((line) => line.startsWith('POST /'))).to.deep.equal([
      'POST /uploads/getFlowUploadUrl',
      'POST /uploads/submitE2eTest',
    ]);

    const { env, fields, files, wire } = await openSubmit(run, workDir);
    expect(fields).to.deep.equal({
      androidApiLevel: '34',
      androidDevice: 'pixel-7',
      appBinaryId: FAKE_BINARY_ID,
      backblazeSuccess: true,
      config: {
        androidNoSnapshot: false,
        autoRetriesRemaining: 1,
        googlePlay: false,
        report: 'junit',
        showCrosshairs: false,
        version: getCliVersion(),
      },
      e2e: { tests: ANDROID_TESTS, versions: STAND_IN_VERSIONS },
      framework: 'e2e',
      id: FAKE_UPLOAD_ID,
      metadata: {
        userMetadata: { gh_branch: 'main', gh_repo: 'acme/shop', team: 'mobile' },
      },
      name: 'Nightly e2e',
      path: `7/tests/${FAKE_UPLOAD_ID}.zip`,
      priority: 'high',
      runnerType: 'cpu1',
      supabaseSuccess: true,
      useTus: true,
    });
    expect(env).to.deep.equal({ USERNAME: 'alice' });
    expect(files).to.deep.equal(PROJECT_FILES);
    expect(wire).to.not.include('never-uploaded');
    expect(wire).to.not.include('alice');

    // The tests were listed for this run: the android target, with -e set.
    expect(lastListCall(project).args).to.deep.equal(['list', '--reporter', 'json']);

    const output = JSON.parse(run.stdout) as {
      framework: string;
      status: string;
      tests: Array<{ flowName: string; name: string; tags: string[] }>;
      uploadId: string;
    };
    expect(output).to.include({
      framework: 'e2e',
      status: 'PENDING',
      uploadId: FAKE_UPLOAD_ID,
    });
    expect(output.tests.map((test) => [test.name, test.flowName, test.tags])).to.deep.equal([
      ['tests/home.e2e.ts › home shows the welcome text', 'home shows the welcome text', ['smoke']],
      ['tests/explore.e2e.ts › explore tab › fails on purpose', 'explore tab › fails on purpose', ['regression']],
      ['tests/serial.e2e.ts › serial pair', 'serial pair', ['smoke', 'slow']],
    ]);
  });

  describe('a run that waits for its results', () => {
    const ended = (...statuses: string[]) => ({
      ...ON,
      DCD_TEST_E2E_STATUSES: JSON.stringify(statuses),
    });
    const WAIT = [...WITH_APP, '--android-device', 'pixel-7'];

    it('exits 0 when every test passed, and says so as JSON', async () => {
      const run = await dcd(
        [...WAIT, project, '--json'],
        ended('PASSED', 'PASSED', 'PASSED'),
      );

      expect(run.code, run.stderr).to.equal(0);
      expect(run.unanswered).to.deep.equal([]);
      const output = JSON.parse(run.stdout) as {
        tests: Array<{ flowName: string; name: string; status: string; tags: string[] }>;
      };
      expect(output).to.include({
        framework: 'e2e',
        status: 'PASSED',
        uploadId: FAKE_UPLOAD_ID,
      });
      expect(
        output.tests.map((test) => [test.name, test.flowName, test.status, test.tags]),
      ).to.deep.equal([
        ['tests/home.e2e.ts › home shows the welcome text', 'home shows the welcome text', 'PASSED', ['smoke']],
        ['tests/explore.e2e.ts › explore tab › fails on purpose', 'explore tab › fails on purpose', 'PASSED', ['regression']],
        ['tests/serial.e2e.ts › serial pair', 'serial pair', 'PASSED', ['smoke', 'slow']],
      ]);
    });

    it('exits with the failed-run code when a test failed, and shows which and why', async () => {
      const run = await dcd([...WAIT, project], ended('PASSED', 'FAILED', 'PASSED'));

      expect(run.code).to.equal(2);
      expect(run.stdout).to.include(
        'tests/explore.e2e.ts › explore tab › fails on purpose',
      );
      expect(run.stdout).to.include('expected "Welcome" to be visible');
    });

    it('says a failed run is an e2e run in its JSON too', async () => {
      const run = await dcd(
        [...WAIT, project, '--json'],
        ended('PASSED', 'FAILED', 'PASSED'),
      );

      expect(run.code).to.equal(2);
      const output = JSON.parse(run.stdout) as {
        tests: Array<{ failReason?: string; status: string }>;
      };
      expect(output).to.include({ framework: 'e2e', status: 'FAILED' });
      expect(output.tests.map((test) => test.status)).to.deep.equal([
        'PASSED',
        'FAILED',
        'PASSED',
      ]);
      expect(output.tests[1].failReason).to.equal(
        'expected "Welcome" to be visible',
      );
    });

    it('downloads the JUnit report of a run, failed or not', async () => {
      for (const statuses of [
        ['PASSED', 'PASSED', 'PASSED'],
        ['FAILED', 'PASSED', 'PASSED'],
      ]) {
        const junit = path.join(workDir, `junit-${count}.xml`);
        const run = await dcd(
          [...WAIT, project, '--report', 'junit', '--junit-path', junit],
          ended(...statuses),
        );

        expect(run.code).to.equal(statuses.includes('FAILED') ? 2 : 0);
        expect(fs.readFileSync(junit, 'utf8')).to.include('<testsuites');
      }
    });
  });

  it('refuses a framework it does not know, and sends nothing', async () => {
    const run = await dcd(
      [
        'cloud',
        '--api-url',
        FAKE_API_URL,
        '--framework',
        'appium',
        '--app-binary-id',
        FAKE_BINARY_ID,
        project,
      ],
      ON,
    );

    expect(run.code).to.equal(1);
    expect(run.stderr + run.stdout).to.match(/framework/i);
    expect(run.stderr + run.stdout).to.include('maestro, e2e');
    expect(uploads(run)).to.deep.equal([]);
  });

  it('runs one file of the project, on the target asked for, with the tags asked for', async () => {
    const run = await dcd(
      [
        ...WITH_APP,
        path.join(project, 'tests/serial.e2e.ts'),
        '--target',
        'ios',
        '--include-tags',
        'smoke',
        '--exclude-tags',
        'nightly',
        '-e',
        'DCD_TEST_PROBE=from-the-run',
        '--async',
      ],
      ON,
    );

    expect(run.code, run.stderr).to.equal(0);
    // Listed with the run's variables set: a config may read them.
    expect(lastListCall(project).probe).to.equal('from-the-run');
    // And with none of the command's own, its API key among them.
    expect(leaked(project, ['DCD_TEST_PROBE'])).to.deep.equal([]);
    expect(lastListCall(project).values).to.deep.include(RUNNER_CONSTANTS);
    expect(lastListCall(project).args).to.deep.equal([
      'list',
      '--reporter',
      'json',
      '--target',
      'ios',
      '--tag',
      'smoke',
      '--exclude-tag',
      'nightly',
      '--',
      'tests/serial.e2e.ts',
    ]);

    const { fields, files } = await openSubmit(run, workDir);
    expect(
      (fields.e2e as { tests: Array<{ file: string; target: string }> }).tests.map(
        (test) => [test.file, test.target],
      ),
    ).to.deep.equal([['tests/serial.e2e.ts', 'ios']]);
    // The whole project goes: a test may import any file of it.
    expect(files).to.deep.equal(PROJECT_FILES);
    expect(run.stdout).to.include('Created 1 test');
  });

  it('picks the target from the device flags when the app is a build id', async () => {
    const run = await dcd(
      [...WITH_APP, project, '--ios-device', 'iphone-16', '--ios-version', '18', '--async'],
      ON,
    );

    expect(run.code, run.stderr).to.equal(0);
    const { fields } = await openSubmit(run, workDir);
    expect(
      new Set(
        (fields.e2e as { tests: Array<{ target: string }> }).tests.map(
          (test) => test.target,
        ),
      ),
    ).to.deep.equal(new Set(['ios']));
    expect(fields).to.include({ iOSDevice: 'iphone-16', iOSVersion: '18' });
  });

  it('asks for --target when nothing says which platform the build is for', async () => {
    const run = await dcd([...WITH_APP, project, '--async'], ON);

    expect(run.code).to.equal(1);
    expect(run.stderr).to.match(/2 targets \(android, ios\).*Pass --target <name>/);
    expect(uploads(run)).to.deep.equal([]);
  });

  describe('the MCP tool', () => {
    async function callTool(
      toolArgs: Json,
      extraEnv: Record<string, string> = {},
      name = 'dcd_run_cloud_test',
    ) {
      const { env, recordFile } = prepare(extraEnv);
      const client = new Client({ name: 'e2e-command-test', version: '1.0.0' });
      await client.connect(
        new StdioClientTransport({
          args: nodeArgs('src/mcp/index.ts'),
          command: process.execPath,
          cwd: workDir,
          env,
          stderr: 'ignore',
        }),
      );
      try {
        const result = await client.callTool({
          arguments: toolArgs,
          name,
        });
        const text = (result.content as Array<{ text: string }>)[0].text;
        return { isError: result.isError === true, text, ...readRecord(recordFile) };
      } finally {
        await client.close();
      }
    }

    it('submits an e2e project, with a secret read from its own environment', async () => {
      const call = await callTool(
        {
          appBinaryId: FAKE_BINARY_ID,
          env: ['USERNAME=alice'],
          envFromHost: ['MODEL_KEY'],
          flowFile: project,
          framework: 'e2e',
          iosDevice: 'iphone-16',
          iosVersion: '18',
          name: 'From an agent',
          retry: 2,
        },
        { ...ON, DCD_MCP_ENV_ALLOW: 'MODEL_KEY', MODEL_KEY: 'sk-from-the-host' },
      );

      expect(call.isError, call.text).to.equal(false);
      expect(call.unanswered).to.deep.equal([]);
      const result = JSON.parse(call.text) as Json;
      expect(result).to.include({
        framework: 'e2e',
        status: 'PENDING',
        uploadId: FAKE_UPLOAD_ID,
      });
      // The key is in the run's sealed environment and nowhere else.
      expect(call.text).to.not.include('sk-from-the-host');

      const { env, fields, files, wire } = await openSubmit(call, workDir);
      expect(env).to.deep.equal({
        MODEL_KEY: 'sk-from-the-host',
        USERNAME: 'alice',
      });
      expect(wire).to.not.include('sk-from-the-host');
      expect(files).to.deep.equal(PROJECT_FILES);
      expect(fields).to.deep.include({
        appBinaryId: FAKE_BINARY_ID,
        config: {
          autoRetriesRemaining: 2,
          googlePlay: false,
          version: getCliVersion(),
        },
        framework: 'e2e',
        iOSDevice: 'iphone-16',
        iOSVersion: '18',
        name: 'From an agent',
        runnerType: 'default',
      });
      expect(
        (fields.e2e as { tests: Array<{ target: string }> }).tests.every(
          (test) => test.target === 'ios',
        ),
      ).to.equal(true);
    });

    it('passes on no variable the server was not set up to pass on', async () => {
      const call = await callTool(
        {
          appBinaryId: FAKE_BINARY_ID,
          envFromHost: ['DEVICE_CLOUD_API_KEY'],
          flowFile: project,
          framework: 'e2e',
          target: 'android',
        },
        ON,
      );

      expect(call.isError).to.equal(true);
      expect(call.text).to.include('DEVICE_CLOUD_API_KEY may not be passed on');
      expect(call.text).to.not.include(FAKE_API_KEY);
      expect(call.requests).to.deep.equal([]);
    });

    // The server's environment holds its API key and whatever its host set.
    // An agent picks the project, and a preview is enough to run its code.
    it("lists a project's tests without the server's environment", async () => {
      const server = {
        ...ON,
        AWS_SESSION_TOKEN: 'planted',
        DCD_MCP_ENV_ALLOW: 'MODEL_KEY',
        MODEL_KEY: 'sk-from-the-host',
      };
      const preview = {
        appBinaryId: FAKE_BINARY_ID,
        dryRun: true,
        flowFile: project,
        framework: 'e2e',
        target: 'android',
      };

      const plain = await callTool(preview, server);
      expect(plain.isError, plain.text).to.equal(false);
      expect(leaked(project)).to.deep.equal([]);
      expect(lastListCall(project).names).to.include('PATH');

      // What the server's owner allowed and the call asked for, and no more.
      const named = await callTool(
        { ...preview, env: ['USERNAME=alice'], envFromHost: ['MODEL_KEY'] },
        server,
      );
      expect(named.isError, named.text).to.equal(false);
      expect(leaked(project)).to.deep.equal(['MODEL_KEY', 'USERNAME']);
    });

    it('previews a run without uploading', async () => {
      const call = await callTool(
        {
          appBinaryId: FAKE_BINARY_ID,
          dryRun: true,
          env: ['DCD_TEST_PROBE=from-the-tool'],
          flowFile: project,
          framework: 'e2e',
          target: 'android',
        },
        ON,
      );

      expect(call.isError, call.text).to.equal(false);
      expect(lastListCall(project).probe).to.equal('from-the-tool');
      const result = JSON.parse(call.text) as {
        tests: Array<{ name: string; serial: boolean }>;
        upload: { files: string[]; leftOut: Array<{ path: string; why: string }> };
      };
      expect(result).to.deep.include({
        dryRun: true,
        framework: 'e2e',
        target: 'android',
        versions: STAND_IN_VERSIONS,
      });
      expect(result.tests.map((test) => [test.name, test.serial])).to.deep.equal([
        ['tests/home.e2e.ts › home shows the welcome text', false],
        ['tests/explore.e2e.ts › explore tab › fails on purpose', false],
        ['tests/serial.e2e.ts › serial pair', true],
      ]);
      expect(result.upload.files).to.deep.equal(PROJECT_FILES);
      expect(result.upload.leftOut).to.deep.include({
        path: '.env',
        why: 'may hold secrets',
      });
      expect(uploads(call)).to.deep.equal([]);
    });

    it('refuses Maestro inputs with e2e, and e2e inputs without it', async () => {
      const maestroOnly = await callTool(
        {
          appBinaryId: FAKE_BINARY_ID,
          flowFile: project,
          framework: 'e2e',
          maestroVersion: '2.10.0',
        },
        ON,
      );
      expect(maestroOnly.isError).to.equal(true);
      expect(maestroOnly.text).to.include(
        'maestroVersion applies to Maestro runs and cannot be used with framework "e2e"',
      );
      expect(maestroOnly.requests).to.deep.equal([]);

      const e2eOnly = await callTool(
        { appBinaryId: FAKE_BINARY_ID, flowFile: project, target: 'ios' },
        ON,
      );
      expect(e2eOnly.isError).to.equal(true);
      expect(e2eOnly.text).to.include('target and envFromHost need framework "e2e"');
      expect(e2eOnly.requests).to.deep.equal([]);
    });

    it('says the same as the command when the API does not run e2e', async () => {
      const call = await callTool({
        appBinaryId: FAKE_BINARY_ID,
        flowFile: project,
        framework: 'e2e',
        target: 'android',
      });

      expect(call.isError).to.equal(true);
      expect(call.text).to.include('DeviceCloud does not run e2e tests yet.');
      expect(uploads(call)).to.deep.equal([]);
    });

    it('lists the e2e versions beside the devices only once the API runs e2e', async () => {
      const listed = async (env: Record<string, string>) => {
        const call = await callTool({}, env, 'dcd_list_devices');
        expect(call.isError).to.equal(false);
        return JSON.parse(call.text) as Json;
      };

      const before = await listed({});
      expect(before).to.include.keys('android', 'ios', 'maestro');
      expect(before).to.not.have.property('e2e');

      const empty = await listed({
        DCD_TEST_E2E: JSON.stringify({ supportedVersions: [] }),
      });
      expect(empty).to.not.have.property('e2e');

      const on = await listed(ON);
      expect(on.e2e).to.deep.equal(STAND_IN_SUPPORT);
      // What a Maestro user reads is the same either way.
      const { e2e: _e2e, ...rest } = on;
      expect(rest).to.deep.equal(before);
    });
  });
});
