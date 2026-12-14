/**
 * `dcd cloud --framework e2e`: run an e2e (https://github.com/e2e-inc/e2e)
 * project's tests on DeviceCloud.
 *
 * `cloud.ts` parses the flags, signs in, reads what the API supports and finds
 * the app, as for any run, then hands over to `runE2eCloud` at the point where
 * a Maestro run starts reading flows. Everything after that point is here, so
 * the Maestro path has no e2e in it. The steps after the submit (the created
 * tests, `--async`, the results poll, downloads, `--json`) follow the Maestro
 * run's, one for one, so the two behave alike in a terminal and in CI.
 */
import { flags as allFlags } from '../constants.js';
import { uploadBinary, verifyAppZip, writeJSONFile } from '../methods.js';
import { DeviceValidationService } from '../services/device-validation.service.js';
import { e2eEntryName } from '../services/e2e/discovery.js';
import { formatBytes } from '../services/e2e/package.js';
import {
  e2eTestMetadata,
  planE2eRun,
  submitE2eRun,
} from '../services/e2e/run.js';
import {
  type Notice,
  platformFromAppFile,
  renderNotices,
} from '../services/notices.service.js';
import { ReportDownloadService } from '../services/report-download.service.js';
import {
  deviceFromResultRow,
  ResultsPollingService,
  RunFailedError,
} from '../services/results-polling.service.js';
import { telemetry } from '../services/telemetry.service.js';
import type { AuthContext } from '../types/domain/auth.types.js';
import type { CiContext } from '../utils/ci.js';
import { CliError, logger } from '../utils/cli.js';
import type { CompatibilityData } from '../utils/compatibility.js';
import { optionsSummaryFields } from '../utils/options-summary.js';
import {
  colors,
  formatId,
  formatUrl,
  getConsoleUrl,
} from '../utils/styling.js';
import { type Field, ui } from '../utils/ui.js';

/** The flags of a Maestro run that mean nothing for an e2e project. */
export interface MaestroOnlyFlags {
  allurePath?: string;
  configFile?: string;
  deviceMatrixCells: number;
  excludeFlows: string[];
  htmlPath?: string;
  maestroChromeOnboarding: boolean;
  maestroVersion?: string;
  moropoApiKey?: string;
  report?: string;
}

/**
 * Refuse the flags an e2e run cannot honour. Refused, not ignored: a flag
 * that silently did nothing would let a run pass for the wrong reason.
 */
export function refuseMaestroOnlyFlags(flags: MaestroOnlyFlags): void {
  const given = [
    flags.maestroVersion && '--maestro-version',
    flags.configFile && '--config',
    flags.excludeFlows.length > 0 && '--exclude-flows',
    flags.deviceMatrixCells > 0 &&
      '--ios-device-matrix/--android-device-matrix',
    flags.maestroChromeOnboarding && '--maestro-chrome-onboarding',
    flags.moropoApiKey && '--moropo-v1-api-key',
    flags.allurePath && '--allure-path',
    flags.htmlPath && '--html-path',
  ].filter((flag): flag is string => Boolean(flag));
  if (given.length > 0) {
    throw new CliError(
      `${given.join(', ')} ${given.length === 1 ? 'applies' : 'apply'} to Maestro runs and cannot be used with --framework e2e.`,
    );
  }

  if (flags.report && flags.report !== 'junit') {
    throw new CliError(
      `--report ${flags.report} is not available with --framework e2e. Use --report junit.`,
    );
  }
}

export interface E2eCloudRun {
  /** The parsed flags as citty gives them, for the options summary. */
  args: Record<string, unknown>;
  apiUrl: string;
  auth: AuthContext;
  cliVersion: string;
  compatibilityData: CompatibilityData;
  ciContext: CiContext;
  /** Whether uploads are sealed, as already decided for this run. */
  encrypt: boolean;

  /** The project's folder, or a test file or folder inside it. */
  projectPath: string;
  target?: string;
  includeTags: string[];
  excludeTags: string[];

  /** The local app file, already downloaded and unpacked when it was a URL. */
  appFile?: string;
  appBinaryId?: string;
  ignoreShaCheck: boolean;

  androidApiLevel?: string;
  androidDevice?: string;
  androidNoSnapshot: boolean;
  googlePlay: boolean;
  iOSDevice?: string;
  iOSVersion?: string;

  cancelPrevious: boolean;
  deviceLocale?: string;
  disableAnimations?: boolean;
  env: string[];
  /** `gh_*` pairs from the CI flags, then `-m` pairs. */
  metadata: string[];
  name?: string;
  orientation?: string;
  priority: 'high' | 'low' | 'normal';
  renderEngine?: string;
  report?: string;
  retry?: number;
  runnerType: string;
  showCrosshairs: boolean;

  async: boolean;
  artifactsPath?: string;
  debug: boolean;
  downloadArtifacts?: 'ALL' | 'FAILED';
  dryRun: boolean;
  json: boolean;
  jsonFile: boolean;
  jsonFileName?: string;
  junitPath?: string;
  quiet: boolean;

  /** Progress, silent under `--json`. */
  out: (message: string) => void;
  warnOut: (message: string) => void;
  /** Hands the `--json` result back: `cloud.ts` prints it on its way out. */
  setOutput: (output: unknown) => void;
}

const APP_EXTENSIONS = ['.apk', '.app', '.zip', '.tar.gz'];

/**
 * A notice about Maestro versions says nothing to an e2e run, and one aimed
 * at runs that pass no `--maestro-version` would match every e2e run.
 */
const aboutMaestro = (notice: Notice): boolean =>
  Boolean(notice.match?.rules?.some((rule) => /maestro/i.test(rule.field)));

/** The platform the run is for, from the app file or else the device flags. */
function runPlatform(run: E2eCloudRun): 'android' | 'ios' | undefined {
  const fromFile = platformFromAppFile(run.appFile);
  if (fromFile === 'android' || fromFile === 'ios') return fromFile;
  const ios = Boolean(run.iOSDevice || run.iOSVersion);
  const android = Boolean(
    run.androidDevice || run.androidApiLevel || run.googlePlay,
  );
  if (ios === android) return undefined;
  return ios ? 'ios' : 'android';
}

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

export async function runE2eCloud(run: E2eCloudRun): Promise<void> {
  const { apiUrl, auth, debug, json, out, warnOut } = run;
  const deviceValidationService = new DeviceValidationService();
  const reportDownloadService = new ReportDownloadService();
  const resultsPollingService = new ResultsPollingService();

  out(
    ui.note(
      '--framework e2e is experimental: its flags, output and limits may change.',
    ),
  );

  if (!run.appBinaryId) {
    if (!run.appFile) {
      throw new CliError(
        'You must provide the app to test: an app file, or --app-binary-id',
      );
    }

    if (!APP_EXTENSIONS.some((ext) => run.appFile!.endsWith(ext))) {
      throw new CliError(
        'App file must be a .apk for Android, .app/.zip for iOS, or .tar.gz (Expo iOS build)',
      );
    }
  }

  const platform = runPlatform(run);

  const visibleNotices = renderNotices(
    run.compatibilityData.notices?.filter((notice) => !aboutMaestro(notice)),
    {
      android_api_level: run.androidApiLevel,
      android_device: run.androidDevice,
      ci_provider: run.ciContext.provider,
      ci_wrapper_version: run.ciContext.wrapperVersion,
      cli_version: run.cliVersion,
      framework: 'e2e',
      ios_device: run.iOSDevice,
      ios_version: run.iOSVersion,
      platform,
      report: run.report,
      runner_type: run.runnerType,
    },
    { out },
  );
  // --json suppresses the rendered lines, so the payload carries them instead.
  const noticesForJson = visibleNotices.map((n) => ({
    slug: n.slug,
    level: n.level,
    title: n.title,
    body: n.body,
    learnMoreUrl: n.learnMoreUrl,
  }));

  // After the notices, so one aimed at a removed device shows before the
  // rejection it explains.
  deviceValidationService.validateiOSDevice(
    run.iOSVersion,
    run.iOSDevice,
    run.compatibilityData,
    { debug, logger: out },
  );
  deviceValidationService.validateAndroidDevice(
    run.androidApiLevel,
    run.androidDevice,
    run.googlePlay,
    run.compatibilityData,
    { debug, logger: out },
  );

  const plan = await planE2eRun({
    compatibility: run.compatibilityData,
    env: run.env,
    excludeTags: run.excludeTags,
    includeTags: run.includeTags,
    platform,
    projectPath: run.projectPath,
    target: run.target,
  });
  const { entries, files, project, target, versions, zip } = plan;

  if (debug) {
    out(`[DEBUG] e2e project: ${project.root} (${project.config})`);
    out(
      `[DEBUG] e2e ${versions.e2e}, @e2e-dev/mobile ${versions.mobile}, agent-device ${versions.agentDevice}`,
    );
    out(`[DEBUG] Target: ${target}; tests: ${entries.length}`);
    out(
      `[DEBUG] Upload: ${files.files.length} files from ${files.from}, ${zip.length} bytes zipped`,
    );
  }

  // The list names targets, not their platforms, so this is a guess from the
  // name: said, never refused.
  const other = platform === 'android' ? 'ios' : 'android';
  if (
    platform &&
    target.toLowerCase().includes(other) &&
    !target.toLowerCase().includes(platform)
  ) {
    warnOut(
      `The target "${target}" is named after ${other === 'ios' ? 'iOS' : 'Android'}, and this run is on ${platform === 'ios' ? 'iOS' : 'Android'}. Pass --target <name> if another target is meant.`,
    );
  }

  if (run.appFile?.endsWith('.zip') && !run.appBinaryId) {
    if (debug) out(`[DEBUG] Verifying iOS app zip file: ${run.appFile}`);
    await verifyAppZip(run.appFile);
  }

  // Credentials are left out and --env values masked (options-summary.ts).
  const optionRows = optionsSummaryFields({
    args: run.args,
    canonicalKeys: new Set(Object.keys(allFlags)),
    repeatable: {
      env: run.env,
      'exclude-tags': run.excludeTags,
      'include-tags': run.includeTags,
      metadata: run.metadata,
    },
  });

  const secrets = files.leftOut.filter((f) => f.why === 'may hold secrets');
  const links = files.leftOut.filter((f) => f.why === 'link');
  const submitRows: string[] = ui.fields([
    [
      'project',
      colors.highlight(
        project.selector
          ? `${project.root} (${project.selector})`
          : project.root,
      ),
    ],
    ['app', colors.highlight(run.appBinaryId || run.appFile || '')],
    ['target', colors.highlight(target)],
    [
      'e2e',
      colors.highlight(
        `${versions.e2e} (@e2e-dev/mobile ${versions.mobile}, agent-device ${versions.agentDevice})`,
      ),
    ],
    [
      'tests',
      colors.highlight(
        `${entries.length}` +
          (plan.skipped > 0 ? `, and ${plan.skipped} the project skips` : ''),
      ),
    ],
    [
      'upload',
      colors.highlight(
        `${plural(files.files.length, 'file')}, ${formatBytes(zip.length)} zipped`,
      ),
    ],
  ]);
  if (secrets.length > 0 || links.length > 0) {
    submitRows.push(
      ui.note(
        `Not uploaded: ${[
          secrets.length > 0 &&
            `${plural(secrets.length, 'file')} that may hold secrets (${secrets
              .slice(0, 3)
              .map((f) => f.path)
              .join(', ')}${secrets.length > 3 ? ', …' : ''})`,
          links.length > 0 && plural(links.length, 'link'),
        ]
          .filter(Boolean)
          .join(' and ')}. Pass what a test needs with -e. --dry-run lists every file.`,
      ),
    );
  }

  if (optionRows.length > 0) {
    submitRows.push('', colors.bold('Options'));
    submitRows.push(
      ...ui.fields(
        optionRows.map(
          ([key, value]) => [key, colors.highlight(value)] as Field,
        ),
      ),
    );
  }

  out(ui.section('Submitting new job'));
  out(ui.branch(submitRows));

  if (run.dryRun) {
    out(
      ui.warn(
        `${colors.bold('Dry run mode')} ${colors.dim('— no tests were actually triggered')}`,
      ),
    );
    out(ui.section('The following tests would have been run'));
    out(
      ui.branch(
        entries.map(
          (entry) =>
            e2eEntryName(entry) +
            (entry.serial
              ? colors.dim(
                  ` (serial group of ${entry.ids.length}, one device)`,
                )
              : ''),
        ),
      ),
    );
    out(ui.section('The following files would have been uploaded'));
    out(
      ui.branch(
        files.files.map(
          (file) => `${file.path} ${colors.dim(formatBytes(file.bytes))}`,
        ),
      ),
    );
    if (files.leftOut.length > 0) {
      out(ui.section('Left out of the upload'));
      out(
        ui.branch(
          files.leftOut.map((file) => `${file.path} ${colors.dim(file.why)}`),
        ),
      );
    }

    return;
  }

  let binaryId = run.appBinaryId;
  if (!binaryId) {
    if (debug) out(`[DEBUG] Uploading binary file: ${run.appFile}`);
    binaryId = await uploadBinary({
      auth,
      apiUrl,
      debug,
      encrypt: run.encrypt,
      filePath: run.appFile as string,
      ignoreShaCheck: run.ignoreShaCheck,
      log: !json,
    });
    telemetry.recordEncryption({ binary: run.encrypt });
    if (debug) out(`[DEBUG] Binary uploaded with ID: ${binaryId}`);
  }

  const response = await submitE2eRun({
    auth,
    debug,
    // Recorded before each attempt, so `command failed` carries it too.
    onAttempt: (attempt) => telemetry.recordSubmitAttempts(attempt),
    onRetry: ({ attempt, attempts, delayMs, reason }) =>
      warnOut(
        `Could not confirm the test submission (${reason}); sending it again in ${delayMs / 1000}s (attempt ${attempt}/${attempts}). It will not run twice.`,
      ),
    onUploaded: ({ bytes, id }) => {
      if (debug) out(`[DEBUG] Project uploaded (id=${id}, ${bytes} bytes)`);
    },
    plan,
    run: {
      androidApiLevel: run.androidApiLevel,
      androidDevice: run.androidDevice,
      androidNoSnapshot: run.androidNoSnapshot,
      apiUrl,
      appBinaryId: binaryId,
      cancelPrevious: run.cancelPrevious,
      cliVersion: run.cliVersion,
      deviceLocale: run.deviceLocale,
      disableAnimations: run.disableAnimations,
      encrypt: run.encrypt,
      env: run.env,
      googlePlay: run.googlePlay,
      iOSDevice: run.iOSDevice,
      iOSVersion: run.iOSVersion,
      metadata: run.metadata,
      name: run.name,
      orientation: run.orientation,
      priority: run.priority,
      renderEngine: run.renderEngine,
      report: run.report,
      retry: run.retry,
      runnerType: run.runnerType,
      showCrosshairs: run.showCrosshairs,
    },
  });
  telemetry.recordEncryption({
    env: run.encrypt && run.env.length > 0,
    flow: run.encrypt,
  });

  const { message, results } = response;
  if (debug) {
    out(`[DEBUG] e2e submission response received`);
    out(`[DEBUG] Message: ${message}`);
    out(`[DEBUG] Results count: ${results?.length || 0}`);
  }

  if (!results?.length) {
    throw new CliError('No tests created: ' + message);
  }

  out(
    message
      ? `${ui.success('Submitted')} ${colors.dim(message)}`
      : ui.success('Submitted'),
  );

  const uploadId = results[0].test_upload_id as string;
  const testMetadata = e2eTestMetadata(entries);
  const url = getConsoleUrl(apiUrl, uploadId, results[0].id);

  out(
    ui.section(
      `Created ${results.length} test${results.length === 1 ? '' : 's'}`,
    ),
  );
  out(
    ui.branch([
      ...results
        .map((r) => r.test_file_name)
        .sort((a, b) => a.localeCompare(b)),
      ...ui.fields([
        ['results', formatUrl(url)],
        ['upload id', formatId(uploadId)],
        ['poll status', colors.info(`dcd status --upload-id ${uploadId}`)],
      ]),
    ]),
  );

  const writeJsonFile = (jsonOutput: unknown) => {
    if (!run.jsonFile) return;
    writeJSONFile(run.jsonFileName || `${uploadId}_dcd.json`, jsonOutput, {
      log: out,
      warn: warnOut,
    });
  };

  if (run.async) {
    if (debug) out(`[DEBUG] Async flag is set, not waiting for results`);
    const jsonOutput = {
      consoleUrl: url,
      framework: 'e2e',
      notices: noticesForJson,
      status: 'PENDING',
      tests: results.map((r) => ({
        device: deviceFromResultRow(r),
        fileName: r.test_file_name,
        flowName:
          testMetadata[r.test_file_name]?.flowName || r.test_file_name,
        name: r.test_file_name,
        status: r.status,
        tags: testMetadata[r.test_file_name]?.tags || [],
      })),
      uploadId,
    };
    writeJsonFile(jsonOutput);
    if (json) {
      logger.json(jsonOutput);
      return;
    }

    out(ui.info('Not waiting for results as async flag is set to true'));
    return;
  }

  const download = async () => {
    if (run.downloadArtifacts) {
      await reportDownloadService.downloadArtifacts({
        auth,
        apiUrl,
        artifactsPath: run.artifactsPath,
        debug,
        downloadType: run.downloadArtifacts,
        logger: out,
        uploadId,
        warnLogger: warnOut,
      });
    }

    if (run.report === 'junit') {
      await reportDownloadService.downloadReports({
        auth,
        apiUrl,
        debug,
        junitPath: run.junitPath,
        logger: out,
        reportType: 'junit',
        uploadId,
        warnLogger: warnOut,
      });
    }
  };

  const pollingResult = await resultsPollingService
    .pollUntilComplete(
      {
        auth,
        apiUrl,
        consoleUrl: url,
        debug,
        json,
        logger: out,
        quiet: run.quiet,
        uploadId,
      },
      testMetadata,
    )
    .catch(async (error: Error) => {
      if (!(error instanceof RunFailedError)) throw error;
      const jsonOutput = { ...error.result, framework: 'e2e' };
      writeJsonFile(jsonOutput);
      if (json) run.setOutput(jsonOutput);
      // A download failure must not mask the run-failed signal (it would
      // flip exit code 2 → 1 and drop the JSON output).
      try {
        await download();
      } catch (downloadError) {
        warnOut(
          `Failed to download artifacts/reports for the failed run: ${
            downloadError instanceof Error
              ? downloadError.message
              : String(downloadError)
          }`,
        );
      }

      // `cloud.ts` turns this into the run-failed exit code.
      throw new Error('RUN_FAILED');
    });

  await download();

  const jsonOutput = {
    ...pollingResult,
    framework: 'e2e',
    notices: noticesForJson,
  };
  writeJsonFile(jsonOutput);
  if (json) run.setOutput(jsonOutput);
}
