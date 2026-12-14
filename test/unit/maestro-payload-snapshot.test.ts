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
  FAKE_API_KEY,
  FAKE_API_URL,
  FAKE_B2_UPLOAD_URL,
  FAKE_BINARY_ID,
  TUS_PATH,
} from '../helpers/fake-api.js';
import type { RecordedRequest } from '../helpers/record-network.js';

/**
 * What `dcd cloud` and the MCP tool `dcd_run_cloud_test` send for a Maestro
 * run, pinned.
 *
 * Each scenario runs the real command (or the real MCP server, over stdio),
 * from the real entry point, with the network replaced by a recording
 * stand-in (`test/helpers/record-network.ts`).
 * Everything the CLI sent is then compared with
 * `test/fixtures/maestro-payload/snapshot.json`: which requests, in which
 * order, with which headers; every field of the submission; and the name and
 * SHA-256 of every file in the flow zip.
 *
 * The snapshot is the contract with the API for Maestro runs. It changes only
 * when a Maestro submission is meant to change, and then the change is the
 * point of the pull request. It must never change as a side effect of
 * something else, such as a new flag or a new kind of run. To write it again:
 *
 *   UPDATE_PAYLOAD_SNAPSHOT=1 pnpm test:unit
 *
 * Values that differ from run to run are checked here and then replaced by a
 * placeholder: the zip's size and hashes (they follow the compression
 * library), the wrapped keys and ciphertext (random per upload) and the CLI
 * version. Uploads are encrypted, so the zip and the env map are decrypted
 * with the stand-in's key before they are compared.
 */

const execFileAsync = promisify(execFile);

const REPO = path.resolve('.');
const FIXTURES = path.join(REPO, 'test/fixtures/maestro-payload');
const SNAPSHOT_FILE = path.join(FIXTURES, 'snapshot.json');
const UPDATE = process.env.UPDATE_PAYLOAD_SNAPSHOT === '1';

/** Arguments every scenario shares. Paths are relative to the fixtures folder. */
const BASE_ARGS = [
  'cloud',
  '--api-url',
  FAKE_API_URL,
  '--app-binary-id',
  FAKE_BINARY_ID,
  '--async',
];

/** `dcd cloud` scenarios: the arguments after BASE_ARGS. */
const CLI_SCENARIOS: Record<string, string[]> = {
  'android, every flag left at its default': ['--flows', 'plain'],
  'android, every flag that reaches the submission': [
    '--flows',
    'plain',
    '--android-device',
    'pixel-7',
    '--android-api-level',
    '34',
    '--google-play',
    '--name',
    'Nightly smoke',
    '--env',
    'USERNAME=alice',
    '--env',
    'TOKEN=a=b c',
    '--metadata',
    'team=mobile',
    '--metadata',
    'build=42',
    '--include-tags',
    'smoke,regression',
    '--exclude-tags',
    'wip',
    '--maestro-version',
    '2.10.0',
    '--retry',
    '1',
    '--priority',
    'high',
    '--runner-type',
    'cpu1',
    '--device-locale',
    'de_DE',
    '--orientation',
    '90',
    '--report',
    'junit',
    '--render-engine',
    'swiftshader',
    '--show-crosshairs',
    '--maestro-chrome-onboarding',
    '--android-no-snapshot',
    '--disable-animations',
    '--cancel-previous',
    '--repo-name',
    'acme/shop',
    '--branch',
    'main',
    '--commit-sha',
    'abc1234',
    '--pr-number',
    '12',
    '--pr-url',
    'https://example.com/acme/shop/pull/12',
  ],
  'ios': [
    '--flows',
    'plain',
    '--ios-device',
    'iphone-16',
    '--ios-version',
    '18',
    '--exclude-tags',
    'wip',
  ],
  'one flow file, given as a positional': ['plain/login.yaml'],
  'a workspace config: flow globs, tags, execution order, included paths': [
    '--flows',
    'configured',
  ],
  'a config file given with --config': ['--flows', 'plain', '--config', 'ci-config.yaml'],
  'an android device matrix': [
    '--flows',
    'plain',
    '--exclude-tags',
    'wip',
    '--android-device-matrix',
    'pixel-7:34:play',
    '--android-device-matrix',
    'pixel-9:36',
  ],
  'an ios device matrix': [
    '--flows',
    'plain/login.yaml',
    '--ios-device-matrix',
    'iphone-16:18',
    '--ios-device-matrix',
    'iphone-17:26',
  ],
};

/** `dcd_run_cloud_test` scenarios: the tool's arguments. */
const MCP_SCENARIOS: Record<string, Record<string, Json>> = {
  'the MCP tool, every input left at its default': {
    appBinaryId: FAKE_BINARY_ID,
    flowFile: 'plain',
  },
  'the MCP tool, every input that reaches the submission': {
    androidApiLevel: '34',
    androidDevice: 'pixel-7',
    appBinaryId: FAKE_BINARY_ID,
    env: ['USERNAME=alice', 'TOKEN=a=b c'],
    excludeTags: ['wip'],
    flowFile: 'plain',
    googlePlay: true,
    includeTags: ['smoke', 'regression'],
    maestroVersion: '2.10.0',
    name: 'Nightly smoke',
    priority: 'high',
    retry: 1,
    runnerType: 'cpu1',
  },
  'the MCP tool, ios with a config file': {
    appBinaryId: FAKE_BINARY_ID,
    configFile: 'ci-config.yaml',
    flowFile: 'plain',
    iosDevice: 'iphone-16',
    iosVersion: '18',
  },
};

/** Submission fields the CLI sends as a JSON string. */
const JSON_FIELDS = new Set([
  'config',
  'deviceMatrix',
  'enc',
  'env',
  'flowMetadata',
  'metadata',
  'sequentialFlows',
  'testFileNames',
  'testFileOverrides',
  'workspaceConfig',
]);

const ZIP_SIZE = '<size of the uploaded zip>';
const ZIP_SHA256 = '<sha256 of the uploaded zip>';
const ZIP_SHA1 = '<sha1 of the uploaded zip>';
const WRAPPED_KEY = '<wrapped key>';
const CIPHERTEXT = '<ciphertext>';
const CLI_VERSION = '<cli version>';

type Json = boolean | Json[] | null | number | string | { [key: string]: Json };

interface Recorded {
  body: Buffer;
  headers: Record<string, string>;
  method: string;
  url: URL;
}

interface Capture {
  recorded: Recorded[];
  unanswered: string[];
}

const sha = (algorithm: string, data: Buffer) => createHash(algorithm).update(data).digest('hex');

/** Objects with their keys in order, so the file is the same wherever it is written. */
function sorted(value: Json): Json {
  if (Array.isArray(value)) return value.map((item) => sorted(item));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sorted(value[key])]),
    );
  }

  return value;
}

describe('what a Maestro run sends', () => {
  const kek = rawX25519();
  let workDir: string;
  let snapshot: Record<string, Json>;
  const written: Record<string, Json> = {};

  before(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcd-payload-snapshot-'));
    snapshot = fs.existsSync(SNAPSHOT_FILE)
      ? (JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8')) as Record<string, Json>)
      : {};
  });

  after(() => {
    fs.rmSync(workDir, { force: true, recursive: true });
    if (UPDATE) {
      fs.writeFileSync(SNAPSHOT_FILE, `${JSON.stringify(sorted(written), null, 2)}\n`);
    }
  });

  /** Node arguments that load the recorder ahead of `entry`. */
  const nodeArgs = (entry: string) => [
    '--import',
    'tsx/esm',
    '--import',
    pathToFileURL(path.join(REPO, 'test/helpers/record-network.ts')).href,
    path.join(REPO, entry),
  ];

  /** A scratch folder for one scenario, and the environment its process gets. */
  function prepare(index: number): { env: Record<string, string>; recordFile: string } {
    const dir = path.join(workDir, String(index));
    fs.mkdirSync(dir);
    const recordFile = path.join(dir, 'requests.jsonl');
    fs.writeFileSync(recordFile, '');
    return {
      // Not the developer's or the CI job's environment: a CI provider's
      // variables and a stored login both change what is sent.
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
      },
      recordFile,
    };
  }

  function readRecord(recordFile: string): Capture {
    const lines = fs
      .readFileSync(recordFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as RecordedRequest);
    return {
      recorded: lines.map((line) => ({
        body: Buffer.from(line.body, 'base64'),
        headers: line.headers,
        method: line.method,
        url: new URL(line.url),
      })),
      unanswered: lines.filter((line) => !line.answered).map((line) => `${line.method} ${line.url}`),
    };
  }

  /** Run `dcd <args>` in the fixtures folder and return what it sent. */
  async function runCli(args: string[], index: number): Promise<Capture> {
    const { env, recordFile } = prepare(index);
    await execFileAsync(process.execPath, [...nodeArgs('src/index.ts'), ...args], {
      cwd: FIXTURES,
      env,
    }).catch((error: { stdout?: string } & Error) => {
      throw new Error(`dcd ${args.join(' ')} failed: ${error.message}\n${error.stdout ?? ''}`);
    });
    return readRecord(recordFile);
  }

  /** Call `dcd_run_cloud_test` on the MCP server, started in the fixtures folder. */
  async function runMcpTool(toolArgs: Record<string, Json>, index: number): Promise<Capture> {
    const { env, recordFile } = prepare(index);
    const client = new Client({ name: 'payload-snapshot', version: '1.0.0' });
    await client.connect(
      new StdioClientTransport({
        args: nodeArgs('src/mcp/index.ts'),
        command: process.execPath,
        cwd: FIXTURES,
        env,
        stderr: 'ignore',
      }),
    );
    try {
      const result = await client.callTool({ arguments: toolArgs, name: 'dcd_run_cloud_test' });
      expect(result.isError, `the tool failed: ${JSON.stringify(result.content)}`).to.not.equal(true);
    } finally {
      await client.close();
    }

    return readRecord(recordFile);
  }

  /** Name and content hash of every file in a zip, by name. */
  async function zipEntries(zip: Buffer, index: number): Promise<Json> {
    const file = path.join(workDir, String(index), 'flows.zip');
    fs.writeFileSync(file, zip);
    const reader = new StreamZip.async({ file });
    try {
      const names = Object.keys(await reader.entries()).sort();
      const entries: Json[] = [];
      for (const name of names) {
        entries.push({ name, sha256: sha('sha256', await reader.entryData(name)) });
      }

      return entries;
    } finally {
      await reader.close();
    }
  }

  /** The DEK an envelope wraps, and the envelope with its random parts replaced. */
  function openEnvelope(envelope: Record<string, Json>): { dek: Buffer; shown: Json } {
    const dek = refUnwrapDek(envelope.wrapped_key as string, kek.privRaw);
    return {
      dek,
      shown: {
        ...envelope,
        wrapped_key: WRAPPED_KEY,
        ...('ciphertext' in envelope ? { ciphertext: CIPHERTEXT } : {}),
      },
    };
  }

  /**
   * A submission body (`submitFlowTest`, or the matrix estimate that takes the
   * same fields) with its JSON strings decoded and its per-run values checked
   * and replaced. `uploaded` is the zip as storage received it, when there
   * is one yet.
   */
  function describeFields(
    body: Record<string, Json>,
    uploaded?: Buffer,
  ): { fields: Record<string, Json>; zip?: Buffer } {
    const fields: Record<string, Json> = {};
    let zip: Buffer | undefined;

    for (const [name, value] of Object.entries(body)) {
      if (!JSON_FIELDS.has(name)) {
        fields[name] = value;
        continue;
      }

      // Kept apart from a real object, so a field that stops being a JSON
      // string shows up as a change.
      expect(value, `${name} is sent as a JSON string`).to.be.a('string');
      let decoded = JSON.parse(value as string) as Json;

      if (name === 'config') {
        const config = decoded as Record<string, Json>;
        expect(config.version).to.equal(getCliVersion());
        decoded = { ...config, version: CLI_VERSION };
      }

      if (name === 'enc') {
        const { dek, shown } = openEnvelope(decoded as Record<string, Json>);
        if (uploaded) zip = refDecryptContainer(uploaded, dek);
        decoded = shown;
      }

      if (name === 'env' && decoded && typeof decoded === 'object' && 'enc' in decoded) {
        const envelope = (decoded as Record<string, Json>).enc as Record<string, Json>;
        const { dek, shown } = openEnvelope(envelope);
        const plain = refDecryptContainer(Buffer.from(envelope.ciphertext as string, 'base64'), dek);
        decoded = { decrypted: JSON.parse(plain.toString('utf8')) as Json, enc: shown };
      }

      fields[name] = { json: decoded };
    }

    if (uploaded) {
      expect(fields.sha, 'sha is the hash of the uploaded zip').to.equal(sha('sha256', uploaded));
      fields.sha = ZIP_SHA256;
      expect(fields.bytes, 'bytes is the size of the uploaded zip').to.equal(uploaded.length);
      fields.bytes = ZIP_SIZE;
    } else if (typeof fields.sha === 'string') {
      // The estimate is sent before the upload: its hash is checked against
      // the submission's by the caller.
      fields.sha = ZIP_SHA256;
    }

    return { fields, zip };
  }

  /** The request headers, with the values that follow the release or the zip replaced. */
  function describeHeaders(headers: Record<string, string>, uploaded?: Buffer): Json {
    const shown: Record<string, Json> = { ...headers };
    if ('x-dcd-cli-version' in shown) {
      expect(shown['x-dcd-cli-version']).to.equal(getCliVersion());
      shown['x-dcd-cli-version'] = CLI_VERSION;
    }

    for (const name of ['content-length', 'upload-length']) {
      if (name in shown && uploaded) {
        expect(shown[name], name).to.equal(String(uploaded.length));
        shown[name] = ZIP_SIZE;
      }
    }

    if ('x-bz-content-sha1' in shown && uploaded) {
      expect(shown['x-bz-content-sha1']).to.equal(sha('sha1', uploaded));
      shown['x-bz-content-sha1'] = ZIP_SHA1;
    }

    if ('upload-metadata' in shown) {
      // tus sends `key base64value` pairs.
      shown['upload-metadata'] = Object.fromEntries(
        String(shown['upload-metadata'])
          .split(',')
          .map((pair) => {
            const [key, value = ''] = pair.trim().split(' ');
            return [key, Buffer.from(value, 'base64').toString('utf8')];
          }),
      );
    }

    return shown;
  }

  async function describeRun(capture: Capture, index: number): Promise<Json> {
    const find = (method: string, test: (url: URL) => boolean) =>
      capture.recorded.filter((request) => request.method === method && test(request.url));
    const toApi = (pathname: string) => (url: URL) =>
      url.origin === FAKE_API_URL && url.pathname === pathname;

    const toBackblaze = find('POST', (url) => url.href === FAKE_B2_UPLOAD_URL);
    const toStorage = find('POST', (url) => url.pathname.startsWith(TUS_PATH));
    const submits = find('POST', toApi('/uploads/submitFlowTest'));
    expect(toBackblaze, 'one Backblaze upload').to.have.length(1);
    expect(toStorage, 'one storage upload, sent whole').to.have.length(1);
    expect(submits, 'one submission').to.have.length(1);

    // Both stores get the same bytes, and the submission describes them.
    const uploaded = toBackblaze[0].body;
    expect(toStorage[0].body.equals(uploaded), 'both stores got the same zip').to.equal(true);

    const submitBody = JSON.parse(submits[0].body.toString('utf8')) as Record<string, Json>;
    const submission = describeFields(submitBody, uploaded);
    expect(submission.zip, 'the zip is encrypted and its key is in `enc`').to.be.instanceOf(Buffer);

    const requests: Json[] = [];
    for (const request of capture.recorded) {
      const route = `${request.method} ${
        request.url.origin === FAKE_API_URL ? request.url.pathname : request.url.pathname.replace(/\/fake-.*$/, '')
      }`;
      const entry: Record<string, Json> = { request: route };
      const isUpload = request === toBackblaze[0] || request === toStorage[0];
      entry.headers = describeHeaders(request.headers, isUpload ? uploaded : undefined);

      if (request === submits[0]) {
        entry.body = submission.fields;
      } else if (toApi('/uploads/estimateMatrix')(request.url)) {
        const estimate = JSON.parse(request.body.toString('utf8')) as Record<string, Json>;
        expect(estimate.sha, 'the estimate names the zip that is then uploaded').to.equal(submitBody.sha);
        entry.body = describeFields(estimate).fields;
      } else if (toApi('/uploads/getFlowUploadUrl')(request.url)) {
        const body = JSON.parse(request.body.toString('utf8')) as Record<string, Json>;
        expect(body.fileSize).to.equal(uploaded.length);
        entry.body = { ...body, fileSize: ZIP_SIZE };
      } else if (!isUpload && request.body.length > 0) {
        entry.body = request.body.toString('utf8');
      }

      requests.push(entry);
    }

    return {
      requests,
      zip: await zipEntries(submission.zip as Buffer, index),
    };
  }

  const scenarios: Array<[string, (index: number) => Promise<Capture>]> = [
    ...Object.entries(CLI_SCENARIOS).map(
      ([name, args]): [string, (index: number) => Promise<Capture>] => [
        name,
        (index) => runCli([...BASE_ARGS, ...args], index),
      ],
    ),
    ...Object.entries(MCP_SCENARIOS).map(
      ([name, toolArgs]): [string, (index: number) => Promise<Capture>] => [
        name,
        (index) => runMcpTool(toolArgs, index),
      ],
    ),
  ];

  for (const [index, [name, capture]] of scenarios.entries()) {
    it(name, async () => {
      const captured = await capture(index);
      expect(captured.unanswered, 'requests the stand-in API does not know').to.deep.equal([]);

      const described = sorted(await describeRun(captured, index));
      written[name] = described;
      if (UPDATE) return;

      expect(
        snapshot[name],
        'no snapshot for this scenario: see the top of this file for how to write it',
      ).to.not.equal(undefined);
      expect(described).to.deep.equal(snapshot[name]);
    });
  }

  it('has no snapshot left over from a removed scenario', function () {
    if (UPDATE) this.skip();
    expect(Object.keys(snapshot).sort()).to.deep.equal(scenarios.map(([name]) => name).sort());
  });
});
