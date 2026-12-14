/**
 * `dcd_run_cloud_test` with `framework: "e2e"`: submit an e2e
 * (https://github.com/e2e-inc/e2e) project's tests. The planning and the
 * submit are the ones `dcd cloud --framework e2e` uses
 * (`services/e2e/run.ts`); this is the tool's own way in and out of them.
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { ApiGateway } from '../../gateways/api-gateway.js';
import { uploadBinary, verifyAppZip } from '../../methods.js';
import { DeviceValidationService } from '../../services/device-validation.service.js';
import { e2eEntryName } from '../../services/e2e/discovery.js';
import {
  e2eTestMetadata,
  planE2eRun,
  submitE2eRun,
} from '../../services/e2e/run.js';
import { platformFromAppFile } from '../../services/notices.service.js';
import type { EncryptionTelemetry } from '../../services/telemetry.service.js';
import { refreshAuth } from '../../utils/auth.js';
import { getCliVersion } from '../../utils/cli.js';
import { fetchCompatibilityData } from '../../utils/compatibility.js';
import { checkKekForEncryption, resolveEncryption } from '../../utils/envelope.js';
import { getConsoleUrl } from '../../utils/styling.js';
import { getContext, logStderr } from '../context.js';
import { jsonResult } from '../helpers.js';
import { hostEnvPairs } from '../host-env.js';

const SUPPORTED_APP_EXTENSIONS = ['.apk', '.app', '.zip'];
const POLL_INTERVAL_MS = 10_000;
const TERMINAL_STATUSES = new Set(['PASSED', 'FAILED', 'CANCELLED', 'ERROR']);

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The tool's inputs an e2e run reads. */
export interface E2eToolArgs {
  androidApiLevel?: string;
  androidDevice?: string;
  appBinaryId?: string;
  appFile?: string;
  configFile?: string;
  dryRun?: boolean;
  env?: string[];
  envFromHost?: string[];
  excludeFlows?: string[];
  excludeTags?: string[];
  /** The project's folder, or a test file or folder inside it. */
  flowFile: string;
  googlePlay?: boolean;
  ignoreShaCheck?: boolean;
  includeTags?: string[];
  iosDevice?: string;
  iosVersion?: string;
  maestroVersion?: string;
  name?: string;
  priority?: 'high' | 'low' | 'normal';
  retry?: number;
  runnerType?: string;
  target?: string;
  wait?: boolean;
  waitTimeoutSeconds?: number;
}

function platformOf(args: E2eToolArgs): 'android' | 'ios' | undefined {
  const fromFile = args.appBinaryId
    ? undefined
    : platformFromAppFile(args.appFile);
  if (fromFile === 'android' || fromFile === 'ios') return fromFile;
  const ios = Boolean(args.iosDevice || args.iosVersion);
  const android = Boolean(
    args.androidDevice || args.androidApiLevel || args.googlePlay,
  );
  if (ios === android) return undefined;
  return ios ? 'ios' : 'android';
}

export async function runE2eCloudTool(
  args: E2eToolArgs,
  telemetryExtra: Record<string, unknown>,
): Promise<CallToolResult> {
  const maestroOnly = [
    args.maestroVersion !== undefined && 'maestroVersion',
    args.configFile !== undefined && 'configFile',
    (args.excludeFlows?.length ?? 0) > 0 && 'excludeFlows',
  ].filter(Boolean);
  if (maestroOnly.length > 0) {
    throw new Error(
      `${maestroOnly.join(', ')} ${maestroOnly.length === 1 ? 'applies' : 'apply'} to Maestro runs and cannot be used with framework "e2e".`,
    );
  }

  // Read before anything is sent: a name that may not be passed on, or is not
  // set, fails the call here.
  const env = [...(args.env ?? []), ...hostEnvPairs(args.envFromHost)];

  const { apiUrl, auth } = await getContext();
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

  const plan = await planE2eRun({
    compatibility: compatibilityData,
    env,
    excludeTags: args.excludeTags,
    includeTags: args.includeTags,
    platform: platformOf(args),
    projectPath: args.flowFile,
    target: args.target,
  });
  const testMetadata = e2eTestMetadata(plan.entries);

  if (args.dryRun) {
    return jsonResult({
      dryRun: true,
      framework: 'e2e',
      target: plan.target,
      versions: plan.versions,
      tests: plan.entries.map((entry) => ({
        name: e2eEntryName(entry),
        file: entry.file,
        line: entry.line,
        tags: entry.tags,
        serial: entry.serial,
      })),
      upload: {
        bytes: plan.zip.length,
        files: plan.files.files.map((file) => file.path),
        leftOut: plan.files.leftOut,
      },
    });
  }

  // Client-side envelope encryption (binary, project, env), always on, as in
  // `dcd cloud`.
  const encryption = await checkKekForEncryption(resolveEncryption(), apiUrl);
  const encrypt = encryption.enabled;
  if (encryption.notice) logStderr(encryption.notice);
  const encryptTelemetry: EncryptionTelemetry = {
    binary: false,
    env: false,
    flow: false,
    source: encryption.source,
  };
  telemetryExtra.encrypt = encryptTelemetry;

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

  const { message, results } = await submitE2eRun({
    auth,
    onAttempt(attempt) {
      telemetryExtra.submitAttempts = attempt;
    },
    onRetry: ({ attempt, attempts, delayMs, reason }) =>
      logStderr(
        `Could not confirm the test submission (${reason}); sending it again in ${delayMs / 1000}s (attempt ${attempt}/${attempts}). It will not run twice.`,
      ),
    plan,
    run: {
      androidApiLevel: args.androidApiLevel,
      androidDevice: args.androidDevice,
      apiUrl,
      appBinaryId,
      cliVersion: getCliVersion(),
      encrypt,
      env,
      googlePlay: Boolean(args.googlePlay),
      iOSDevice: args.iosDevice,
      iOSVersion: args.iosVersion,
      name: args.name,
      priority: args.priority,
      retry: args.retry,
      runnerType: args.runnerType ?? 'default',
    },
  });
  encryptTelemetry.flow = encrypt;
  encryptTelemetry.env = encrypt && env.length > 0;

  if (!results?.length) {
    throw new Error(`No tests were created: ${message}`);
  }

  const uploadId = results[0].test_upload_id as string;
  const consoleUrl = getConsoleUrl(apiUrl, uploadId, results[0].id);
  const tests = results.map((r) => ({
    fileName: r.test_file_name,
    flowName: testMetadata[r.test_file_name]?.flowName || r.test_file_name,
    tags: testMetadata[r.test_file_name]?.tags ?? [],
    status: r.status,
  }));

  if (!args.wait) {
    return jsonResult({
      uploadId,
      consoleUrl,
      framework: 'e2e',
      status: 'PENDING',
      tests,
      message,
    });
  }

  // Bounded poll. The run continues in the cloud regardless of timeout: the
  // caller can resume with dcd_get_status using the returned uploadId.
  const deadline = Date.now() + (args.waitTimeoutSeconds ?? 600) * 1000;
  let pollAuth = auth;
  for (;;) {
    // A wait of up to an hour can outlast a `dcd login` access token.
    pollAuth = await refreshAuth(pollAuth);
    const status = await ApiGateway.getUploadStatus(apiUrl, pollAuth, {
      uploadId,
    });
    if (TERMINAL_STATUSES.has(status.status)) {
      return jsonResult({
        uploadId,
        consoleUrl,
        framework: 'e2e',
        status: status.status,
        tests: status.tests,
      });
    }

    if (Date.now() + POLL_INTERVAL_MS >= deadline) {
      return jsonResult({
        uploadId,
        consoleUrl,
        framework: 'e2e',
        status: status.status,
        timedOut: true,
        tests: status.tests,
        message: `Still running after ${args.waitTimeoutSeconds ?? 600}s; poll dcd_get_status with uploadId ${uploadId}.`,
      });
    }

    await sleep(POLL_INTERVAL_MS);
  }
}
