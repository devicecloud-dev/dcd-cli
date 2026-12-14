/**
 * Run tests again that already ran, without uploading anything
 * (`POST /uploads/retryTest`). `dcd retry` and the `dcd_retry_test` MCP tool
 * both call {@link retryTests}.
 *
 * - An upload id retries every failed test in that upload. The API skips any
 *   it can't retry, and names each with its reason.
 * - An upload id and a flow retries only the failed attempts of that flow (on
 *   every device it failed on).
 * - A result id retries exactly one result.
 *
 * A retry runs in the same upload as the original test. Retries are free: the
 * API charges nothing for them. Each one still starts a new run on a device.
 */
import * as path from 'node:path';

import { ApiGateway } from '../gateways/api-gateway.js';
import type { AuthContext } from '../types/domain/auth.types.js';
import type {
  ApiNotRetriedTest,
  NotRetriedTest,
  RetriedTest,
  RetryOutcome,
  RetryTarget,
} from '../types/domain/retry.types.js';
import type { components } from '../types/generated/schema.types.js';
import { deviceFromResultRow } from './results-polling.service.js';

type ResultRow = components['schemas']['TResultResponse'];

/** An upload id: the API's uploads are keyed by UUID. */
export const UPLOAD_ID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

/** How many flow names or skipped tests a message lists before it stops. */
export const MAX_LISTED = 20;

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

/**
 * The device a result ran on as one label, if known. That's its
 * `simulator_name` (`iPhone 16 - 18`, `pixel-8-api-34`), the string
 * `GET /uploads/status` and the API's `notRetried` use for `device`, so
 * `dcd retry` and `dcd_retry_test` name a test's device the way `dcd status`
 * and `dcd_get_status` do. A row without one gets the device name and OS
 * version from its config.
 */
export function deviceLabel(row: ResultRow): string | undefined {
  if (row.simulator_name) return row.simulator_name;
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
 * device, so this can be more than one. Throws when the flow isn't in the
 * upload, matches more than one file, or has no failed attempt to retry.
 */
export function failedAttemptsOfFlow(rows: ResultRow[], flow: string, uploadId: string): ResultRow[] {
  const latest = latestAttempts(rows);
  const matches = latest.filter((row) => matchesFlow(row.test_file_name, flow));
  const files = [...new Set(matches.map((row) => row.test_file_name))].sort();

  if (files.length === 0) {
    const all = [...new Set(latest.map((row) => row.test_file_name))].sort();
    throw new Error(
      all.length === 0
        ? `Upload ${uploadId} has no tests.`
        : `No flow called "${flow}" in upload ${uploadId}. Its flows are:\n${listNames(all)}`,
    );
  }

  if (files.length > 1) {
    throw new Error(
      `"${flow}" matches more than one flow in upload ${uploadId}. Give its path instead:\n${listNames(files)}`,
    );
  }

  const failed = matches.filter((row) => row.status === 'FAILED');
  if (failed.length === 0) {
    const statuses = [...new Set(matches.map((row) => row.status.toLowerCase()))].join(', ');
    throw new Error(`${files[0]} has no failed attempt to retry. Its latest attempt is ${statuses}.`);
  }

  return failed;
}

/**
 * A test's label: its flow file and, when known, its device, so the same flow
 * retried on two devices reads as two different rows.
 */
export function testLabel(test: { device?: string; name?: string; resultId: number }): string {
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
 * says why; without them, it points at a retry by result id, which does.
 * `resultIdArg` names that input for the caller: `--result-id` or `resultId`.
 * Ends in `:` when a list follows.
 */
export function notRetriedHeadline(
  head: string,
  tests: NotRetriedTest[] | undefined,
  pronoun: string,
  resultIdArg: string,
): string {
  const listFollows = Boolean(tests && tests.length > 0);
  if (listFollows && tests?.every((test) => test.reason)) return `${head}:`;
  return `${head}. Retry ${pronoun} with ${resultIdArg} to see why${listFollows ? ':' : '.'}`;
}

/**
 * The error for an upload retry that retried nothing because the API refused
 * every failed test: each one, with its reason when the API gave one.
 */
export function noneRetriedMessage(
  { notRetried, notRetriedCount, uploadId }: RetryOutcome,
  resultIdArg: string,
): string {
  const which =
    notRetriedCount === 1
      ? `The failed test in upload ${uploadId} could not be retried`
      : `None of the ${notRetriedCount} failed tests in upload ${uploadId} could be retried`;
  const headline = notRetriedHeadline(which, notRetried, notRetriedCount === 1 ? 'it' : 'one', resultIdArg);
  return notRetried && notRetried.length > 0 ? `${headline}\n${listNotRetried(notRetried)}` : headline;
}

/**
 * Retry `target`. Throws on an API refusal, except for an upload retry, which
 * reports the tests it skipped in the outcome instead: `retriedCount` 0 with
 * `notRetriedCount` above 0 means the API refused all of them, and the caller
 * decides whether that's a failure.
 */
export async function retryTests(apiUrl: string, auth: AuthContext, target: RetryTarget): Promise<RetryOutcome> {
  if ('resultId' in target) {
    const response = await ApiGateway.retryTest(apiUrl, auth, { resultId: target.resultId });
    return {
      notRetriedCount: 0,
      retried: [{ resultId: target.resultId, retryResultId: response.id }],
      retriedCount: 1,
    };
  }

  const { flow, uploadId } = target;
  if (flow === undefined) {
    const response = await ApiGateway.retryTest(apiUrl, auth, { uploadId });
    let notRetried = notRetriedFromResponse(response);
    let notRetriedCount: number;
    if (notRetried) {
      notRetriedCount = notRetried.length;
    } else {
      // An API without `notRetried` gives only a count; name the tests from
      // the upload's results instead, without reasons.
      notRetriedCount = notRetriedCountFrom(response.message);
      if (notRetriedCount > 0) {
        notRetried = await readFailedTestsLeft(apiUrl, auth, uploadId);
      }
    }

    return {
      message: response.message,
      notRetried,
      notRetriedCount,
      retried: [],
      retriedCount: response.retriedCount ?? 0,
      uploadId,
    };
  }

  const { results } = await ApiGateway.getResultsForUpload(apiUrl, auth, uploadId);
  const failed = failedAttemptsOfFlow(results ?? [], flow, uploadId);

  // One at a time: each starts a new run on a device, so stop at the first
  // refusal rather than fire the rest, and say what did go through.
  const retried: RetriedTest[] = [];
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
      throw new Error(
        `${(error as Error).message}\nRetried before this failed: ${done}. Not retried: result ${row.id} and any after it.`,
        { cause: error },
      );
    }
  }

  return { notRetriedCount: 0, retried, retriedCount: retried.length, uploadId };
}

/**
 * Name the failed tests an upload retry skipped, by reading the upload's
 * results again. Only for the message: the retry has already happened, so a
 * failed read leaves the tests unnamed rather than failing the retry.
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
