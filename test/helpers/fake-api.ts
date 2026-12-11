/**
 * A stand-in for the API and its two storage back ends, as a pure function
 * from request to response. `fetch-recorder.ts` puts it in place of `fetch`
 * inside a CLI process, so a whole `dcd cloud` run can be driven without a
 * server or a network.
 *
 * The response shapes are the ones the API gives today. Keep the stand-in
 * dumb: it answers, it does not validate. What the CLI sent is checked by the
 * test, from the record.
 */

/** Nothing listens here. `localhost` is what lets the CLI use plain http. */
export const FAKE_API_URL = 'http://localhost:39281';
export const FAKE_API_KEY = 'test-api-key';
export const FAKE_UPLOAD_ID = '11111111-2222-4333-8444-555555555555';
export const FAKE_BINARY_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
export const FAKE_KEK_VERSION = 9;
/** The version of the hybrid KEK, served only when DCD_TEST_KEK_HYBRID_PUBLIC is set. */
export const FAKE_HYBRID_KEK_VERSION = 10;
export const FAKE_B2_UPLOAD_URL = 'https://b2.invalid/b2api/v2/b2_upload_file/fake-bucket';
/** Any host: the CLI picks its storage host by environment. */
export const TUS_PATH = '/storage/v1/upload/resumable';

const FINAL_PATH = `7/tests/${FAKE_UPLOAD_ID}.zip`;

/** The devices and Maestro versions the stand-in offers. */
export const FAKE_COMPATIBILITY = {
  android: {
    'pixel-7': ['33', '34', '35', '36'],
    'pixel-9': ['35', '36'],
  },
  androidPlay: {
    'pixel-7': ['34'],
    'pixel-9': [],
  },
  ios: {
    'iphone-16': ['18', '26'],
    'iphone-17': ['26'],
  },
  maestro: {
    defaultVersion: '2.2.0',
    latestVersion: '2.10.0',
    supportedVersions: ['2.2.0', '2.6.0', '2.10.0'],
  },
  notices: [],
};

export interface FakeRequest {
  body: Buffer;
  headers: Record<string, string>;
  method: string;
  url: string;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json' },
    status,
  });

const parse = (body: Buffer): Record<string, unknown> =>
  JSON.parse(body.toString('utf8')) as Record<string, unknown>;

/** A JSON-encoded string field of a submit body, decoded. */
const field = <T>(body: Record<string, unknown>, name: string, fallback: T): T =>
  typeof body[name] === 'string' ? (JSON.parse(body[name] as string) as T) : fallback;

/** Bytes received so far per TUS upload, for an upload sent in several requests. */
const tusOffsets = new Map<string, number>();

/** The rows of the e2e run this process submitted, for its results poll. */
let e2eRows: Array<Record<string, unknown>> = [];

/**
 * How the e2e run just submitted ended, for a test that waits for results:
 * DCD_TEST_E2E_STATUSES is a JSON array of statuses in the order of the
 * tests. Without it nothing here answers, as for a Maestro run.
 */
function answerE2eResults(request: FakeRequest, pathname: string): null | Response {
  const statuses = process.env.DCD_TEST_E2E_STATUSES;
  if (!statuses || request.method !== 'GET' || e2eRows.length === 0) return null;
  const base = `/results/${String(e2eRows[0].test_upload_id)}`;
  if (pathname === base) {
    const ended = JSON.parse(statuses) as string[];
    return json({
      results: e2eRows.map((row, index) => ({
        ...row,
        duration_seconds: 12,
        fail_reason:
          ended[index] === 'FAILED' ? 'expected "Welcome" to be visible' : null,
        status: ended[index] ?? 'PASSED',
      })),
      statusCode: 200,
    });
  }

  if (pathname === `${base}/report`) {
    return new Response('<testsuites name="stand-in"/>', {
      headers: { 'content-type': 'application/xml' },
      status: 200,
    });
  }

  return null;
}

function answerApi(request: FakeRequest, pathname: string): null | Response {
  const polled = answerE2eResults(request, pathname);
  if (polled) return polled;

  const route = `${request.method} ${pathname}`;
  switch (route) {
    case 'GET /manifest': {
      // Older than any CLI, so no "update available" notice.
      return json({ version: '0.0.0' });
    }

    case 'GET /results/compatibility/data': {
      // Only a test that sets DCD_TEST_E2E gets an API that runs e2e: the
      // value is the `e2e` block to offer, as JSON.
      const e2e = process.env.DCD_TEST_E2E;
      // Likewise DCD_TEST_NOTICES: the notices this API has, as JSON.
      const notices = process.env.DCD_TEST_NOTICES;
      return json({
        data: {
          ...FAKE_COMPATIBILITY,
          ...(e2e ? { e2e: JSON.parse(e2e) as unknown } : {}),
          ...(notices ? { notices: JSON.parse(notices) as unknown } : {}),
        },
        statusCode: 200,
      });
    }

    case 'POST /uploads/getFlowUploadUrl': {
      return json({
        b2: {
          simple: { authorizationToken: 'fake-b2-token', uploadUrl: FAKE_B2_UPLOAD_URL },
          strategy: 'simple',
        },
        finalPath: FINAL_PATH,
        id: FAKE_UPLOAD_ID,
        path: FINAL_PATH,
        signedUpload: { expiresInSeconds: 7200, path: FINAL_PATH, token: 'fake-upload-token' },
        tempPath: `uploads/${FAKE_UPLOAD_ID}/${FAKE_UPLOAD_ID}.zip`,
      });
    }

    case 'POST /uploads/estimateMatrix': {
      const body = parse(request.body);
      const cells = field<Array<Record<string, unknown>>>(body, 'deviceMatrix', []);
      const flows = field<string[]>(body, 'testFileNames', []);
      return json({
        cellCount: cells.length * flows.length,
        columns: cells.map((cell) => ({
          cost: 0,
          deviceName: String(cell.androidDevice ?? cell.iOSDevice ?? ''),
          flowCount: flows.length,
          googlePlay: Boolean(cell.googlePlay),
          osVersion: String(cell.androidApiLevel ?? cell.iOSVersion ?? ''),
        })),
        excludedFlows: [],
        totalCost: 0,
      });
    }

    case 'POST /uploads/submitFlowTest': {
      const body = parse(request.body);
      const names = [
        ...field<string[]>(body, 'sequentialFlows', []),
        ...field<string[]>(body, 'testFileNames', []),
      ];
      return json(
        {
          message: 'Test scheduled successfully.',
          results: names.map((name, index) => ({
            id: 1000 + index,
            status: 'PENDING',
            test_file_name: name,
            test_upload_id: body.id,
          })),
        },
        201,
      );
    }

    case 'POST /uploads/submitE2eTest': {
      const body = parse(request.body);
      const tests =
        (body.e2e as { tests?: Array<{ file: string; titlePath: string[] }> } | undefined)
          ?.tests ?? [];
      e2eRows = tests.map((test, index) => ({
        id: 2000 + index,
        status: 'PENDING',
        test_file_name: [test.file, ...test.titlePath].join(' › '),
        test_upload_id: body.id,
      }));
      return json(
        { message: 'Test scheduled successfully.', results: e2eRows },
        201,
      );
    }

    default: {
      return null;
    }
  }
}

function answerTus(request: FakeRequest, url: URL): null | Response {
  const received = request.body.length;
  if (request.method === 'POST') {
    const location = `${url.origin}${url.pathname}/fake-tus-upload`;
    tusOffsets.set(location, received);
    return new Response(null, {
      headers: {
        Location: location,
        'Tus-Resumable': '1.0.0',
        'Upload-Offset': String(received),
      },
      status: 201,
    });
  }

  if (request.method === 'PATCH') {
    const location = `${url.origin}${url.pathname}`;
    const offset = (tusOffsets.get(location) ?? 0) + received;
    tusOffsets.set(location, offset);
    return new Response(null, {
      headers: { 'Tus-Resumable': '1.0.0', 'Upload-Offset': String(offset) },
      status: 204,
    });
  }

  return null;
}

/** The stand-in's answer, or null for a request it does not know. */
export function respond(request: FakeRequest): null | Response {
  const url = new URL(request.url);
  // On any host: the CLI reads the KEK from the API it was pointed at, and
  // the storage key from the API of the environment it uploads to.
  if (request.method === 'GET' && url.pathname === '/cli-config') {
    return json({
      binary_kek_public_key: {
        key: process.env.DCD_TEST_KEK_PUBLIC,
        version: FAKE_KEK_VERSION,
      },
      // A hybrid key beside it, as an API that has one publishes it.
      ...(process.env.DCD_TEST_KEK_HYBRID_PUBLIC
        ? {
            binary_kek_public_keys: [
              {
                alg: 'x25519-mlkem768',
                key: process.env.DCD_TEST_KEK_HYBRID_PUBLIC,
                version: FAKE_HYBRID_KEK_VERSION,
              },
            ],
          }
        : {}),
      supabase_publishable_key: 'sb_publishable_test',
    });
  }

  if (url.origin === FAKE_API_URL) return answerApi(request, url.pathname);
  if (request.url === FAKE_B2_UPLOAD_URL && request.method === 'POST') return json({});
  if (url.pathname.startsWith(TUS_PATH)) return answerTus(request, url);
  return null;
}
