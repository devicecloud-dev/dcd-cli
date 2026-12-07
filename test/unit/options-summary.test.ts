import { expect } from 'chai';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { IExecutionPlan } from '../../src/services/execution-plan.service.js';
import { TestSubmissionService } from '../../src/services/test-submission.service.js';
import {
  maskEnvValues,
  optionsSummaryFields,
} from '../../src/utils/options-summary.js';

/**
 * `dcd cloud` prints its options before it submits a run, and that output
 * reaches CI logs and agent transcripts. `-e` is how secrets reach flows, so
 * no `-e` value may appear in it, at any log level.
 */
describe('options summary', () => {
  const SECRET = 'abc123';

  describe('maskEnvValues', () => {
    it('keeps each name and masks its value', () => {
      expect(maskEnvValues([`SECRET=${SECRET}`, 'USER=me'])).to.deep.equal([
        'SECRET=***',
        'USER=***',
      ]);
    });

    it('splits on the first = only, as the submission does', () => {
      expect(maskEnvValues(['TOKEN=a=b=c'])).to.deep.equal(['TOKEN=***']);
    });

    it('masks an empty value too', () => {
      expect(maskEnvValues(['EMPTY='])).to.deep.equal(['EMPTY=***']);
    });

    it('shows an entry without = as its name', () => {
      expect(maskEnvValues(['FLAG'])).to.deep.equal(['FLAG']);
    });
  });

  describe('optionsSummaryFields', () => {
    const summarize = (
      args: Record<string, unknown>,
      repeatable: Record<string, string[]> = {},
    ) =>
      optionsSummaryFields({
        args,
        canonicalKeys: new Set([
          'android-device',
          'api-key',
          'app-url',
          'async',
          'env',
          'json',
          'metadata',
          'moropo-v1-api-key',
          'name',
        ]),
        repeatable,
      });

    it('masks every --env value and keeps the names', () => {
      const rows = summarize(
        { env: 'B=x=y' },
        { env: [`SECRET=${SECRET}`, 'B=x=y'] },
      );
      expect(rows).to.deep.equal([['env', 'SECRET=***, B=***']]);
      expect(JSON.stringify(rows)).not.to.include(SECRET);
      expect(JSON.stringify(rows)).not.to.include('x=y');
    });

    it('leaves out flags whose value is a credential', () => {
      const rows = summarize({
        'api-key': 'key-value',
        'app-url': 'https://example.com/app.apk?X-Amz-Signature=sig',
        'moropo-v1-api-key': 'moropo-key',
        name: 'nightly',
      });
      expect(rows).to.deep.equal([['name', 'nightly']]);
    });

    it('shows other repeatable flags as given', () => {
      expect(
        summarize({}, { metadata: ['team=mobile', 'build=42'] }),
      ).to.deep.equal([['metadata', 'team=mobile, build=42']]);
    });

    it('passes ordinary flags through and skips unset ones', () => {
      expect(
        summarize({
          'android-device': 'pixel-7',
          async: true,
          json: false,
          name: '',
        }),
      ).to.deep.equal([
        ['android-device', 'pixel-7'],
        ['async', 'true'],
      ]);
    });

    it("skips citty's alias duplicates", () => {
      expect(
        summarize({ androidDevice: 'pixel-7', 'android-device': 'pixel-7' }),
      ).to.deep.equal([['android-device', 'pixel-7']]);
    });

    it('leaves out an empty repeatable flag', () => {
      expect(summarize({}, { env: [] })).to.deep.equal([]);
    });
  });

  describe('--debug submission log', () => {
    let workspace: string;
    let flowFile: string;

    before(() => {
      workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dcd-env-mask-'));
      flowFile = path.join(workspace, 'flow.yaml');
      fs.writeFileSync(flowFile, 'appId: com.example\n---\n- launchApp\n');
    });

    after(() => {
      fs.rmSync(workspace, { force: true, recursive: true });
    });

    it('masks env values in the log but sends them unchanged', async () => {
      const executionPlan: IExecutionPlan = {
        flowMetadata: {},
        flowOverrides: {},
        flowsToRun: [flowFile],
        includedFiles: [],
        referencedFiles: [],
        totalFlowFiles: 1,
      };
      const lines: string[] = [];
      const { fields } = await new TestSubmissionService().buildTestPayload({
        appBinaryId: 'binary-1',
        cliVersion: '0.0.0-test',
        commonRoot: workspace,
        debug: true,
        encrypt: false,
        env: [`SECRET=${SECRET}`],
        executionPlan,
        flowFile,
        logger: (message: string) => lines.push(message),
        maestroVersion: '2.10.0',
      });

      expect(lines.join('\n')).not.to.include(SECRET);
      expect(lines).to.include('[DEBUG] Environment variables: SECRET=***');
      expect(JSON.parse(fields.env)).to.deep.equal({ SECRET });
    });
  });
});
