// Hand-defined: `notRetried` on the POST /uploads/retryTest response is newer
// than the swagger spec the CLI generates schema.types.ts from. It mirrors
// NotRetriedTest in the API (dcd/api/src/apps/results/results.service.ts).

/** A failed test that a retry of its whole upload couldn't retry. */
export interface ApiNotRetriedTest {
  /** The device it ran on, as `GET /uploads/status` names it. */
  device?: string;
  /** Why the retry was refused. */
  reason: string;
  /** Its latest attempt, which is still failed. */
  resultId: number;
  testFileName: string;
}

/** One test that was retried, and the result that now runs it. */
export interface RetriedTest {
  /** The device and OS version the test ran on, when the upload says. */
  device?: string;
  /** The flow file, as the upload names it. Absent for a result id retry. */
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
  /** Its latest attempt, still failed. Retrying it by result id shows why. */
  resultId: number;
}

/**
 * What to retry: one result by id, every failed test in an upload, or the
 * failed attempts of one flow in an upload.
 */
export type RetryTarget = { flow?: string; uploadId: string } | { resultId: number };

/** What a retry did. `dcd retry --json` and `dcd_retry_test` return it. */
export interface RetryOutcome {
  /** The API's message for an upload retry, e.g. why nothing was retried. */
  message?: string;
  /** Absent when the upload's results couldn't be read to name them. */
  notRetried?: NotRetriedTest[];
  notRetriedCount: number;
  /** Each test retried. Empty for an upload retry, which gets only a count. */
  retried: RetriedTest[];
  retriedCount: number;
  /** Absent for a result id retry: the API doesn't say which upload it is. */
  uploadId?: string;
}
