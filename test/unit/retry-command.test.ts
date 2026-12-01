import { expect } from 'chai';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import {
  failedAttemptsOfFlow,
  latestAttempts,
  retryCommand,
} from '../../src/commands/retry.js';
import type { components } from '../../src/types/generated/schema.types.js';

type ResultRow = components['schemas']['TResultResponse'];

const API = 'https://api.devicecloud.dev';
const UPLOAD = '3f2b8c1e-5d4a-4c6b-9e7f-0a1b2c3d4e5f';

const row = (
  id: number,
  name: string,
  status: string,
  extra: Partial<ResultRow> = {},
): ResultRow => ({ id, test_file_name: name, status, ...extra });

interface Call {
  body?: unknown;
  headers: Record<string, string>;
  method: string;
  url: string;
}

type Route = (call: Call) => { body: unknown; status: number };

/** Answer each request with `route`, recording what was sent. */
function stubFetch(route: Route): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const { body, status } = route(call);
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return calls;
}

class ExitError extends Error {
  constructor(public code: number) {
    super(`exit ${code}`);
  }
}

/** Run `dcd retry`, capturing stdout and the exit code. */
async function run(args: Record<string, unknown>): Promise<{ exit: number; out: string }> {
  let out = '';
  const write = process.stdout.write.bind(process.stdout);
  const errWrite = process.stderr.write.bind(process.stderr);
  const log = console.log;
  const error = console.error;
  const exit = process.exit;
  const capture = ((chunk: string) => {
    out += chunk;
    return true;
  }) as typeof process.stdout.write;
  process.stdout.write = capture;
  process.stderr.write = capture;
  console.log = (...parts: unknown[]) => {
    out += parts.join(' ') + '\n';
  };
  console.error = console.log;
  process.exit = ((code?: number) => {
    throw new ExitError(code ?? 0);
  }) as typeof process.exit;
  let code = 0;
  try {
    await (retryCommand.run as (c: unknown) => Promise<void>)({
      args: { 'api-key': 'k', 'api-url': API, ...args },
      rawArgs: [],
    });
  } catch (error_) {
    if (!(error_ instanceof ExitError)) throw error_;
    code = error_.code;
  } finally {
    process.stdout.write = write;
    process.stderr.write = errWrite;
    console.log = log;
    console.error = error;
    process.exit = exit;
  }

  return { exit: code, out: stripVTControlCharacters(out) };
}

describe('dcd retry', () => {
  const realFetch = globalThis.fetch;
  const ORIGINAL_ENV = { ...process.env };
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcd-retry-test-'));
    process.env.DCD_CONFIG_DIR = tempDir;
    process.env.DCD_TELEMETRY_DISABLED = '1';
    delete process.env.DEVICE_CLOUD_API_KEY;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    process.env = { ...ORIGINAL_ENV };
    fs.rmSync(tempDir, { force: true, recursive: true });
  });

  describe('latestAttempts', () => {
    it('keeps the newest attempt of each test, following retry chains', () => {
      const rows = [
        row(1, 'a.yaml', 'FAILED'),
        row(2, 'b.yaml', 'PASSED'),
        row(3, 'a.yaml', 'FAILED', { retry_of: 1 }),
        row(4, 'a.yaml', 'PASSED', { retry_of: 3 }),
      ];
      expect(latestAttempts(rows).map((r) => r.id)).to.deep.equal([2, 4]);
    });

    it('treats the same flow on two devices as two tests', () => {
      const rows = [
        row(1, 'a.yaml', 'FAILED', { simulator_name: 'pixel' }),
        row(2, 'a.yaml', 'FAILED', { simulator_name: 'iphone' }),
      ];
      expect(latestAttempts(rows).map((r) => r.id)).to.deep.equal([1, 2]);
    });
  });

  describe('failedAttemptsOfFlow', () => {
    const rows = [
      row(1, 'flows/login.yaml', 'FAILED'),
      row(2, 'flows/checkout.yaml', 'PASSED'),
      row(3, 'flows/login.yaml', 'FAILED', { retry_of: 1 }),
      row(4, 'other/login.yml', 'FAILED'),
      row(5, 'flows/search.yaml', 'FAILED', { simulator_name: 'pixel' }),
      row(6, 'flows/search.yaml', 'PASSED', { simulator_name: 'iphone' }),
    ];

    for (const flow of ['flows/login.yaml', './flows/login.yaml']) {
      it(`matches the full path "${flow}" and returns only the newest failed attempt`, () => {
        expect(failedAttemptsOfFlow(rows, flow, UPLOAD).map((r) => r.id)).to.deep.equal([3]);
      });
    }

    for (const flow of ['search', 'search.yaml', 'flows/search.yaml']) {
      it(`matches "${flow}" and returns only the devices it failed on`, () => {
        expect(failedAttemptsOfFlow(rows, flow, UPLOAD).map((r) => r.id)).to.deep.equal([5]);
      });
    }

    it('refuses a bare name that matches two files, and lists them', () => {
      expect(() => failedAttemptsOfFlow(rows, 'login', UPLOAD)).to.throw(
        /matches more than one flow[\s\S]*flows\/login\.yaml[\s\S]*other\/login\.yml/,
      );
    });

    it('says which flows the upload has when none matches', () => {
      expect(() => failedAttemptsOfFlow(rows, 'nope', UPLOAD)).to.throw(
        /No flow called "nope"[\s\S]*flows\/checkout\.yaml/,
      );
    });

    it('refuses a flow whose latest attempt did not fail', () => {
      expect(() => failedAttemptsOfFlow(rows, 'checkout', UPLOAD)).to.throw(
        /flows\/checkout\.yaml has no failed attempt to retry\. Its latest attempt is passed\./,
      );
    });

    it('does not match a path suffix that is only part of a folder name', () => {
      expect(() => failedAttemptsOfFlow([row(1, 'myflows/login.yaml', 'FAILED')], 'flows/login.yaml', UPLOAD))
        .to.throw(/No flow called/);
    });
  });

  describe('arguments', () => {
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      ['nothing to retry', {}, /Say what to retry/],
      ['both ids', { 'upload-id': UPLOAD, 'result-id': '5' }, /not both/],
      ['--flow without an upload', { flow: 'login', 'result-id': '5' }, /--flow needs --upload-id/],
      ['an empty --flow', { flow: ' ', 'upload-id': UPLOAD }, /--flow needs a flow name/],
      ['an upload id that is not a UUID', { 'upload-id': 'abc' }, /must be an upload's UUID/],
      ['a result id that is not a number', { 'result-id': '12a' }, /positive whole number/],
      ['a result id of 0', { 'result-id': '0' }, /positive whole number/],
    ];

    for (const [label, args, message] of cases) {
      it(`refuses ${label} without calling the API`, async () => {
        const calls = stubFetch(() => ({ body: {}, status: 500 }));

        const { exit, out } = await run(args);

        expect(exit).to.equal(1);
        expect(out).to.match(message);
        expect(calls).to.have.length(0);
      });
    }
  });

  it('retries one result with --result-id', async () => {
    const calls = stubFetch(() => ({ body: { id: 99, message: 'Retry in progress' }, status: 201 }));

    const { exit, out } = await run({ json: true, 'result-id': '42' });

    expect(exit).to.equal(0);
    expect(calls).to.have.length(1);
    expect(calls[0].url).to.equal(`${API}/uploads/retryTest`);
    expect(calls[0].method).to.equal('POST');
    expect(calls[0].headers['x-app-api-key']).to.equal('k');
    expect(calls[0].body).to.deep.equal({ resultId: 42 });
    expect(JSON.parse(out)).to.deep.equal({
      retried: [{ resultId: 42, retryResultId: 99 }],
      retriedCount: 1,
    });
  });

  it("retries an upload's failed tests with --upload-id", async () => {
    const calls = stubFetch(() => ({ body: { retriedCount: 3, success: true }, status: 201 }));

    const { exit, out } = await run({ 'upload-id': UPLOAD });

    expect(exit).to.equal(0);
    expect(calls).to.have.length(1);
    expect(calls[0].body).to.deep.equal({ uploadId: UPLOAD });
    expect(out).to.include('Retried 3 failed tests');
    expect(out).to.include(`dcd status --upload-id ${UPLOAD}`);
  });

  it('says so when an upload has nothing to retry, and exits 0', async () => {
    stubFetch(() => ({
      body: { message: 'No failed tests to retry', retriedCount: 0, success: true },
      status: 201,
    }));

    const { exit, out } = await run({ 'upload-id': UPLOAD });

    expect(exit).to.equal(0);
    expect(out).to.include('No failed tests to retry');
  });

  it('retries each device a flow failed on with --flow, one at a time', async () => {
    const results = [
      row(10, 'flows/search.yaml', 'FAILED', { simulator_name: 'pixel' }),
      row(11, 'flows/search.yaml', 'FAILED', { simulator_name: 'iphone' }),
      row(12, 'flows/login.yaml', 'FAILED'),
    ];
    const calls = stubFetch((call) =>
      call.method === 'GET'
        ? { body: { results, status: 'FAILED' }, status: 200 }
        : { body: { id: 100 + (call.body as { resultId: number }).resultId }, status: 201 },
    );

    const { exit, out } = await run({ flow: 'search', json: true, 'upload-id': UPLOAD });

    expect(exit).to.equal(0);
    expect(calls.map((c) => c.method)).to.deep.equal(['GET', 'POST', 'POST']);
    expect(calls[0].url).to.equal(`${API}/results/${UPLOAD}?view=summary`);
    expect(calls.slice(1).map((c) => c.body)).to.deep.equal([{ resultId: 10 }, { resultId: 11 }]);
    expect(JSON.parse(out)).to.deep.equal({
      retried: [
        { name: 'flows/search.yaml', resultId: 10, retryResultId: 110 },
        { name: 'flows/search.yaml', resultId: 11, retryResultId: 111 },
      ],
      retriedCount: 2,
      uploadId: UPLOAD,
    });
  });

  it('stops at the first refused retry and says which went through', async () => {
    const results = [
      row(10, 'flows/search.yaml', 'FAILED', { simulator_name: 'pixel' }),
      row(11, 'flows/search.yaml', 'FAILED', { simulator_name: 'iphone' }),
    ];
    const calls = stubFetch((call) => {
      if (call.method === 'GET') return { body: { results }, status: 200 };
      return (call.body as { resultId: number }).resultId === 10
        ? { body: { id: 110 }, status: 201 }
        : { body: { message: 'Binary upload deleted' }, status: 400 };
    });

    const { exit, out } = await run({ flow: 'search', 'upload-id': UPLOAD });

    expect(exit).to.equal(1);
    expect(calls.filter((c) => c.method === 'POST')).to.have.length(2);
    expect(out).to.include('Binary upload deleted');
    expect(out).to.include('Retried before this failed: 10 → 110');
    expect(out).to.include('Not retried: result 11');
  });

  it("shows the API's reason when it refuses a retry", async () => {
    stubFetch(() => ({ body: { message: 'Binary upload deleted' }, status: 400 }));

    const { exit, out } = await run({ 'result-id': '42' });

    expect(exit).to.equal(1);
    expect(out).to.include('Binary upload deleted');
  });
});
