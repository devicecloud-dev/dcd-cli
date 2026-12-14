import { expect } from 'chai';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { retryCommand } from '../../src/commands/retry.js';
import {
  failedAttemptsOfFlow,
  failedTestsLeft,
  latestAttempts,
  notRetriedCountFrom,
  notRetriedFromResponse,
} from '../../src/services/retry.service.js';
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

/** A summary row's config naming the device it ran on. */
const onDevice = (deviceName: string, osVersion: string): Partial<ResultRow> => ({
  config: { deviceName, osVersion } as unknown as ResultRow['config'],
});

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
        { device: 'pixel', name: 'flows/search.yaml', resultId: 10, retryResultId: 110 },
        { device: 'iphone', name: 'flows/search.yaml', resultId: 11, retryResultId: 111 },
      ],
      retriedCount: 2,
      uploadId: UPLOAD,
    });
  });

  it('names the device of each row it retried with --flow as dcd status does, in one branch', async () => {
    const results = [
      row(10, 'flows/search.yaml', 'FAILED', { ...onDevice('pixel-8', '34'), simulator_name: 'pixel-8-api-34' }),
      row(11, 'flows/search.yaml', 'FAILED', { ...onDevice('iPhone 16', '18'), simulator_name: 'iPhone 16 - 18' }),
      row(12, 'flows/search.yaml', 'FAILED', onDevice('iPhone 16', '26')),
    ];
    stubFetch((call) =>
      call.method === 'GET'
        ? { body: { results }, status: 200 }
        : { body: { id: 100 + (call.body as { resultId: number }).resultId }, status: 201 },
    );

    const { exit, out } = await run({ flow: 'search', 'upload-id': UPLOAD });

    expect(exit).to.equal(0);
    expect(out).to.include('Retried 3 tests');
    // simulator_name, the device GET /uploads/status gives the same test.
    expect(out).to.match(/flows\/search\.yaml · pixel-8-api-34\s+new result 110/);
    expect(out).to.match(/flows\/search\.yaml · iPhone 16 - 18\s+new result 111/);
    // A row without one falls back to the device name and OS version.
    expect(out).to.match(/flows\/search\.yaml · iPhone 16 26\s+new result 112/);
    expect(out.match(/⎿/g)).to.have.length(1);
  });

  describe('when the API skips some of an upload\'s failed tests and gives only a count', () => {
    const skipped = 'Retried 2 failed test(s); 1 could not be retried';
    // After the retry: 10 and 11 have new pending attempts, 12 is still failed.
    const after = [
      row(10, 'flows/a.yaml', 'FAILED'),
      row(11, 'flows/b.yaml', 'FAILED'),
      row(12, 'flows/c.yaml', 'FAILED', onDevice('Pixel 8', '34')),
      row(13, 'flows/a.yaml', 'PENDING', { retry_of: 10 }),
      row(14, 'flows/b.yaml', 'PENDING', { retry_of: 11 }),
      row(15, 'flows/d.yaml', 'PASSED'),
    ];

    it('reads the count from the API message', () => {
      expect(notRetriedCountFrom(skipped)).to.equal(1);
      expect(notRetriedCountFrom('Retried 3 failed test(s)')).to.equal(0);
      expect(notRetriedCountFrom('No failed tests to retry')).to.equal(0);
      expect(notRetriedCountFrom(undefined)).to.equal(0);
    });

    it('takes the tests whose newest attempt is still failed as the skipped ones', () => {
      expect(failedTestsLeft(after)).to.deep.equal([
        { device: 'Pixel 8 34', name: 'flows/c.yaml', resultId: 12 },
      ]);
    });

    it('lists them by result id and still exits 0', async () => {
      const calls = stubFetch((call) =>
        call.method === 'GET'
          ? { body: { results: after }, status: 200 }
          : { body: { message: skipped, retriedCount: 2, success: true }, status: 201 },
      );

      const { exit, out } = await run({ 'upload-id': UPLOAD });

      expect(exit).to.equal(0);
      expect(calls.map((c) => c.method)).to.deep.equal(['POST', 'GET']);
      expect(out).to.include('Retried 2 failed tests');
      expect(out).to.include('1 failed test could not be retried. Retry it with --result-id to see why:');
      expect(out).to.match(/flows\/c\.yaml · Pixel 8 34\s+result 12/);
      expect(out).not.to.include('flows/a.yaml');
    });

    it('adds them to --json', async () => {
      stubFetch((call) =>
        call.method === 'GET'
          ? { body: { results: after }, status: 200 }
          : { body: { message: skipped, retriedCount: 2, success: true }, status: 201 },
      );

      const { exit, out } = await run({ json: true, 'upload-id': UPLOAD });

      expect(exit).to.equal(0);
      expect(JSON.parse(out)).to.deep.equal({
        notRetried: [{ device: 'Pixel 8 34', name: 'flows/c.yaml', resultId: 12 }],
        notRetriedCount: 1,
        retried: [],
        retriedCount: 2,
        uploadId: UPLOAD,
      });
    });

    it('still gives the count when the results cannot be read', async () => {
      stubFetch((call) =>
        call.method === 'GET'
          ? { body: { message: 'boom' }, status: 500 }
          : { body: { message: skipped, retriedCount: 2, success: true }, status: 201 },
      );

      const { exit, out } = await run({ 'upload-id': UPLOAD });

      expect(exit).to.equal(0);
      expect(out).to.include('Retried 2 failed tests');
      expect(out).to.include('1 failed test could not be retried. Retry it with --result-id to see why.');
    });

    it('fails when none could be retried, and lists them', async () => {
      const allFailed = [
        row(10, 'flows/a.yaml', 'FAILED'),
        row(11, 'flows/b.yaml', 'FAILED'),
        row(12, 'flows/c.yaml', 'PASSED'),
      ];
      stubFetch((call) =>
        call.method === 'GET'
          ? { body: { results: allFailed }, status: 200 }
          : {
              body: { message: 'Retried 0 failed test(s); 2 could not be retried', retriedCount: 0, success: true },
              status: 201,
            },
      );

      const { exit, out } = await run({ json: true, 'upload-id': UPLOAD });

      expect(exit).to.equal(1);
      const body = JSON.parse(out);
      expect(body.status).to.equal('FAILED');
      expect(body.error).to.include(`None of the 2 failed tests in upload ${UPLOAD} could be retried`);
      expect(body.error).to.include('result 10  flows/a.yaml');
      expect(body.error).to.include('result 11  flows/b.yaml');
    });
  });

  describe('when the API names the tests it skipped, with reasons', () => {
    const notRetried = [
      {
        device: 'iPhone 16 - 18',
        reason: 'Binary upload deleted',
        resultId: 12,
        testFileName: 'flows/c.yaml',
      },
    ];

    it('reads the list from the response', () => {
      expect(notRetriedFromResponse({ notRetried })).to.deep.equal([
        { device: 'iPhone 16 - 18', name: 'flows/c.yaml', reason: 'Binary upload deleted', resultId: 12 },
      ]);
      expect(notRetriedFromResponse({ notRetried: [] })).to.deep.equal([]);
      expect(notRetriedFromResponse({ message: 'Retried 1 failed test(s)' })).to.equal(undefined);
      expect(notRetriedFromResponse({ notRetried: [{ reason: 'x' }, null] })).to.deep.equal([]);
    });

    it('shows each reason without reading the results again', async () => {
      const calls = stubFetch(() => ({
        body: {
          message: 'Retried 2 failed test(s); 1 could not be retried',
          notRetried,
          retriedCount: 2,
          success: true,
        },
        status: 201,
      }));

      const { exit, out } = await run({ 'upload-id': UPLOAD });

      expect(exit).to.equal(0);
      expect(calls.map((c) => c.method)).to.deep.equal(['POST']);
      expect(out).to.include('Retried 2 failed tests');
      expect(out).to.include('1 failed test could not be retried:');
      expect(out).not.to.include('--result-id to see why');
      expect(out).to.match(/flows\/c\.yaml · iPhone 16 - 18\s+result 12: Binary upload deleted/);
    });

    it('trusts the list over the message, and prints nothing extra when it is empty', async () => {
      const calls = stubFetch(() => ({
        body: { message: 'Retried 3 failed test(s)', notRetried: [], retriedCount: 3, success: true },
        status: 201,
      }));

      const { exit, out } = await run({ json: true, 'upload-id': UPLOAD });

      expect(exit).to.equal(0);
      expect(calls).to.have.length(1);
      expect(JSON.parse(out)).to.deep.equal({ retried: [], retriedCount: 3, notRetried: [], uploadId: UPLOAD });
    });

    it('adds the reasons to --json', async () => {
      stubFetch(() => ({
        body: { notRetried, retriedCount: 2, success: true },
        status: 201,
      }));

      const { exit, out } = await run({ json: true, 'upload-id': UPLOAD });

      expect(exit).to.equal(0);
      expect(JSON.parse(out)).to.deep.equal({
        notRetried: [
          { device: 'iPhone 16 - 18', name: 'flows/c.yaml', reason: 'Binary upload deleted', resultId: 12 },
        ],
        notRetriedCount: 1,
        retried: [],
        retriedCount: 2,
        uploadId: UPLOAD,
      });
    });

    it('fails with the reasons when none could be retried', async () => {
      stubFetch(() => ({
        body: {
          message: 'Retried 0 failed test(s); 1 could not be retried',
          notRetried,
          retriedCount: 0,
          success: true,
        },
        status: 201,
      }));

      const { exit, out } = await run({ 'upload-id': UPLOAD });

      expect(exit).to.equal(1);
      expect(out).to.include(`The failed test in upload ${UPLOAD} could not be retried:`);
      expect(out).to.include('result 12  flows/c.yaml · iPhone 16 - 18: Binary upload deleted');
      expect(out).not.to.include('--result-id to see why');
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
