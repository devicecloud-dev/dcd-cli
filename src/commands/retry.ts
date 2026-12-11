/**
 * `dcd retry` — run tests again that already ran, without uploading anything.
 *
 * - `--upload-id <id>` retries every failed test in that upload. Any the API
 *   can't retry are listed by result id, with the API's reason when it gives
 *   one; if none could be retried, the command fails.
 * - `--upload-id <id> --flow <name>` retries only the failed attempts of one
 *   flow (on every device it failed on).
 * - `--result-id <id>` retries exactly one result.
 *
 * A retry runs in the same upload as the original test, so `dcd status
 * --upload-id` follows it. Retries are free: the API charges nothing for them.
 * The work is in `services/retry.service.ts`, which the `dcd_retry_test` MCP
 * tool shares.
 */
import { defineCommand } from 'citty';

import { apiFlags } from '../config/flags/api.flags.js';
import { jsonFlag } from '../config/flags/output.flags.js';
import {
  MAX_LISTED,
  noneRetriedMessage,
  notRetriedHeadline,
  retryTests,
  testLabel,
  UPLOAD_ID,
} from '../services/retry.service.js';
import type { RetryOutcome } from '../types/domain/retry.types.js';
import { resolveAuth } from '../utils/auth.js';
import { CliError, logger } from '../utils/cli.js';
import { resolveApiUrl } from '../utils/config-store.js';
import { colors, formatId } from '../utils/styling.js';
import { type Field, ui } from '../utils/ui.js';

function parseResultId(value: string): number {
  const id = Number(value);
  if (!/^\d+$/.test(value.trim()) || !Number.isSafeInteger(id) || id <= 0) {
    throw new CliError(`--result-id must be a positive whole number, not "${value}".`);
  }

  return id;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function render({ notRetried, notRetriedCount, retried, retriedCount, uploadId }: RetryOutcome): string[] {
  // An upload retry gets only a count back; the other modes name each test.
  const rows = [ui.success(`Retried ${plural(retriedCount, retried.length > 0 ? 'test' : 'failed test')}`)];
  rows.push(
    ...ui.fields(
      retried.map((test): Field => [
        testLabel(test),
        test.retryResultId === undefined
          ? colors.dim('retrying')
          : `new result ${formatId(String(test.retryResultId))}`,
      ]),
    ),
  );

  if (notRetriedCount > 0) {
    const listed = notRetried ?? [];
    rows.push(
      ui.warn(
        notRetriedHeadline(
          `${plural(notRetriedCount, 'failed test')} could not be retried`,
          notRetried,
          notRetriedCount === 1 ? 'it' : 'each',
          '--result-id',
        ),
      ),
      ...ui.fields(
        listed
          .slice(0, MAX_LISTED)
          .map((test): Field => [
            testLabel(test),
            `result ${formatId(String(test.resultId))}${test.reason ? `: ${test.reason}` : ''}`,
          ]),
      ),
    );
    if (listed.length > MAX_LISTED) rows.push(colors.dim(`…and ${listed.length - MAX_LISTED} more`));
  }

  const lines = [ui.section('Retry'), ui.branch(rows)];
  if (uploadId) {
    lines.push('', ui.note(`Follow it with: dcd status --upload-id ${uploadId}`));
  }

  return lines;
}

export const retryCommand = defineCommand({
  meta: {
    name: 'retry',
    description: 'Run failed tests again, from an upload or by result id (retries are free)',
  },
  args: {
    ...apiFlags,
    flow: {
      type: 'string',
      description:
        'With --upload-id: retry only this flow, by file name or path (e.g. login, login.yaml or flows/login.yaml)',
    },
    json: jsonFlag,
    'result-id': {
      type: 'string',
      description: 'Retry this one result, whatever its flow',
    },
    'upload-id': {
      type: 'string',
      description: 'Retry the failed tests in this upload',
    },
  },
  async run({ args }) {
    const apiKeyFlag = args['api-key'] as string | undefined;
    const apiUrl = resolveApiUrl(args['api-url'] as string | undefined);
    const json = Boolean(args.json);

    try {
      await retryMain({
        apiKeyFlag,
        apiUrl,
        flow: args.flow as string | undefined,
        json,
        resultId: args['result-id'] as string | undefined,
        uploadId: args['upload-id'] as string | undefined,
      });
    } catch (error) {
      logger.error(error as Error, { exit: 1, json });
    }
  },
});

async function retryMain({
  apiKeyFlag,
  apiUrl,
  flow,
  json,
  resultId,
  uploadId,
}: {
  apiKeyFlag: string | undefined;
  apiUrl: string;
  flow: string | undefined;
  json: boolean;
  resultId: string | undefined;
  uploadId: string | undefined;
}): Promise<void> {
  if (uploadId && resultId) {
    throw new CliError('Give --upload-id or --result-id, not both.');
  }

  if (!uploadId && !resultId) {
    throw new CliError(
      'Say what to retry: --upload-id <id> (its failed tests), --upload-id <id> --flow <name> (one flow), or --result-id <id>.',
    );
  }

  if (flow !== undefined && !uploadId) {
    throw new CliError('--flow needs --upload-id: the upload whose flow to retry.');
  }

  if (flow !== undefined && flow.trim() === '') {
    throw new CliError('--flow needs a flow name or path.');
  }

  if (uploadId && !UPLOAD_ID.test(uploadId)) {
    throw new CliError(`--upload-id must be an upload's UUID, not "${uploadId}".`);
  }

  const singleResult = resultId === undefined ? undefined : parseResultId(resultId);
  const auth = await resolveAuth({ apiKeyFlag });

  const outcome = await retryTests(
    apiUrl,
    auth,
    singleResult === undefined ? { flow, uploadId: uploadId as string } : { resultId: singleResult },
  );
  const { notRetried, notRetriedCount, retried, retriedCount } = outcome;

  if (retriedCount === 0 && notRetriedCount > 0) {
    throw new CliError(noneRetriedMessage(outcome, '--result-id'));
  }

  if (retriedCount === 0) {
    if (json) {
      logger.json({ retried: [], retriedCount: 0, uploadId });
      return;
    }

    logger.log(ui.info(outcome.message || `Upload ${uploadId} has no failed tests to retry.`));
    return;
  }

  if (json) {
    // The not-retried fields appear only when the API skipped a test.
    logger.json({
      retried,
      retriedCount,
      notRetried,
      notRetriedCount: notRetriedCount > 0 ? notRetriedCount : undefined,
      uploadId,
    });
    return;
  }

  for (const line of render(outcome)) {
    logger.log(line);
  }
}

export default retryCommand;
