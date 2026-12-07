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
 */
import { defineCommand } from 'citty';
import * as path from 'node:path';

import { apiFlags } from '../config/flags/api.flags.js';
import { jsonFlag } from '../config/flags/output.flags.js';
import { ApiGateway } from '../gateways/api-gateway.js';
import { deviceFromResultRow } from '../services/results-polling.service.js';
import type { AuthContext } from '../types/domain/auth.types.js';
import type { ApiNotRetriedTest } from '../types/domain/retry.types.js';
import type { components } from '../types/generated/schema.types.js';
import { resolveAuth } from '../utils/auth.js';
import { CliError, logger } from '../utils/cli.js';
import { resolveApiUrl } from '../utils/config-store.js';
import { colors, formatId } from '../utils/styling.js';
import { type Field, ui } from '../utils/ui.js';

type ResultRow = components['schemas']['TResultResponse'];

/** One test the command retried, and the result that now runs it. */
export interface RetriedTest {
  /** The device and OS version the test ran on, when the upload says. */
  device?: string;
  /** The flow file, as the upload names it. Absent for `--result-id`. */
  name?: string;
  /** The result that was retried. */
  resultId: number;
  /** The new result created by the retry. */
  retryResultId?: number;
}

/** A failed test in the upload that the API couldn't retry. */
export interface NotRetriedTest {
  device?: string;
  name: string;
  /** Why the API refused it. Absent from an API that only gave a count. */
  reason?: string;
  /** Its latest attempt, still failed. `--result-id` with it shows why. */
  resultId: number;
}

/**
 * The skipped tests an upload retry names in `notRetried`, with the reason
 * for each. Undefined when the API sent no such list, so the caller falls
 * back to the count in the message.
 */
export function notRetriedFromResponse(response: unknown): NotRetriedTest[] | undefined {
  const list = (response as { notRetried?: unknown } | null)?.notRetried;
  if (!Array.isArray(list)) return undefined;

  return (list as Partial<ApiNotRetriedTest>[])
    .filter((test) => typeof test?.resultId === 'number')
    .map((test) => ({
      device: test.device || undefined,
      name: test.testFileName ?? `result ${test.resultId}`,
      reason: test.reason || undefined,
      resultId: test.resultId as number,
    }));
}

/** The device a result ran on as one label, e.g. `iPhone 16 18`, if known. */
export function deviceLabel(row: ResultRow): string | undefined {
  const device = deviceFromResultRow(row);
  const label = [device?.name, device?.osVersion].filter(Boolean).join(' ');
  return label || undefined;
}

/**
 * How many failed tests an upload retry skipped, for an API that reports them
 * only in its message ("Retried 2 failed test(s); 1 could not be retried")
 * and sends no `notRetried` list.
 */
export function notRetriedCountFrom(message: string | undefined): number {
  const match = /(\d+) could not be retried/.exec(message ?? '');
  return match ? Number(match[1]) : 0;
}

/**
 * The failed tests an upload retry left behind: after the retry, any test
 * whose newest attempt is still FAILED is one the API couldn't retry, since
 * every retried test now has a newer, pending attempt (or was reset to
 * pending, for a flow later in an `executionOrder` sequence).
 */
export function failedTestsLeft(rows: ResultRow[]): NotRetriedTest[] {
  return latestAttempts(rows)
    .filter((row) => row.status === 'FAILED')
    .map((row) => ({ device: deviceLabel(row), name: row.test_file_name, resultId: row.id }));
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

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/**
 * A test's label: its flow file and, when known, its device, so the same flow
 * retried on two devices reads as two different rows.
 */
function testLabel(test: { device?: string; name?: string; resultId: number }): string {
  const name = test.name ?? `result ${test.resultId}`;
  return test.device ? `${name} · ${test.device}` : name;
}

/** Plain-text lines naming each test that wasn't retried, for an error. */
function listNotRetried(tests: NotRetriedTest[]): string {
  const shown = tests
    .slice(0, MAX_LISTED)
    .map((test) => `  result ${test.resultId}  ${testLabel(test)}${test.reason ? `: ${test.reason}` : ''}`);
  if (tests.length > MAX_LISTED) shown.push(`  …and ${tests.length - MAX_LISTED} more`);
  return shown.join('\n');
}

/**
 * The line above a list of skipped tests. With the API's reasons, the list
 * says why; without them, it points at `--result-id`, which does. Ends in `:`
 * when a list follows.
 */
function notRetriedHeadline(head: string, tests: NotRetriedTest[] | undefined, pronoun: string): string {
  const listFollows = Boolean(tests && tests.length > 0);
  if (listFollows && tests?.every((test) => test.reason)) return `${head}:`;
  return `${head}. Retry ${pronoun} with --result-id to see why${listFollows ? ':' : '.'}`;
}

/** What a retry did, as the human output shows it and `--json` prints it. */
interface RetryOutcome {
  /** Absent when the upload's results couldn't be read to name them. */
  notRetried?: NotRetriedTest[];
  notRetriedCount: number;
  retried: RetriedTest[];
  retriedCount: number;
  uploadId?: string;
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

  if (uploadId && !UUID.test(uploadId)) {
    throw new CliError(`--upload-id must be an upload's UUID, not "${uploadId}".`);
  }

  const singleResult = resultId === undefined ? undefined : parseResultId(resultId);
  const auth = await resolveAuth({ apiKeyFlag });

  let retried: RetriedTest[];
  let retriedCount: number;
  let notRetried: NotRetriedTest[] | undefined;
  let notRetriedCount = 0;

  if (singleResult !== undefined) {
    const response = await ApiGateway.retryTest(apiUrl, auth, { resultId: singleResult });
    retried = [{ resultId: singleResult, retryResultId: response.id }];
    retriedCount = 1;
  } else if (flow === undefined) {
    const response = await ApiGateway.retryTest(apiUrl, auth, { uploadId });
    retriedCount = response.retriedCount ?? 0;
    retried = [];
    notRetried = notRetriedFromResponse(response);
    if (notRetried) {
      notRetriedCount = notRetried.length;
    } else {
      // An API without `notRetried` gives only a count; name the tests from
      // the upload's results instead, without reasons.
      notRetriedCount = notRetriedCountFrom(response.message);
      if (notRetriedCount > 0) {
        notRetried = await readFailedTestsLeft(apiUrl, auth, uploadId as string);
      }
    }

    if (retriedCount === 0 && notRetriedCount > 0) {
      const which =
        notRetriedCount === 1
          ? `The failed test in upload ${uploadId} could not be retried`
          : `None of the ${notRetriedCount} failed tests in upload ${uploadId} could be retried`;
      const headline = notRetriedHeadline(which, notRetried, notRetriedCount === 1 ? 'it' : 'one');
      throw new CliError(
        notRetried && notRetried.length > 0 ? `${headline}\n${listNotRetried(notRetried)}` : headline,
      );
    }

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
        retried.push({
          device: deviceLabel(row),
          name: row.test_file_name,
          resultId: row.id,
          retryResultId: response.id,
        });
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

  for (const line of render({ notRetried, notRetriedCount, retried, retriedCount, uploadId })) {
    logger.log(line);
  }
}

/**
 * Name the failed tests an upload retry skipped, by reading the upload's
 * results again. Only for the message: the retry has already happened, so a
 * failed read leaves the tests unnamed rather than failing the command.
 */
async function readFailedTestsLeft(
  apiUrl: string,
  auth: AuthContext,
  uploadId: string,
): Promise<NotRetriedTest[] | undefined> {
  try {
    const { results } = await ApiGateway.getResultsForUpload(apiUrl, auth, uploadId);
    return failedTestsLeft(results ?? []);
  } catch {
    return undefined;
  }
}

export default retryCommand;
