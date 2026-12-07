import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect } from 'chai';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { clearContextCache } from '../../src/mcp/context.js';
import { createServer } from '../../src/mcp/server.js';
import type { components } from '../../src/types/generated/schema.types.js';

type ResultRow = components['schemas']['TResultResponse'];

const API = 'https://api.example.test';
const UPLOAD = '3f2b8c1e-5d4a-4c6b-9e7f-0a1b2c3d4e5f';

const row = (id: number, name: string, status: string, extra: Partial<ResultRow> = {}): ResultRow => ({
  id,
  status,
  test_file_name: name,
  ...extra,
});

interface Call {
  body?: unknown;
  headers: Record<string, string>;
  method: string;
  url: string;
}

type Route = (call: Call) => { body: unknown; status: number };

describe('dcd_retry_test', () => {
  const realFetch = globalThis.fetch;
  const ORIGINAL_ENV = { ...process.env };
  let tempDir: string;
  let client: Client;
  let calls: Call[];

  /** Answer the API's requests with `route`, recording what was sent. */
  const stubFetch = (route: Route) => {
    const apiOrigin = new URL(API).origin;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const call: Call = {
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
        headers: (init?.headers ?? {}) as Record<string, string>,
        method: init?.method ?? 'GET',
        url: String(input),
      };
      // runTool also flushes telemetry through fetch; only API calls count.
      let isApiCall = false;
      try {
        isApiCall = new URL(call.url).origin === apiOrigin;
      } catch {
        isApiCall = false;
      }
      if (!isApiCall) return new Response('{}', { status: 200 });
      calls.push(call);
      const { body, status } = route(call);
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
  };

  const connect = async () => {
    const server = createServer();
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    client = new Client({ name: 'agent', version: '1' });
    await client.connect(a);
  };

  const retry = async (args: Record<string, unknown>) => {
    await connect();
    const result = await client.callTool({ name: 'dcd_retry_test', arguments: args });
    const text = (result.content as { text: string }[])[0].text;
    return { isError: result.isError === true, text };
  };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcd-retry-tool-'));
    process.env.DCD_CONFIG_DIR = tempDir;
    process.env.DCD_TELEMETRY_DISABLED = '1';
    process.env.DEVICE_CLOUD_API_KEY = 'k';
    process.env.DCD_API_URL = API;
    delete process.env.DCD_MCP_READONLY;
    clearContextCache();
    calls = [];
  });

  afterEach(async () => {
    await client?.close();
    globalThis.fetch = realFetch;
    process.env = { ...ORIGINAL_ENV };
    clearContextCache();
    fs.rmSync(tempDir, { force: true, recursive: true });
  });

  it('starts tests, so it is not read-only, but it destroys nothing', async () => {
    await connect();

    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === 'dcd_retry_test');

    expect(tool, 'dcd_retry_test is registered').to.exist;
    expect(tool!.annotations?.readOnlyHint).to.equal(false);
    expect(tool!.annotations?.destructiveHint).to.equal(false);
    expect(Object.keys(tool!.inputSchema.properties ?? {}).sort()).to.deep.equal(['flow', 'resultId', 'uploadId']);
  });

  it('is hidden in read-only mode', async () => {
    process.env.DCD_MCP_READONLY = '1';
    await connect();

    const names = (await client.listTools()).tools.map((t) => t.name);

    expect(names).to.not.include('dcd_retry_test');
    expect(names).to.include('dcd_get_status');
  });

  describe('refuses bad input without calling the API', () => {
    for (const [label, args, message] of [
      ['both ids', { resultId: 1, uploadId: UPLOAD }, 'Provide only one of uploadId or resultId'],
      ['neither id', {}, 'Provide uploadId (its failed tests)'],
      ['a flow without an upload', { flow: 'login', resultId: 1 }, 'flow needs uploadId'],
      ['a blank flow', { flow: '  ', uploadId: UPLOAD }, 'flow needs a flow name or path'],
      ['an upload id that is not a UUID', { uploadId: 'nightly' }, `uploadId must be an upload's UUID, not "nightly"`],
    ] as const) {
      it(label, async () => {
        stubFetch(() => ({ body: {}, status: 500 }));

        const { isError, text } = await retry(args);

        expect(isError).to.equal(true);
        expect(text).to.include(message);
        expect(calls).to.have.length(0);
      });
    }
  });

  it("retries an upload's failed tests and names the ones the API skipped", async () => {
    stubFetch(() => ({
      body: {
        message: 'Retried 2 failed test(s); 1 could not be retried',
        notRetried: [{ device: 'iPhone 16 - 18', reason: 'Binary upload deleted', resultId: 12, testFileName: 'flows/c.yaml' }],
        retriedCount: 2,
        success: true,
      },
      status: 201,
    }));

    const { isError, text } = await retry({ uploadId: UPLOAD });

    expect(isError).to.equal(false);
    expect(calls).to.have.length(1);
    expect(calls[0]).to.include({ method: 'POST', url: `${API}/uploads/retryTest` });
    expect(calls[0].body).to.deep.equal({ uploadId: UPLOAD });
    expect(calls[0].headers['x-app-api-key']).to.equal('k');
    expect(JSON.parse(text)).to.deep.equal({
      notRetried: [{ device: 'iPhone 16 - 18', name: 'flows/c.yaml', reason: 'Binary upload deleted', resultId: 12 }],
      notRetriedCount: 1,
      retried: [],
      retriedCount: 2,
      uploadId: UPLOAD,
    });
  });

  it('says so when the upload has no failed tests', async () => {
    stubFetch(() => ({
      body: { message: 'No failed tests to retry', notRetried: [], retriedCount: 0, success: true },
      status: 201,
    }));

    const { isError, text } = await retry({ uploadId: UPLOAD });

    expect(isError).to.equal(false);
    expect(JSON.parse(text)).to.deep.equal({
      message: 'No failed tests to retry',
      notRetried: [],
      retried: [],
      retriedCount: 0,
      uploadId: UPLOAD,
    });
  });

  it('is an error listing each test and reason when the API refused every one', async () => {
    stubFetch(() => ({
      body: {
        message: 'Retried 0 failed test(s); 2 could not be retried',
        notRetried: [
          { reason: 'Binary upload deleted', resultId: 12, testFileName: 'flows/a.yaml' },
          { device: 'Pixel 8 - 34', reason: 'Result is past the retry window', resultId: 13, testFileName: 'flows/b.yaml' },
        ],
        retriedCount: 0,
        success: true,
      },
      status: 201,
    }));

    const { isError, text } = await retry({ uploadId: UPLOAD });

    expect(isError).to.equal(true);
    expect(text).to.include(`None of the 2 failed tests in upload ${UPLOAD} could be retried:`);
    expect(text).to.include('result 12  flows/a.yaml: Binary upload deleted');
    expect(text).to.include('result 13  flows/b.yaml · Pixel 8 - 34: Result is past the retry window');
  });

  it('points at resultId, not the CLI flag, when an older API gives no reasons', async () => {
    const results = [row(12, 'flows/a.yaml', 'FAILED')];
    stubFetch((call) =>
      call.method === 'GET'
        ? { body: { results }, status: 200 }
        : { body: { message: 'Retried 0 failed test(s); 1 could not be retried', retriedCount: 0 }, status: 201 },
    );

    const { isError, text } = await retry({ uploadId: UPLOAD });

    expect(isError).to.equal(true);
    expect(text).to.include('Retry it with resultId to see why:');
    expect(text).to.not.include('--result-id');
  });

  describe('with a flow', () => {
    it('retries the one flow that matches, on each device it failed on', async () => {
      const results = [
        row(10, 'flows/search.yaml', 'FAILED', { simulator_name: 'pixel' }),
        row(11, 'flows/search.yaml', 'FAILED', { simulator_name: 'iphone' }),
        row(12, 'flows/login.yaml', 'FAILED'),
      ];
      stubFetch((call) =>
        call.method === 'GET'
          ? { body: { results }, status: 200 }
          : { body: { id: 100 + (call.body as { resultId: number }).resultId }, status: 201 },
      );

      const { isError, text } = await retry({ flow: 'search', uploadId: UPLOAD });

      expect(isError).to.equal(false);
      expect(calls.map((c) => c.method)).to.deep.equal(['GET', 'POST', 'POST']);
      expect(calls[0].url).to.equal(`${API}/results/${UPLOAD}?view=summary`);
      expect(calls.slice(1).map((c) => c.body)).to.deep.equal([{ resultId: 10 }, { resultId: 11 }]);
      expect(JSON.parse(text)).to.deep.equal({
        retried: [
          { device: 'pixel', name: 'flows/search.yaml', resultId: 10, retryResultId: 110 },
          { device: 'iphone', name: 'flows/search.yaml', resultId: 11, retryResultId: 111 },
        ],
        retriedCount: 2,
        uploadId: UPLOAD,
      });
    });

    it('lists the upload\'s flows when none matches', async () => {
      const results = [row(10, 'flows/search.yaml', 'FAILED'), row(11, 'flows/login.yaml', 'PASSED')];
      stubFetch(() => ({ body: { results }, status: 200 }));

      const { isError, text } = await retry({ flow: 'checkout', uploadId: UPLOAD });

      expect(isError).to.equal(true);
      expect(text).to.include(`No flow called "checkout" in upload ${UPLOAD}. Its flows are:`);
      expect(text).to.include('flows/login.yaml');
      expect(text).to.include('flows/search.yaml');
      expect(calls.filter((c) => c.method === 'POST')).to.have.length(0);
    });

    it('lists the files when a name matches more than one', async () => {
      const results = [row(10, 'android/login.yaml', 'FAILED'), row(11, 'ios/login.yaml', 'FAILED')];
      stubFetch(() => ({ body: { results }, status: 200 }));

      const { isError, text } = await retry({ flow: 'login', uploadId: UPLOAD });

      expect(isError).to.equal(true);
      expect(text).to.include('"login" matches more than one flow');
      expect(text).to.include('android/login.yaml');
      expect(text).to.include('ios/login.yaml');
      expect(calls.filter((c) => c.method === 'POST')).to.have.length(0);
    });

    it('refuses a flow whose latest attempt did not fail', async () => {
      const results = [row(10, 'flows/login.yaml', 'FAILED'), row(11, 'flows/login.yaml', 'PASSED', { retry_of: 10 })];
      stubFetch(() => ({ body: { results }, status: 200 }));

      const { isError, text } = await retry({ flow: 'login', uploadId: UPLOAD });

      expect(isError).to.equal(true);
      expect(text).to.include('flows/login.yaml has no failed attempt to retry. Its latest attempt is passed.');
      expect(calls.filter((c) => c.method === 'POST')).to.have.length(0);
    });
  });

  it('retries one result by id and returns the new result', async () => {
    stubFetch(() => ({ body: { id: 43, message: 'Retry started', success: true }, status: 201 }));

    const { isError, text } = await retry({ resultId: 42 });

    expect(isError).to.equal(false);
    expect(calls[0].body).to.deep.equal({ resultId: 42 });
    expect(JSON.parse(text)).to.deep.equal({ retried: [{ resultId: 42, retryResultId: 43 }], retriedCount: 1 });
  });

  it("returns the API's reason when it refuses a retry", async () => {
    stubFetch(() => ({ body: { message: "Result 42 wasn't found in this team." }, status: 400 }));

    const { isError, text } = await retry({ resultId: 42 });

    expect(isError).to.equal(true);
    expect(text).to.include("Result 42 wasn't found in this team.");
  });
});
