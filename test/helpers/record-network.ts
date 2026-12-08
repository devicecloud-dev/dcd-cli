/**
 * Loaded into a CLI process with `--import`, ahead of the CLI: puts the
 * stand-in API (`fake-api.ts`) in place of the network and appends every
 * request to `DCD_TEST_RECORD_FILE`, one JSON object per line, in the order
 * the CLI made them.
 *
 * Two ways out of the process are covered, because the CLI uses both: `fetch`
 * (the API, the Backblaze upload) and `node:http` / `node:https` (the storage
 * upload, which tus sends on Node's own stack and to a host the CLI picks by
 * environment). Neither opens a socket.
 *
 * A request the stand-in does not know is recorded with `answered: false`
 * and fails like a refused connection, which the test then reports.
 */
import { appendFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { Readable, Writable } from 'node:stream';

import { type FakeRequest, respond } from './fake-api.js';

export interface RecordedRequest {
  answered: boolean;
  /** base64 */
  body: string;
  headers: Record<string, string>;
  method: string;
  url: string;
  via: 'fetch' | 'http';
}

const recordFile = process.env.DCD_TEST_RECORD_FILE;
if (!recordFile) {
  throw new Error('record-network: DCD_TEST_RECORD_FILE is not set');
}

function answer(request: FakeRequest, via: RecordedRequest['via']): null | Response {
  const response = respond(request);
  const line: RecordedRequest = {
    answered: response !== null,
    body: request.body.toString('base64'),
    headers: request.headers,
    method: request.method,
    url: request.url,
    via,
  };
  // Sync: the CLI may exit before an async write lands.
  appendFileSync(recordFile as string, `${JSON.stringify(line)}\n`);
  return response;
}

globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
  // Through Request, so the method, the headers and the body are read the
  // way fetch itself would read them.
  const request = new Request(input, init);
  const response = answer(
    {
      body: Buffer.from(await request.arrayBuffer()),
      headers: Object.fromEntries(request.headers.entries()),
      method: request.method,
      url: request.url,
    },
    'fetch',
  );
  if (!response) throw new TypeError('fetch failed');
  return response;
}) as typeof fetch;

type RequestArgs = Parameters<typeof http.request>;

/** The URL, method and headers of a `request(options)` or `request(url, options)` call. */
function describe(defaultProtocol: string, args: unknown[]): Omit<FakeRequest, 'body'> {
  const [first, second] = args;
  const options = (typeof first === 'string' || first instanceof URL ? second : first) as
    | http.RequestOptions
    | undefined;
  const base =
    typeof first === 'string' || first instanceof URL
      ? new URL(first)
      : new URL(
          `${options?.protocol ?? defaultProtocol}//${options?.hostname ?? options?.host ?? 'localhost'}` +
            `${options?.port ? `:${options.port}` : ''}${options?.path ?? '/'}`,
        );
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(options?.headers ?? {})) {
    if (value !== undefined) headers[name.toLowerCase()] = String(value);
  }

  return { headers, method: (options?.method ?? 'GET').toUpperCase(), url: base.href };
}

/**
 * What `http.request` hands back, without the socket: the body written to it
 * is collected, and ending it emits `response` with the stand-in's answer.
 */
function requestOffline(defaultProtocol: string, args: unknown[]): http.ClientRequest {
  const described = describe(defaultProtocol, args);
  const chunks: Buffer[] = [];
  const request = new Writable({
    final(done) {
      done();
      void (async () => {
        const response = answer({ ...described, body: Buffer.concat(chunks) }, 'http');
        if (!response) {
          request.emit(
            'error',
            Object.assign(new Error(`connect ECONNREFUSED ${described.url}`), { code: 'ECONNREFUSED' }),
          );
          return;
        }

        const incoming = Object.assign(Readable.from([Buffer.from(await response.arrayBuffer())]), {
          headers: Object.fromEntries(response.headers.entries()),
          statusCode: response.status,
        });
        request.emit('response', incoming);
      })();
    },
    write(chunk: Buffer | string, _encoding, done) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      done();
    },
  });
  const callback = args.find((arg) => typeof arg === 'function') as
    | ((response: unknown) => void)
    | undefined;
  if (callback) request.once('response', callback);
  return Object.assign(request, { abort() {}, setTimeout: () => request }) as unknown as http.ClientRequest;
}

for (const [module, protocol] of [
  [http, 'http:'],
  [https, 'https:'],
] as const) {
  module.request = ((...args: RequestArgs) => requestOffline(protocol, args)) as typeof http.request;
  module.get = ((...args: RequestArgs) => {
    const request = requestOffline(protocol, args);
    request.end();
    return request;
  }) as typeof http.get;
}

// `import * as https from 'https'` reads its own copy of the exports.
syncBuiltinESMExports();
