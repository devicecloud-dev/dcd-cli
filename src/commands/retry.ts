/**
 * `dcd retry` — run tests again that already ran, without uploading anything.
 *
 * - `--upload-id <id>` retries every failed test in that upload.
 * - `--upload-id <id> --flow <name>` retries only the failed attempts of one
 *   flow (on every device it failed on).
 * - `--result-id <id>` retries exactly one result.
 *
 * A retry runs in the same upload as the original test, so `dcd status
 * --upload-id` follows it. Retries are free: the API charges nothing for them.
 */
import { defineCommand } from 'citty';
import * as path from 'node:path';

import { apiFlags } from '../config/flags/api.flags.js';
import { jsonFlag } from '../config/flags/output.flags.js';
import { ApiGateway } from '../gateways/api-gateway.js';
import type { components } from '../types/generated/schema.types.js';
import { resolveAuth } from '../utils/auth.js';
import { CliError, logger } from '../utils/cli.js';
import { resolveApiUrl } from '../utils/config-store.js';
import { colors, formatId } from '../utils/styling.js';
import { type Field, ui } from '../utils/ui.js';

type ResultRow = components['schemas']['TResultResponse'];

/** One test the command retried, and the result that now runs it. */
export interface RetriedTest {
  /** The flow file, as the upload names it. Absent for `--result-id`. */
  name?: string;
  /** The result that was retried. */
  resultId: number;
  /** The new result created by the retry. */
  retryResultId?: number;
}

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

/** How many flow names an error lists before it stops. */
const MAX_LISTED = 20;

/**
 * Keep only the newest attempt of each test. A retry's `retry_of` can point
 * at an earlier retry rather than the first attempt, so each row is followed
 * back to the start of its chain first.
 */
export function latestAttempts(rows: ResultRow[]): ResultRow[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const rootOf = (row: ResultRow): number => {
    let current = row;
    const seen = new Set<number>([current.id]);
    while (current.retry_of) {
      const parent = byId.get(current.retry_of);
      if (!parent || seen.has(parent.id)) return current.retry_of;
      seen.add(parent.id);
      current = parent;
    }

    return current.id;
  };

  const newest = new Map<number, ResultRow>();
  for (const row of rows) {
    const root = rootOf(row);
    const existing = newest.get(root);
    if (!existing || row.id > existing.id) newest.set(root, row);
  }

  return rows.filter((row) => newest.get(rootOf(row)) === row);
}

function stripDotSlash(value: string): string {
  return value.replace(/^(\.\/)+/, '');
}

/** Whether `name` (a flow file in the upload) is the flow the user typed. */
function matchesFlow(name: string, flow: string): boolean {
  const file = stripDotSlash(name);
  const wanted = stripDotSlash(flow);
  if (file === wanted || file.endsWith(`/${wanted}`)) return true;

  // A bare name: `login` or `login.yaml` for `flows/login.yaml`.
  if (wanted.includes('/')) return false;
  const base = path.posix.basename(file);
  return base === wanted || base.replace(/\.ya?ml$/i, '') === wanted;
}

function listNames(names: string[]): string {
  const shown = names.slice(0, MAX_LISTED).map((name) => `  ${name}`);
  if (names.length > MAX_LISTED) shown.push(`  …and ${names.length - MAX_LISTED} more`);
  return shown.join('\n');
}

/**
 * The failed attempts of one flow in an upload: the newest attempt of each
 * test whose file matches `flow`. A flow run on several devices has a test per
 * device, so this can be more than one. Throws a {@link CliError} when the
 * flow isn't in the upload, matches more than one file, or has no failed
 * attempt to retry.
 */
export function failedAttemptsOfFlow(rows: ResultRow[], flow: string, uploadId: string): ResultRow[] {
  const latest = latestAttempts(rows);
  const matches = latest.filter((row) => matchesFlow(row.test_file_name, flow));
  const files = [...new Set(matches.map((row) => row.test_file_name))].sort();

  if (files.length === 0) {
    const all = [...new Set(latest.map((row) => row.test_file_name))].sort();
    throw new CliError(
      all.length === 0
        ? `Upload ${uploadId} has no tests.`
        : `No flow called "${flow}" in upload ${uploadId}. Its flows are:\n${listNames(all)}`,
    );
  }

  if (files.length > 1) {
    throw new CliError(
      `"${flow}" matches more than one flow in upload ${uploadId}. Give its path instead:\n${listNames(files)}`,
    );
  }

  const failed = matches.filter((row) => row.status === 'FAILED');
  if (failed.length === 0) {
    const statuses = [...new Set(matches.map((row) => row.status.toLowerCase()))].join(', ');
    throw new CliError(
      `${files[0]} has no failed attempt to retry. Its latest attempt is ${statuses}.`,
    );
  }

  return failed;
}

function parseResultId(value: string): number {
  const id = Number(value);
  if (!/^\d+$/.test(value.trim()) || !Number.isSafeInteger(id) || id <= 0) {
    throw new CliError(`--result-id must be a positive whole number, not "${value}".`);
  }

  return id;
}

function render(retried: RetriedTest[], uploadId: string | undefined): string[] {
  const count = retried.length;
  const lines = [
    ui.section('Retry'),
    ui.branch([ui.success(`Retried ${count} test${count === 1 ? '' : 's'}`)]),
  ];

  const rows: Field[] = retried.map((test) => [
    test.name ?? `result ${test.resultId}`,
    test.retryResultId === undefined
      ? colors.dim('retrying')
      : `new result ${formatId(String(test.retryResultId))}`,
  ]);
  if (rows.length > 0) lines.push(ui.branch(ui.fields(rows)));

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

  if (uploadId && !UUID.test(uploadId)) {
    throw new CliError(`--upload-id must be an upload's UUID, not "${uploadId}".`);
  }

  const singleResult = resultId === undefined ? undefined : parseResultId(resultId);
  const auth = await resolveAuth({ apiKeyFlag });

  let retried: RetriedTest[];
  let retriedCount: number;

  if (singleResult !== undefined) {
    const response = await ApiGateway.retryTest(apiUrl, auth, { resultId: singleResult });
    retried = [{ resultId: singleResult, retryResultId: response.id }];
    retriedCount = 1;
  } else if (flow === undefined) {
    const response = await ApiGateway.retryTest(apiUrl, auth, { uploadId });
    retriedCount = response.retriedCount ?? 0;
    retried = [];
    if (retriedCount === 0) {
      if (json) {
        logger.json({ retried: [], retriedCount: 0, uploadId });
        return;
      }

      logger.log(ui.info(response.message || `Upload ${uploadId} has no failed tests to retry.`));
      return;
    }
  } else {
    const { results } = await ApiGateway.getResultsForUpload(apiUrl, auth, uploadId as string);
    const failed = failedAttemptsOfFlow(results ?? [], flow, uploadId as string);

    // One at a time: each starts a new run on a device, so stop at the first
    // refusal rather than fire the rest, and say what did go through.
    retried = [];
    for (const row of failed) {
      try {
        const response = await ApiGateway.retryTest(apiUrl, auth, { resultId: row.id });
        retried.push({ name: row.test_file_name, resultId: row.id, retryResultId: response.id });
      } catch (error) {
        if (retried.length === 0) throw error;
        const done = retried.map((test) => `${test.resultId} → ${test.retryResultId ?? '?'}`).join(', ');
        throw new CliError(
          `${(error as Error).message}\nRetried before this failed: ${done}. Not retried: result ${row.id} and any after it.`,
        );
      }
    }

    retriedCount = retried.length;
  }

  if (json) {
    logger.json({ retried, retriedCount, uploadId });
    return;
  }

  const lines =
    retried.length > 0
      ? render(retried, uploadId)
      : [
          ui.section('Retry'),
          ui.branch([ui.success(`Retried ${retriedCount} failed test${retriedCount === 1 ? '' : 's'}`)]),
          '',
          ui.note(`Follow it with: dcd status --upload-id ${uploadId}`),
        ];
  for (const line of lines) logger.log(line);
}

export default retryCommand;
