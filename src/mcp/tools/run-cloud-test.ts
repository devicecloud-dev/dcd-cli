import * as path from 'node:path';

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import {
  FRAMEWORK_OPTIONS,
  RETIRED_RUNNER_TYPES,
  RUNNER_TYPE_OPTIONS,
} from '../../config/flags/execution.flags.js';
import { ApiGateway } from '../../gateways/api-gateway.js';
import { type IExecutionPlan, plan } from '../../services/execution-plan.service.js';
import {
  isSubmitEndpointMissing,
  submitWithRetry,
} from '../../services/flow-submit.service.js';
import {
  computeCommonRoot,
  buildTestMetadataMap,
  type FlowMetadataEntry,
} from '../../services/flow-paths.js';
import { DeviceValidationService } from '../../services/device-validation.service.js';
import { platformFromAppFile } from '../../services/notices.service.js';
import type { EncryptionTelemetry } from '../../services/telemetry.service.js';
import { TestSubmissionService } from '../../services/test-submission.service.js';
import { VersionService } from '../../services/version.service.js';
import { uploadBinary, uploadFlowZip, verifyAppZip } from '../../methods.js';
import { refreshAuth } from '../../utils/auth.js';
import { getCliVersion } from '../../utils/cli.js';
import { fetchCompatibilityData } from '../../utils/compatibility.js';
import { checkKekForEncryption, resolveEncryption } from '../../utils/envelope.js';
import { toPortableRelativePath } from '../../utils/paths.js';
import { getConsoleUrl } from '../../utils/styling.js';
import { getContext, logStderr } from '../context.js';
import { jsonResult, runTool } from '../helpers.js';
import { ENV_ALLOW_VAR } from '../host-env.js';
import { runE2eCloudTool } from './run-cloud-test-e2e.js';

const SUPPORTED_APP_EXTENSIONS = ['.apk', '.app', '.zip'];
const POLL_INTERVAL_MS = 10_000;
const TERMINAL_STATUSES = new Set(['PASSED', 'FAILED', 'CANCELLED', 'ERROR']);

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The flows a dry run lists: the ones a real run would submit, after the
 * include/exclude tags and excludeFlows, as `dcd cloud --dry-run` lists
 * them. `flowMetadata` holds every flow in the folder, filtered out or not,
 * so it can't be the list.
 */
export function dryRunFlows(
  executionPlan: Pick<IExecutionPlan, 'flowsToRun' | 'sequence'>,
  testMetadataMap: Record<string, FlowMetadataEntry>,
  commonRoot: string,
): { file: string; flowName: string; tags: string[] }[] {
  return [...executionPlan.flowsToRun, ...(executionPlan.sequence?.flows ?? [])].map((absolute) => {
    const file = toPortableRelativePath(absolute, commonRoot);
    const meta = testMetadataMap[file];
    return { file, flowName: meta?.flowName ?? path.parse(absolute).name, tags: meta?.tags ?? [] };
  });
}

/**
 * Submit a Maestro flow (or directory of flows) to devicecloud.dev.
 *
 * This is the only state-changing / billable tool — it consumes test minutes,
 * so it is hidden in read-only mode and annotated as non-read-only/destructive
 * so clients can gate it behind confirmation. Defaults to async (submit and
 * return the upload id); set `wait: true` to block until completion, bounded by
 * `waitTimeoutSeconds`.
 *
 * Mirrors the `dcd cloud` command's submission path but headless: no Expo URL
 * download, GitHub metadata, or JSON-file output. Use the CLI for those.
 */
export function registerRunCloudTest(server: McpServer): void {
  server.registerTool(
    'dcd_run_cloud_test',
    {
      title: 'Run a cloud test',
      description:
        'Submit a Maestro flow (or a directory of flows) to run on devicecloud.dev. ' +
        'Consumes test minutes (billable). Provide a flowFile plus either appFile (a local .apk/.app/.zip) or appBinaryId (a previously uploaded binary). ' +
        'Defaults to async: returns { uploadId, consoleUrl, status: "PENDING", tests } immediately — poll dcd_get_status with the uploadId. ' +
        'Set wait: true to block until the run finishes (bounded by waitTimeoutSeconds). ' +
        'Set dryRun: true to preview which flows would run without submitting. ' +
        '[experimental] Set framework: "e2e" to run an e2e (github.com/e2e-inc/e2e) project instead: flowFile is then the project folder (or a test file or folder inside it), each test runs on a device of its own, and maestroVersion, configFile and excludeFlows are refused.',
      inputSchema: {
        flowFile: z
          .string()
          .describe('Path to a Maestro flow .yaml/.yml file, or a directory of flows'),
        framework: z
          .enum(FRAMEWORK_OPTIONS)
          .optional()
          .describe(
            '[experimental] What runs the tests: "maestro" (the default) or "e2e". With "e2e", flowFile is the e2e project: its folder, or a test file or folder inside it. The project needs a package-lock.json and its dependencies installed. Its tests are listed by its own e2e, which runs the project\'s config and test files on this machine (a dryRun too), with the run\'s env and none of this server\'s environment.',
          ),
        target: z
          .string()
          .optional()
          .describe(
            'With framework "e2e": the target of the e2e config to run, by name. Needed when the config has more than one and none is named after the platform of the app.',
          ),
        envFromHost: z
          .array(z.string())
          .optional()
          .describe(
            `With framework "e2e": names of environment variables to pass to the run from this MCP server's own environment, so a secret such as a model key is never written into a tool call. Only names listed in the server's ${ENV_ALLOW_VAR} setting can be passed.`,
          ),
        appFile: z
          .string()
          .optional()
          .describe('Path to a local app binary (.apk, .app, or .zip). Mutually exclusive with appBinaryId.'),
        appBinaryId: z
          .string()
          .optional()
          .describe('ID of a previously uploaded binary. Mutually exclusive with appFile.'),
        iosVersion: z.string().optional().describe('iOS version, e.g. "26"'),
        iosDevice: z.string().optional().describe('iOS device, e.g. "iphone-16"'),
        androidApiLevel: z.string().optional().describe('Android API level, e.g. "34"'),
        androidDevice: z.string().optional().describe('Android device, e.g. "pixel-10"'),
        googlePlay: z.boolean().optional().describe('Use a Google Play-enabled Android image'),
        name: z.string().optional().describe('A name for this run'),
        env: z
          .array(z.string())
          .optional()
          .describe('Environment variables as KEY=VALUE strings'),
        includeTags: z.array(z.string()).optional().describe('Only run flows with these tags'),
        excludeTags: z.array(z.string()).optional().describe('Skip flows with these tags'),
        excludeFlows: z.array(z.string()).optional().describe('Flow paths/patterns to exclude'),
        maestroVersion: z.string().optional().describe('Pin a specific Maestro version'),
        retry: z.number().int().min(0).max(2).optional().describe('Auto-retry failed tests (max 2)'),
        // A retired runner type still validates, so an agent configured with
        // one keeps working (the API runs gpu1 on cpu1), but the schema's
        // `enum` lists only the current ones: zod metadata overrides it.
        runnerType: z
          .enum([...RUNNER_TYPE_OPTIONS, ...RETIRED_RUNNER_TYPES])
          .meta({ enum: [...RUNNER_TYPE_OPTIONS] })
          .optional()
          .describe('Runner type (default "default").'),
        priority: z
          .enum(['low', 'normal', 'high'])
          .optional()
          .describe(
            'Run priority within the organization (default "normal"). Reorders only the queued runs of this organization, for every flow in this upload; it never moves them ahead of other customers. Runs queued over 6 hours are promoted first, so low runs are never starved.',
          ),
        configFile: z.string().optional().describe('Path to a workspace config.yaml'),
        ignoreShaCheck: z
          .boolean()
          .optional()
          .describe('Force re-upload of the binary even if an identical one exists'),
        dryRun: z.boolean().optional().describe('Preview flows that would run without submitting'),
        wait: z
          .boolean()
          .optional()
          .describe('Block until the run completes instead of returning immediately (default false)'),
        waitTimeoutSeconds: z
          .number()
          .int()
          .min(30)
          .max(3600)
          .optional()
          .describe(
            'Max seconds to wait when wait is true (default 600). A flow with DEVICECLOUD_OVERRIDE_EXTENDED_RUNTIME: true in its env can run for up to 20 minutes, so raise this when the run includes one.',
          ),
      },
      annotations: {
        title: 'Run a cloud test',
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    async (args) =>
      runTool('dcd_run_cloud_test', async (telemetryExtra) => {
        if (args.appFile && args.appBinaryId) {
          throw new Error('Provide only one of appFile or appBinaryId, not both.');
        }

        // An e2e run is its own path from here: nothing below runs for it.
        if (args.framework === 'e2e') {
          return runE2eCloudTool(args, telemetryExtra);
        }

        if (args.target !== undefined || args.envFromHost !== undefined) {
          throw new Error('target and envFromHost need framework "e2e".');
        }

        const { apiUrl, auth } = await getContext();
        const cliVersion = getCliVersion();
        const compatibilityData = await fetchCompatibilityData(apiUrl, auth);

        const deviceValidation = new DeviceValidationService();
        // Hints in validation errors name this tool's parameters, not CLI flags.
        const argNames = {
          androidApiLevel: 'androidApiLevel',
          androidDevice: 'androidDevice',
          iOSDevice: 'iosDevice',
          iOSVersion: 'iosVersion',
        };
        deviceValidation.validateiOSDevice(
          args.iosVersion,
          args.iosDevice,
          compatibilityData,
          { argNames, logger: logStderr },
        );
        deviceValidation.validateAndroidDevice(
          args.androidApiLevel,
          args.androidDevice,
          Boolean(args.googlePlay),
          compatibilityData,
          { argNames, logger: logStderr },
        );

        const resolvedMaestroVersion = new VersionService().resolveMaestroVersion(
          args.maestroVersion,
          compatibilityData,
          { logger: logStderr },
        );

        // Directory inputs must end in a separator so the planner treats them
        // as a workspace rather than a single file.
        let flowFile = path.resolve(args.flowFile);
        if (
          !flowFile.endsWith('.yaml') &&
          !flowFile.endsWith('.yml') &&
          !flowFile.endsWith('/')
        ) {
          flowFile += '/';
        }

        const executionPlan = await plan({
          input: flowFile,
          includeTags: args.includeTags ?? [],
          excludeTags: args.excludeTags ?? [],
          excludeFlows: args.excludeFlows,
          configFile: args.configFile,
          // stdout is the JSON-RPC channel — config warnings must go to stderr.
          warn: logStderr,
        });

        const commonRoot = computeCommonRoot(
          executionPlan.flowsToRun,
          executionPlan.referencedFiles,
          executionPlan.includedFiles,
        );
        const testMetadataMap = buildTestMetadataMap(
          executionPlan.flowMetadata,
          commonRoot,
        );

        if (args.dryRun) {
          return jsonResult({
            dryRun: true,
            flows: dryRunFlows(executionPlan, testMetadataMap, commonRoot),
            sequentialFlowCount: executionPlan.sequence?.flows.length ?? 0,
          });
        }

        // Client-side envelope encryption (binary/flow/env), always on, as
        // in `dcd cloud`.
        const encryption = await checkKekForEncryption(resolveEncryption(), apiUrl);
        const encrypt = encryption.enabled;
        if (encryption.notice) logStderr(encryption.notice);
        // Filled in as each part is encrypted; sent on this call's telemetry.
        const encryptTelemetry: EncryptionTelemetry = {
          binary: false,
          env: false,
          flow: false,
          source: encryption.source,
        };
        telemetryExtra.encrypt = encryptTelemetry;

        // Resolve the binary: existing id, or upload the local file.
        let appBinaryId = args.appBinaryId;
        if (!appBinaryId) {
          if (!args.appFile) {
            throw new Error('Provide either appFile or appBinaryId.');
          }
          if (!SUPPORTED_APP_EXTENSIONS.some((ext) => args.appFile!.endsWith(ext))) {
            throw new Error(
              `App file must be one of: ${SUPPORTED_APP_EXTENSIONS.join(', ')} (got ${args.appFile}).`,
            );
          }
          if (args.appFile.endsWith('.zip')) {
            await verifyAppZip(args.appFile);
          }
          appBinaryId = await uploadBinary({
            auth,
            apiUrl,
            encrypt,
            filePath: args.appFile,
            ignoreShaCheck: Boolean(args.ignoreShaCheck),
            log: false,
          });
          encryptTelemetry.binary = encrypt;
        }

        const { continueOnFailure = true } = executionPlan.sequence ?? {};
        const testSubmissionService = new TestSubmissionService();
        const { buffer, fields } = await testSubmissionService.buildTestPayload({
          apiUrl,
          appBinaryId,
          // Picks the workspace config's per-platform disableAnimations.
          appPlatform: args.appBinaryId ? undefined : platformFromAppFile(args.appFile),
          cliVersion,
          commonRoot,
          continueOnFailure,
          encrypt,
          executionPlan,
          flowFile,
          env: args.env ?? [],
          googlePlay: Boolean(args.googlePlay),
          androidApiLevel: args.androidApiLevel,
          androidDevice: args.androidDevice,
          iOSDevice: args.iosDevice,
          iOSVersion: args.iosVersion,
          name: args.name,
          priority: args.priority,
          runnerType: args.runnerType ?? 'default',
          maestroVersion: resolvedMaestroVersion,
          retry: args.retry,
          logger: logStderr,
        });
        encryptTelemetry.flow = encrypt;
        encryptTelemetry.env = encrypt && (args.env?.length ?? 0) > 0;

        // New path: upload the zip to storage, then submit a JSON test
        // referencing it. Older API deployments lack these endpoints (404/405);
        // fall back to the legacy multipart POST /uploads/flow. Mirrors
        // `dcd cloud`.
        const submitMultipart = () =>
          ApiGateway.uploadFlow(
            apiUrl,
            auth,
            testSubmissionService.buildFormData(fields, buffer),
          );
        const submitFlows = async (): Promise<
          Awaited<ReturnType<typeof ApiGateway.submitFlowTest>>
        > => {
          let storageRef: Awaited<ReturnType<typeof uploadFlowZip>>;
          try {
            storageRef = await uploadFlowZip({ apiUrl, auth, buffer });
          } catch (error) {
            if (!isSubmitEndpointMissing(error)) throw error;
            return submitMultipart();
          }

          // Re-sent while its outcome is unknown, always with the same body;
          // see submitWithRetry (dcd#1617 follow-up).
          const submitBody = { ...fields, ...storageRef };
          // The retries can outlast a `dcd login` access token, so each
          // attempt re-checks it, as the wait loop below does.
          let submitAuth = auth;
          const submitted = await submitWithRetry({
            fallback: submitMultipart,
            // Recorded before each attempt, so a failed tool call carries it.
            onAttempt: (attempt) => {
              telemetryExtra.submitAttempts = attempt;
            },
            onRetry: ({ attempt, attempts, delayMs, reason }) =>
              logStderr(
                `Could not confirm the test submission (${reason}); sending it again in ${delayMs / 1000}s (attempt ${attempt}/${attempts}). It will not run twice.`,
              ),
            async submit() {
              submitAuth = await refreshAuth(submitAuth);
              return ApiGateway.submitFlowTest(apiUrl, submitAuth, submitBody);
            },
          });
          return submitted.response;
        };

        const response = await submitFlows();

        const { message, results } = response;
        if (!results?.length) {
          throw new Error(`No tests were created: ${message}`);
        }

        const uploadId = results[0].test_upload_id as string;
        const consoleUrl = getConsoleUrl(apiUrl, uploadId, results[0].id);
        const tests = results.map((r) => ({
          fileName: r.test_file_name,
          flowName:
            testMetadataMap[r.test_file_name]?.flowName ||
            path.parse(r.test_file_name).name,
          tags: testMetadataMap[r.test_file_name]?.tags ?? [],
          status: r.status,
        }));

        if (!args.wait) {
          return jsonResult({ uploadId, consoleUrl, status: 'PENDING', tests, message });
        }

        // Bounded poll. The run continues in the cloud regardless of timeout —
        // the caller can resume with dcd_get_status using the returned uploadId.
        const deadline =
          Date.now() + (args.waitTimeoutSeconds ?? 600) * 1000;
        let pollAuth = auth;
        for (;;) {
          // A wait of up to an hour can outlast a `dcd login` access token.
          pollAuth = await refreshAuth(pollAuth);
          const status = await ApiGateway.getUploadStatus(apiUrl, pollAuth, {
            uploadId,
          });
          if (TERMINAL_STATUSES.has(status.status)) {
            return jsonResult({ uploadId, consoleUrl, status: status.status, tests: status.tests });
          }
          if (Date.now() + POLL_INTERVAL_MS >= deadline) {
            return jsonResult({
              uploadId,
              consoleUrl,
              status: status.status,
              timedOut: true,
              tests: status.tests,
              message: `Still running after ${args.waitTimeoutSeconds ?? 600}s; poll dcd_get_status with uploadId ${uploadId}.`,
            });
          }
          await sleep(POLL_INTERVAL_MS);
        }
      }),
  );
}
