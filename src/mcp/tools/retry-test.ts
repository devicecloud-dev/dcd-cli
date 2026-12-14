import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { noneRetriedMessage, retryTests, UPLOAD_ID } from '../../services/retry.service.js';
import { getContext } from '../context.js';
import { errorResult, jsonResult, runTool } from '../helpers.js';

/**
 * Run failed tests again in the upload they ran in, as `dcd retry` does and
 * with the same inputs: an upload's failed tests, one flow in an upload, or
 * one result.
 *
 * Retries are free, but each one starts a new run on a device, so this
 * changes state: it's hidden in read-only mode and annotated as not
 * read-only. Not destructive: the failed result stays, and the retry is a new
 * result in the same upload. Async: it returns as soon as the API accepts the
 * retries, and the agent follows them with `dcd_get_status`.
 */
export function registerRetryTest(server: McpServer): void {
  server.registerTool(
    'dcd_retry_test',
    {
      title: 'Retry failed tests',
      description:
        'Run failed tests again in the upload they ran in, without uploading anything. ' +
        'Retries are free (no test minutes), but each one starts a new run on a device. ' +
        'Provide uploadId to retry every failed test in the upload, uploadId with flow to retry one flow on each device where its latest attempt failed, or resultId to retry one result. ' +
        'Returns { retried, retriedCount, notRetried, notRetriedCount, uploadId }. ' +
        'retried lists each test retried as { resultId, retryResultId, name, device }; it is empty for an uploadId retry, which gives only retriedCount. ' +
        'notRetried lists each failed test the API skipped, with its resultId, name, device and reason (for example, its app binary was deleted). ' +
        'If it skipped every one, the result is an error that lists them. ' +
        'retriedCount 0 with no error means the upload has no failed tests, and message says so. ' +
        "To follow the retries, poll dcd_get_status with the uploadId and watch the retried tests' entries in tests (by name and device). " +
        "The upload's overall status stays FAILED while any other test in it is still failed, so don't wait on that alone.",
      inputSchema: {
        uploadId: z
          .string()
          .optional()
          .describe('UUID of the upload whose failed tests to retry (as returned by dcd_run_cloud_test or dcd_list_runs)'),
        flow: z
          .string()
          .optional()
          .describe(
            'With uploadId: retry only this flow, by its file path (flows/login.yaml), file name (login.yaml) or name (login), as dcd_get_status names it in tests[].name',
          ),
        resultId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            'Retry this one result, whatever its status: the result= number in a console URL. Each call starts another run. Not with uploadId.',
          ),
      },
      annotations: {
        title: 'Retry failed tests',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) =>
      runTool('dcd_retry_test', async (telemetryExtra) => {
        const { flow, resultId, uploadId } = args;
        if (uploadId && resultId !== undefined) {
          throw new Error('Provide only one of uploadId or resultId, not both.');
        }
        if (!uploadId && resultId === undefined) {
          throw new Error(
            'Provide uploadId (its failed tests), uploadId with flow (one flow), or resultId (one result).',
          );
        }
        if (flow !== undefined && !uploadId) {
          throw new Error('flow needs uploadId: the upload whose flow to retry.');
        }
        if (flow !== undefined && flow.trim() === '') {
          throw new Error('flow needs a flow name or path.');
        }
        if (uploadId && !UPLOAD_ID.test(uploadId)) {
          throw new Error(`uploadId must be an upload's UUID, not "${uploadId}".`);
        }

        telemetryExtra.mode = resultId === undefined ? (flow === undefined ? 'upload' : 'flow') : 'result';

        const { apiUrl, auth } = await getContext();
        const outcome = await retryTests(
          apiUrl,
          auth,
          resultId === undefined ? { flow, uploadId: uploadId as string } : { resultId },
        );

        // Every failed test refused: an error, as `dcd retry` exits 1, with
        // each test's result id and reason in the text.
        if (outcome.retriedCount === 0 && outcome.notRetriedCount > 0) {
          return errorResult(noneRetriedMessage(outcome, 'resultId'));
        }

        // `dcd retry --json`'s shape, plus the API's message when nothing had
        // failed, which says so.
        return jsonResult({
          retried: outcome.retried,
          retriedCount: outcome.retriedCount,
          notRetried: outcome.notRetried,
          notRetriedCount: outcome.notRetriedCount > 0 ? outcome.notRetriedCount : undefined,
          uploadId: outcome.uploadId,
          message: outcome.retriedCount === 0 ? outcome.message || 'The upload has no failed tests to retry.' : undefined,
        });
      }),
  );
}
