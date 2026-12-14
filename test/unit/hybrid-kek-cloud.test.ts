import { expect } from 'chai';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import {
  rawHybridKek,
  rawX25519,
  refDecryptContainer,
  refUnwrapDekV2,
} from '../helpers/envelope-reference.js';
import {
  FAKE_API_KEY,
  FAKE_API_URL,
  FAKE_B2_UPLOAD_URL,
  FAKE_BINARY_ID,
  FAKE_HYBRID_KEK_VERSION,
} from '../helpers/fake-api.js';
import type { RecordedRequest } from '../helpers/record-network.js';

/**
 * `dcd cloud` against an API that publishes a hybrid ML-KEM-768 + X25519 KEK
 * in `binary_kek_public_keys`, beside the X25519 `binary_kek_public_key` that
 * older CLIs read. Run from the real entry point with the network replaced by
 * the recording stand-in: the flow zip and the env map must both go out under
 * the `v: 2` x25519-mlkem768 wrap, which the hybrid KEK's private halves open.
 */

const execFileAsync = promisify(execFile);
const REPO = path.resolve('.');
const FIXTURES = path.join(REPO, 'test/fixtures/maestro-payload');

type Envelope = { alg?: string; ciphertext?: string; kek: number; v: number; wrapped_key: string };

describe('dcd cloud with a hybrid KEK', () => {
  const x25519 = rawX25519();
  const hybrid = rawHybridKek();
  let workDir: string;

  before(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcd-hybrid-kek-'));
  });

  after(() => {
    fs.rmSync(workDir, { force: true, recursive: true });
  });

  it('wraps the flow zip and the env map with the hybrid key', async () => {
    const recordFile = path.join(workDir, 'requests.jsonl');
    fs.writeFileSync(recordFile, '');
    await execFileAsync(
      process.execPath,
      [
        '--import',
        'tsx/esm',
        '--import',
        pathToFileURL(path.join(REPO, 'test/helpers/record-network.ts')).href,
        path.join(REPO, 'src/index.ts'),
        'cloud',
        '--api-url',
        FAKE_API_URL,
        '--app-binary-id',
        FAKE_BINARY_ID,
        '--async',
        '--flows',
        'plain',
        '--env',
        'USERNAME=alice',
      ],
      {
        cwd: FIXTURES,
        env: {
          DCD_API_URL: FAKE_API_URL,
          DCD_CONFIG_DIR: workDir,
          DCD_MANIFEST_URL: `${FAKE_API_URL}/manifest`,
          DCD_TELEMETRY_DISABLED: '1',
          DCD_TEST_KEK_HYBRID_PUBLIC: hybrid.pubRaw.toString('base64'),
          DCD_TEST_KEK_PUBLIC: x25519.pubRaw.toString('base64'),
          DCD_TEST_RECORD_FILE: recordFile,
          DEVICE_CLOUD_API_KEY: FAKE_API_KEY,
          HOME: workDir,
          NO_COLOR: '1',
          PATH: process.env.PATH ?? '',
          TMPDIR: workDir,
        },
      },
    ).catch((error: { stdout?: string } & Error) => {
      throw new Error(`dcd cloud failed: ${error.message}\n${error.stdout ?? ''}`);
    });

    const recorded = fs
      .readFileSync(recordFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as RecordedRequest);
    const posted = (test: (url: URL) => boolean) =>
      recorded.filter((request) => request.method === 'POST' && test(new URL(request.url)));
    const uploads = posted((url) => url.href === FAKE_B2_UPLOAD_URL);
    const submits = posted(
      (url) => url.origin === FAKE_API_URL && url.pathname === '/uploads/submitFlowTest',
    );
    expect(uploads, 'one Backblaze upload').to.have.length(1);
    expect(submits, 'one submission').to.have.length(1);

    const body = JSON.parse(Buffer.from(submits[0].body, 'base64').toString('utf8')) as {
      enc: string;
      env: string;
    };

    const flowEnc = JSON.parse(body.enc) as Envelope;
    expect(flowEnc).to.include({ alg: 'x25519-mlkem768', kek: FAKE_HYBRID_KEK_VERSION, v: 2 });
    const zip = refDecryptContainer(
      Buffer.from(uploads[0].body, 'base64'),
      refUnwrapDekV2(flowEnc.wrapped_key, hybrid),
    );
    expect(zip.subarray(0, 2).toString('ascii'), 'a zip').to.equal('PK');

    const envEnc = (JSON.parse(body.env) as { enc: Envelope }).enc;
    expect(envEnc).to.include({ alg: 'x25519-mlkem768', kek: FAKE_HYBRID_KEK_VERSION, v: 2 });
    const env = refDecryptContainer(
      Buffer.from(envEnc.ciphertext!, 'base64'),
      refUnwrapDekV2(envEnc.wrapped_key, hybrid),
    );
    expect(JSON.parse(env.toString('utf8'))).to.deep.equal({ USERNAME: 'alice' });
  });
});
