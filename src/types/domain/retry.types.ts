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
