import { defineCommand } from 'citty';
import { existsSync } from 'node:fs';
import * as path from 'node:path';

import {
  FRAMEWORK_OPTIONS,
  RETIRED_RUNNER_TYPES,
  RUNNER_TYPE_OPTIONS,
} from '../config/flags/execution.flags.js';
import { flags as allFlags } from '../constants.js';
import { ApiError, ApiGateway } from '../gateways/api-gateway.js';
import {
  uploadBinary,
  uploadFlowZip,
  verifyAppZip,
  writeJSONFile,
} from '../methods.js';
import { DeviceValidationService } from '../services/device-validation.service.js';
import { countExtendedRuntimeFlows, plan } from '../services/execution-plan.service.js';
import {
  isSubmitEndpointMissing,
  submitWithRetry,
} from '../services/flow-submit.service.js';
import {
  buildTestMetadataMap,
  computeCommonRoot,
} from '../services/flow-paths.js';
import { MoropoService } from '../services/moropo.service.js';
import { ReportDownloadService } from '../services/report-download.service.js';
import {
  deviceFromResultRow,
  ResultsPollingService,
  RunFailedError,
} from '../services/results-polling.service.js';
import { telemetry } from '../services/telemetry.service.js';
import { TestSubmissionService } from '../services/test-submission.service.js';
import { VersionService } from '../services/version.service.js';
import { isIosMatrixConfig } from '../types/domain/device.types.js';
import { refreshAuth, resolveAuth } from '../utils/auth.js';
import {
  assertMatrixSupported,
  matrixIsIos,
  parseDeviceMatrix,
} from '../utils/device-matrix.js';
import { checkKekForEncryption, resolveEncryption } from '../utils/envelope.js';
import { detectCiContext, isCI } from '../utils/ci.js';
import {
  CliError,
  coerceArray,
  collectRepeatedFlag,
  getCliVersion,
  getUpgradeCommand,
  logger,
  parseIntFlag,
  validateEnum,
} from '../utils/cli.js';
import {
  CompatibilityData,
  fetchCompatibilityData,
} from '../utils/compatibility.js';
import { platformFromAppFile, renderNotices } from '../services/notices.service.js';
import { resolveApiUrl } from '../utils/config-store.js';
import { downloadExpoUrl, extractTarGz, findAppBundle, isUrl } from '../utils/expo.js';
import { optionsSummaryFields } from '../utils/options-summary.js';
import {
  colors,
  formatId,
  formatUrl,
  getConsoleUrl,
} from '../utils/styling.js';
import { type Field, ui } from '../utils/ui.js';
import { refuseMaestroOnlyFlags, runE2eCloud } from './cloud-e2e.js';

// Suppress punycode deprecation warning (caused by whatwg, supabase dependency).
// Every other warning must still reach the user — removeAllListeners drops
// Node's default printer, so re-emit manually.
process.removeAllListeners('warning');
process.on('warning', (warning) => {
  if (
    warning.name === 'DeprecationWarning' &&
    warning.message.includes('punycode')
  ) {
    return;
  }
  console.warn(warning.stack ?? `${warning.name}: ${warning.message}`);
});

const DOWNLOAD_OPTIONS = ['ALL', 'FAILED'] as const;
const REPORT_OPTIONS = ['allure', 'html', 'html-detailed', 'junit'] as const;
const ORIENTATION_OPTIONS = ['0', '90'] as const;
const PRIORITY_OPTIONS = ['low', 'normal', 'high'] as const;
const RENDER_ENGINE_OPTIONS = ['lavapipe', 'swiftshader'] as const;

/**
 * Primary CLI command for executing tests on DeviceCloud.
 * Orchestrates the complete test workflow:
 * - Binary upload with SHA deduplication
 * - Flow file analysis and dependency resolution
 * - Device compatibility validation
 * - Test submission with parallel execution
 * - Real-time result polling with 10-second intervals
 * - Artifact download (reports, videos, logs)
 *
 * Replaces `maestro cloud` with DeviceCloud-specific functionality.
 */
export const cloudCommand = defineCommand({
  meta: {
    name: 'cloud',
    description:
      'Test a Flow or set of Flows on devicecloud.dev (https://devicecloud.dev). Provide your application file and a folder with Maestro flows to run them in parallel on multiple devices. The command will block until all analyses have completed.',
  },
  args: {
    ...allFlags,
    firstFile: {
      type: 'positional',
      required: false,
      description:
        'The binary file of the app to run your flow against, e.g. test.apk for android or test.app/.zip for ios',
    },
    secondFile: {
      type: 'positional',
      required: false,
      description: 'The flow file to run against the app, e.g. test.yaml',
    },
  },
  async run({ args, rawArgs }) {
    const cliVersion = getCliVersion();
    const deviceValidationService = new DeviceValidationService();
    const moropoService = new MoropoService();
    const reportDownloadService = new ReportDownloadService();
    const resultsPollingService = new ResultsPollingService();
    const testSubmissionService = new TestSubmissionService();
    const versionService = new VersionService();

    const versionCheck = async () => {
      const result = await versionService.checkLatestCliVersion(cliVersion);
      if (
        result.ok &&
        result.version &&
        versionService.isOutdated(cliVersion, result.version)
      ) {
        out(ui.warn(colors.bold('Update available')));
        out(
          ui.branch([
            `A new version of the DeviceCloud CLI is available: ${colors.highlight(result.version)}`,
            `${colors.dim('Run:')} ${colors.info(getUpgradeCommand())}`,
          ]),
        );
      }
    };

    let output: unknown = null;
    let debugFlag = false;
    let jsonFile = false;
    let caughtError: unknown = null;
    const tempFiles: string[] = [];
    // json is captured early so the progress-suppressor works if we fail before destructuring.
    const jsonFlag = Boolean(args.json);
    // Chatty progress logs are suppressed when --json is active so stdout stays parseable.
    const out = (m: string) => {
      if (!jsonFlag) logger.log(m);
    };
    const warnOut = (m: string) => {
      if (!jsonFlag) logger.warn(m);
    };
    try {
      const apiKeyFlag = args['api-key'] as string | undefined;
      const apiUrl = resolveApiUrl(args['api-url'] as string | undefined);
      const appBinaryId = args['app-binary-id'] as string | undefined;
      const appFile = args['app-file'] as string | undefined;
      const appUrl = args['app-url'] as string | undefined;
      const artifactsPath = args['artifacts-path'] as string | undefined;
      const junitPath = args['junit-path'] as string | undefined;
      const allurePath = args['allure-path'] as string | undefined;
      const htmlPath = args['html-path'] as string | undefined;
      const async = Boolean(args.async);
      const configFile = args.config as string | undefined;
      const debug = Boolean(args.debug);
      const deviceLocale = args['device-locale'] as string | undefined;
      const downloadArtifacts = validateEnum(
        args['download-artifacts'] as string | undefined,
        DOWNLOAD_OPTIONS,
        'download-artifacts',
      );
      const dryRun = Boolean(args['dry-run']);
      // Repeatable flags are collected from rawArgs: citty/parseArgs only keeps
      // the last occurrence, so reading args.* directly drops earlier values.
      const env = coerceArray(
        collectRepeatedFlag(rawArgs, ['--env', '-e']),
        false,
      );
      const excludeFlows = coerceArray(
        collectRepeatedFlag(rawArgs, ['--exclude-flows']),
      );
      const excludeTags = coerceArray(
        collectRepeatedFlag(rawArgs, ['--exclude-tags']),
      );
      let flows = args.flows as string | undefined;
      const cancelPrevious = Boolean(args['cancel-previous']);
      const googlePlay = Boolean(args['google-play']);
      const ignoreShaCheck = Boolean(args['ignore-sha-check']);
      // Client-side envelope encryption of every sensitive artifact: the
      // binary (#1138), the flow zip (#1151), and env vars (#1152). Always
      // on; read only so --no-encrypt can be reported as ignored.
      const encryptFlag = args.encrypt as boolean | undefined;
      const includeTags = coerceArray(
        collectRepeatedFlag(rawArgs, ['--include-tags']),
      );
      // Devices and OS versions are checked against the API's live
      // compatibility data further down (DeviceValidationService), not the
      // CLI's enums, which only feed --help: a device the API adds must not
      // need a CLI release, and one it drops must fail with the API's list.
      const iOSDevice = (args['ios-device'] as string | undefined) || undefined;
      const iOSVersion = (args['ios-version'] as string | undefined) || undefined;
      const androidApiLevel =
        (args['android-api-level'] as string | undefined) || undefined;
      const androidDevice =
        (args['android-device'] as string | undefined) || undefined;
      const androidNoSnapshot = Boolean(args['android-no-snapshot']);
      // Repeatable device-matrix flags: one validated cell each, no cross-product.
      const iosMatrixFlags = collectRepeatedFlag(rawArgs, ['--ios-device-matrix']);
      const androidMatrixFlags = collectRepeatedFlag(rawArgs, ['--android-device-matrix']);
      const deviceMatrix = parseDeviceMatrix(iosMatrixFlags, androidMatrixFlags);
      const json = Boolean(args.json);
      const jsonFileFlag = Boolean(args['json-file']);
      const jsonFileName = args['json-file-name'] as string | undefined;
      const maestroVersion = args['maestro-version'] as string | undefined;
      const metadata = coerceArray(
        collectRepeatedFlag(rawArgs, ['--metadata', '-m']),
        false,
      );
      const moropoApiKey = args['moropo-v1-api-key'] as string | undefined;
      const name = args.name as string | undefined;
      const orientation = validateEnum(
        args.orientation as string | undefined,
        ORIENTATION_OPTIONS,
        'orientation',
      );
      const priority =
        validateEnum(
          args.priority as string | undefined,
          PRIORITY_OPTIONS,
          'priority',
        ) ?? 'normal';
      let quiet = Boolean(args.quiet);
      const report = validateEnum(
        args.report as string | undefined,
        REPORT_OPTIONS,
        'report',
      );
      let retry = parseIntFlag(args.retry as string | undefined, 'retry');
      const runnerType =
        validateEnum(
          args['runner-type'] as string | undefined,
          RUNNER_TYPE_OPTIONS,
          'runner-type',
          // gpu1 still validates so old scripts keep working; the API runs it
          // on cpu1.
          RETIRED_RUNNER_TYPES,
        ) ?? 'default';
      const renderEngine = validateEnum(
        args['render-engine'] as string | undefined,
        RENDER_ENGINE_OPTIONS,
        'render-engine',
      );
      const showCrosshairs = Boolean(args['show-crosshairs']);
      const maestroChromeOnboarding = Boolean(args['maestro-chrome-onboarding']);
      // Left undefined when not passed, so config.yaml's per-platform value
      // applies; --no-disable-animations is an explicit false that beats it.
      const disableAnimations = args['disable-animations'] as boolean | undefined;
      const ghBranch = args.branch as string | undefined;
      const ghCommitSha = args['commit-sha'] as string | undefined;
      const ghRepoName = args['repo-name'] as string | undefined;
      const ghPrNumber = args['pr-number'] as string | undefined;
      const ghPrUrl = args['pr-url'] as string | undefined;
      // Maestro unless --framework says otherwise. Everything e2e is behind
      // `framework === 'e2e'`, so a Maestro run takes the path it always has.
      const framework = validateEnum(
        args.framework as string | undefined,
        FRAMEWORK_OPTIONS,
        'framework',
      );
      const e2eTarget = (args.target as string | undefined) || undefined;

      debugFlag = debug;
      jsonFile = jsonFileFlag;

      out(colors.dim(`dcd v${cliVersion}`));

      if (debug) {
        out('[DEBUG] Starting command execution with debug logging enabled');
        out(`[DEBUG] Node version: ${process.versions.node}`);
        out(`[DEBUG] OS: ${process.platform} ${process.arch}`);
      }

      if (jsonFileFlag) {
        quiet = true;
        out(
          '--json-file is true: JSON output will be written to file, forcing --quiet flag for better CI output',
        );
      }

      if (jsonFileName && !jsonFileFlag) {
        throw new CliError('--json-file-name requires --json-file');
      }

      if (artifactsPath && !downloadArtifacts) {
        throw new CliError('--artifacts-path requires --download-artifacts');
      }

      if ((junitPath || allurePath || htmlPath) && !report) {
        throw new CliError('Report path flags (--junit-path/--allure-path/--html-path) require --report');
      }

      if (appFile && appUrl) {
        throw new CliError('--app-file and --app-url are mutually exclusive');
      }

      if (e2eTarget && framework !== 'e2e') {
        throw new CliError('--target requires --framework e2e');
      }

      if (framework === 'e2e') {
        refuseMaestroOnlyFlags({
          allurePath,
          configFile,
          deviceMatrixCells: deviceMatrix.length,
          excludeFlows,
          htmlPath,
          maestroChromeOnboarding,
          maestroVersion,
          moropoApiKey,
          report,
        });
      }

      if (json) {
        const originalStdoutWrite = process.stdout.write;
        process.stdout.write = function (
          chunk: Uint8Array | string,
          encodingOrCallback?: ((err?: Error | null) => void) | BufferEncoding,
          cb?: (err?: Error | null) => void,
        ) {
          if (
            typeof chunk === 'string' &&
            chunk.includes('Not sure what to do with typed value of type 0x4')
          ) {
            return true;
          }

          return originalStdoutWrite.call(
            process.stdout,
            chunk,
            encodingOrCallback as BufferEncoding | undefined,
            cb,
          );
        };
      }

      const [major] = process.versions.node.split('.').map(Number);
      if (major < 20) {
        warnOut(
          `WARNING: You are using node version ${major}. DeviceCloud requires node version 20 or later`,
        );
        if (major < 18) {
          throw new CliError('Invalid node version');
        }
      }

      await versionCheck();

      if (moropoApiKey) {
        flows = await moropoService.downloadAndExtract({
          apiKey: moropoApiKey,
          branchName: 'main',
          debug,
          json,
          logger: (m: string) => out(m),
          quiet,
        });
        tempFiles.push(flows);
      }

      const auth = await resolveAuth({ apiKeyFlag });

      // Nudge interactive api-key users toward `dcd login`. Suppressed in CI and
      // non-interactive output.
      if (auth.mode === 'apiKey' && !json && !quiet && !isCI()) {
        out(
          colors.dim(
            'Tip: run `dcd login` for a smoother experience than passing --api-key.',
          ),
        );
      }

      const ciContext = detectCiContext();
      let compatibilityData: CompatibilityData;
      try {
        compatibilityData = await fetchCompatibilityData(apiUrl, auth);
        if (debug) {
          out('[DEBUG] Successfully fetched compatibility data from API');
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        if (debug) {
          out(
            `[DEBUG] Failed to fetch compatibility data from API: ${errorMessage}`,
          );
        }

        throw new CliError(
          `Failed to fetch device compatibility data: ${errorMessage}. Please check your API key and connection.`,
        );
      }

      if (debug) {
        out(`[DEBUG] API URL: ${apiUrl}`);
      }

      const encryption = await checkKekForEncryption(
        resolveEncryption({ flag: encryptFlag }),
        apiUrl,
      );
      const encrypt = encryption.enabled;
      if (encryption.notice) out(ui.note(encryption.notice));
      telemetry.recordEncryption({ source: encryption.source });
      if (debug) {
        out(`[DEBUG] Encryption: ${encrypt ? 'on' : 'off'} (${encryption.source})`);
      }

      const resolvedMaestroVersion = versionService.resolveMaestroVersion(
        maestroVersion,
        compatibilityData,
        {
          debug,
          logger: (m: string) => out(m),
        },
      );

      if (retry !== undefined && retry > 2) {
        out(
          ui.warn(
            'Retries are now free of charge but limited to 2. If your test is still failing after 2 retries, please ask for help on Discord.',
          ),
        );
        retry = 2;
      }

      if (runnerType === 'm4') {
        out(
          ui.info(
            'runnerType m4 is experimental and currently supports iOS only. Android runs with m4 are rejected: use default or cpu1 for Android.',
          ),
        );
      }

      if (runnerType === 'm1') {
        out(
          ui.info(
            'runnerType m1 is experimental and currently applies to Android only (API level 34-37, every device except generic-tablet). iOS runs on M1 by default.',
          ),
        );
      }

      const firstFile = args.firstFile as string | undefined;
      const secondFile = args.secondFile as string | undefined;
      let finalBinaryId = appBinaryId;
      let finalAppFile: string | undefined = appFile ?? (appUrl ?? firstFile);
      let flowFile = flows ?? secondFile;

      if (finalAppFile && !appBinaryId) {
        if (isUrl(finalAppFile)) {
          out(`   ${colors.dim('→ Downloading Expo build from URL...')}`);
          const tarPath = await downloadExpoUrl(finalAppFile, debug);
          tempFiles.push(tarPath);
          finalAppFile = tarPath;
        }

        if (finalAppFile.endsWith('.tar.gz')) {
          out(`   ${colors.dim('→ Extracting Expo archive...')}`);
          const extractDir = await extractTarGz(finalAppFile, debug);
          tempFiles.push(extractDir);
          finalAppFile = await findAppBundle(extractDir);
          if (debug) {
            out(`[DEBUG] Found .app bundle at: ${finalAppFile}`);
          }
        }

        // Validate the resolved local app file early — dry-run otherwise skips
        // the upload that would surface a missing file, so a typo'd path would
        // pass a dry-run and only fail on the real run. (URL/.tar.gz inputs are
        // already resolved to existing temp paths by this point.)
        if (!existsSync(finalAppFile)) {
          throw new CliError(`App file does not exist: ${finalAppFile}`);
        }
      }

      if (debug) {
        out(`[DEBUG] First file argument: ${firstFile || 'not provided'}`);
        out(`[DEBUG] Second file argument: ${secondFile || 'not provided'}`);
        out(`[DEBUG] App binary ID: ${appBinaryId || 'not provided'}`);
        out(`[DEBUG] App file: ${finalAppFile || 'not provided'}`);
        out(`[DEBUG] Flow file: ${flowFile || 'not provided'}`);
      }

      if (appBinaryId) {
        if (secondFile) {
          throw new CliError('You cannot provide both an appBinaryId and a binary file');
        }
        flowFile = flows ?? firstFile;
      } else if ((appFile || appUrl) && !flowFile) {
        // The app came from a flag, so the first positional (if any) is the
        // flow file — previously it was silently dropped.
        flowFile = firstFile;
      }

      if (!flowFile) {
        throw new CliError(
          framework === 'e2e'
            ? 'You must provide the e2e project: its folder, or a test file or folder inside it'
            : 'You must provide a flow file',
        );
      }

      if (framework === 'e2e') {
        // The rest of an e2e run is its own (cloud-e2e.ts): nothing below
        // this point runs for it.
        await runE2eCloud({
          androidApiLevel,
          androidDevice,
          androidNoSnapshot,
          apiUrl,
          appBinaryId,
          appFile: appBinaryId ? undefined : finalAppFile,
          args,
          artifactsPath,
          async,
          auth,
          cancelPrevious,
          ciContext,
          cliVersion,
          compatibilityData,
          debug,
          deviceLocale,
          disableAnimations,
          downloadArtifacts,
          dryRun,
          encrypt,
          env,
          excludeTags,
          googlePlay,
          ignoreShaCheck,
          includeTags,
          iOSDevice,
          iOSVersion,
          json,
          jsonFile: jsonFileFlag,
          jsonFileName,
          junitPath,
          metadata: [
            ...(ghBranch ? [`gh_branch=${ghBranch}`] : []),
            ...(ghCommitSha ? [`gh_sha=${ghCommitSha}`] : []),
            ...(ghRepoName ? [`gh_repo=${ghRepoName}`] : []),
            ...(ghPrNumber ? [`gh_pr_number=${ghPrNumber}`] : []),
            ...(ghPrUrl ? [`gh_pr_url=${ghPrUrl}`] : []),
            ...metadata,
          ],
          name,
          orientation,
          out,
          priority,
          projectPath: flowFile,
          quiet,
          renderEngine,
          report,
          retry,
          runnerType,
          setOutput(result) {
            output = result;
          },
          showCrosshairs,
          target: e2eTarget,
          warnOut,
        });
        return;
      }

      // Render DB-driven notices (deprecation/warn/info/marketing) the API
      // returned with the compatibility data. Replaces the previously hardcoded
      // iOS-16 deprecation warning — that is now a seeded notice gated on the
      // selected iOS version below. Honours --json via out/warnOut.
      const visibleNotices = renderNotices(
        compatibilityData.notices,
        {
          platform: platformFromAppFile(finalAppFile),
          ios_version: iOSVersion,
          ios_device: iOSDevice,
          android_api_level: androidApiLevel,
          android_device: androidDevice,
          // Resolved (what the run will use) and requested (undefined when the
          // customer relied on the default), so a notice can target either.
          maestro_version: resolvedMaestroVersion,
          requested_maestro_version: maestroVersion,
          // As requested ('default' when not passed), not as the API resolves
          // it: the gpu1 retirement notice is aimed at runs that ask for gpu1.
          runner_type: runnerType,
          // As passed (undefined without --report): the allure and
          // html-detailed retirement notices are gated on it.
          report,
          cli_version: cliVersion,
          ci_provider: ciContext.provider,
          ci_wrapper_version: ciContext.wrapperVersion,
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

      // Validated after the notices, so a notice aimed at a removed device or
      // OS version (e.g. removed-ios-17-2026-11-24) is shown before the
      // rejection it explains.
      deviceValidationService.validateiOSDevice(iOSVersion, iOSDevice, compatibilityData, {
        debug,
        logger: (m: string) => out(m),
      });
      deviceValidationService.validateAndroidDevice(
        androidApiLevel,
        androidDevice,
        googlePlay,
        compatibilityData,
        { debug, logger: (m: string) => out(m) },
      );

      // Validate every device-matrix cell up front — each on its own, against
      // the same compatibility matrix — so an unsupported cell fails fast,
      // naming it, before anything is uploaded.
      for (const cfg of deviceMatrix) {
        if (isIosMatrixConfig(cfg)) {
          deviceValidationService.validateiOSDevice(
            cfg.iOSVersion,
            cfg.iOSDevice,
            compatibilityData,
            { debug, logger: (m: string) => out(m) },
          );
        } else {
          deviceValidationService.validateAndroidDevice(
            cfg.androidApiLevel,
            cfg.androidDevice,
            cfg.googlePlay ?? googlePlay,
            compatibilityData,
            { debug, logger: (m: string) => out(m) },
          );
        }
      }

      if (maestroChromeOnboarding && !androidApiLevel && !androidDevice) {
        warnOut(
          'The --maestro-chrome-onboarding flag only applies to Android tests and will be ignored for iOS tests.',
        );
      }

      flowFile = path.resolve(flowFile);

      if (
        !flowFile?.endsWith('.yaml') &&
        !flowFile?.endsWith('.yml') &&
        !flowFile?.endsWith('/')
      ) {
        flowFile += '/';
      }

      if (debug) {
        out(`[DEBUG] Resolved flow file path: ${flowFile}`);
      }

      let executionPlan;
      try {
        if (debug) {
          out('[DEBUG] Generating execution plan...');
        }

        executionPlan = await plan({
          input: flowFile,
          includeTags,
          excludeTags,
          excludeFlows,
          configFile,
          debug,
          // Not warnOut: config problems are worth surfacing even under --json,
          // and logger.warn writes to stderr so stdout stays parseable.
          warn: (m: string) => logger.warn(m),
        });

        if (debug) {
          out(`[DEBUG] Execution plan generated`);
          out(`[DEBUG] Total flow files: ${executionPlan.totalFlowFiles}`);
          out(`[DEBUG] Flows to run: ${executionPlan.flowsToRun.length}`);
          out(
            `[DEBUG] Referenced files: ${executionPlan.referencedFiles.length}`,
          );
          out(
            `[DEBUG] Sequential flows: ${executionPlan.sequence?.flows.length || 0}`,
          );
        }
      } catch (error) {
        if (debug) {
          out(`[DEBUG] Error generating execution plan: ${error}`);
        }

        throw error;
      }

      const {
        allExcludeTags,
        allIncludeTags,
        flowMetadata,
        flowOverrides,
        flowsToRun: testFileNames,
        includedFiles,
        referencedFiles,
        sequence,
      } = executionPlan;

      if (debug) {
        out(
          `[DEBUG] All include tags: ${allIncludeTags?.join(', ') || 'none'}`,
        );
        out(
          `[DEBUG] All exclude tags: ${allExcludeTags?.join(', ') || 'none'}`,
        );
        out(`[DEBUG] Test file names: ${testFileNames.join(', ')}`);
      }

      const commonRoot = computeCommonRoot(
        testFileNames,
        referencedFiles,
        includedFiles,
      );

      if (debug) {
        out(`[DEBUG] Common root directory: ${commonRoot}`);

        // `includedPaths` files sitting beside the flows tree rather than
        // inside it raise the common root, so every server-side flow key gains
        // a leading segment. Harmless but visible in the console, so say it.
        const rootWithoutIncludes = computeCommonRoot(
          testFileNames,
          referencedFiles,
        );
        if (includedFiles.length > 0 && rootWithoutIncludes !== commonRoot) {
          out(
            `[DEBUG] \`includedPaths\` raised the common root from ${rootWithoutIncludes} to ${commonRoot} — flow paths gain a leading segment`,
          );
        }
      }

      const testMetadataMap = buildTestMetadataMap(flowMetadata, commonRoot);

      if (debug) {
        out(
          `[DEBUG] Built testMetadataMap for ${Object.keys(testMetadataMap).length} flows`,
        );
      }

      const { continueOnFailure = true, flows: sequentialFlows = [] } = sequence ?? {};

      if (debug && sequentialFlows.length > 0) {
        out(`[DEBUG] Sequential flows: ${sequentialFlows.join(', ')}`);
        out(`[DEBUG] Continue on failure: ${continueOnFailure}`);
      }

      if (!appBinaryId) {
        if (!(flowFile && finalAppFile)) {
          throw new CliError('You must provide a flow file and an app binary id');
        }

        if (
          !['.apk', '.app', '.zip', '.tar.gz'].some((ext) =>
            (finalAppFile as string).endsWith(ext),
          )
        ) {
          throw new CliError(
            'App file must be a .apk for Android, .app/.zip for iOS, or .tar.gz (Expo iOS build)',
          );
        }

        if (finalAppFile.endsWith('.zip')) {
          if (debug) {
            out(`[DEBUG] Verifying iOS app zip file: ${finalAppFile}`);
          }
          await verifyAppZip(finalAppFile);
        }
      }

      // Credentials are left out and --env values masked (options-summary.ts).
      const optionRows = optionsSummaryFields({
        args,
        // Skips citty's alias duplicates (apiURL/apiUrl).
        canonicalKeys: new Set(Object.keys(allFlags)),
        // Repeatable flags are recovered from rawArgs (args.* only holds the
        // last occurrence), so show the fully-collected values.
        repeatable: {
          env,
          metadata,
          'include-tags': includeTags,
          'exclude-tags': excludeTags,
          'exclude-flows': excludeFlows,
          'ios-device-matrix': iosMatrixFlags,
          'android-device-matrix': androidMatrixFlags,
        },
      });

      const overridesEntries = Object.entries(flowOverrides);
      const hasOverrides = overridesEntries.some(
        ([, overrides]) => Object.keys(overrides).length > 0,
      );

      const submitRows: string[] = ui.fields([
        ['flow(s)', colors.highlight(flowFile)],
        ['app', colors.highlight(appBinaryId || finalAppFile || '')],
      ]);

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

      if (hasOverrides) {
        submitRows.push('', colors.bold('Overrides'));
        for (const [flowPath, overrides] of overridesEntries) {
          if (Object.keys(overrides).length === 0) {
            continue;
          }
          submitRows.push(colors.dim(`${flowPath.replace(process.cwd(), '.')}:`));
          submitRows.push(
            ...ui.fields(
              Object.entries(overrides).map(
                ([key, value]) => [key, colors.highlight(String(value))] as Field,
              ),
            ),
          );
        }

        // The 2x is charged per flow, so say it before the run, not on the bill.
        const extendedFlows = countExtendedRuntimeFlows(flowOverrides);
        if (extendedFlows > 0) {
          submitRows.push(
            '',
            ui.note(
              `${extendedFlows} flow${extendedFlows === 1 ? '' : 's'} with extended runtime: up to 20 min each, billed at 2×`,
            ),
          );
        }
      }

      out(ui.section('Submitting new job'));
      out(ui.branch(submitRows));

      if (dryRun) {
        out(
          ui.warn(
            `${colors.bold('Dry run mode')} ${colors.dim('— no tests were actually triggered')}`,
          ),
        );
        out(ui.section('The following tests would have been run'));
        out(ui.branch(testFileNames));

        if (sequentialFlows.length > 0) {
          out(ui.section('Sequential flows'));
          out(ui.branch(sequentialFlows));
        }

        return;
      }

      if (!finalBinaryId) {
        if (!finalAppFile) {
          throw new CliError(
            'You must provide either an app binary id or an app file',
          );
        }

        if (debug) {
          out(`[DEBUG] Uploading binary file: ${finalAppFile}`);
        }

        const binaryId = await uploadBinary({
          auth,
          apiUrl,
          debug,
          encrypt,
          filePath: finalAppFile,
          ignoreShaCheck,
          log: !json,
        });
        finalBinaryId = binaryId;
        telemetry.recordEncryption({ binary: encrypt });

        if (debug) {
          out(`[DEBUG] Binary uploaded with ID: ${binaryId}`);
        }
      }

      if (!finalBinaryId) {
        throw new CliError(
          'Internal error: finalBinaryId should be defined after validation',
        );
      }

      const ghMetadataOverrides: string[] = [];
      if (ghBranch) ghMetadataOverrides.push(`gh_branch=${ghBranch}`);
      if (ghCommitSha) ghMetadataOverrides.push(`gh_sha=${ghCommitSha}`);
      if (ghRepoName) ghMetadataOverrides.push(`gh_repo=${ghRepoName}`);
      if (ghPrNumber) ghMetadataOverrides.push(`gh_pr_number=${ghPrNumber}`);
      if (ghPrUrl) ghMetadataOverrides.push(`gh_pr_url=${ghPrUrl}`);
      const mergedMetadata = [...ghMetadataOverrides, ...metadata];

      const { buffer, fields } = await testSubmissionService.buildTestPayload({
        androidApiLevel,
        androidDevice,
        androidNoSnapshot,
        apiUrl,
        appBinaryId: finalBinaryId,
        // With --app-binary-id the binary's platform is unknown here.
        appPlatform: appBinaryId ? undefined : platformFromAppFile(finalAppFile),
        cancelPrevious,
        cliVersion,
        commonRoot,
        continueOnFailure,
        debug,
        deviceLocale,
        deviceMatrix,
        encrypt,
        env,
        executionPlan,
        flowFile,
        googlePlay,
        iOSDevice,
        iOSVersion,
        logger: (m: string) => out(m),
        maestroVersion: resolvedMaestroVersion,
        metadata: mergedMetadata,
        name,
        orientation,
        priority,
        raw: [],
        report,
        retry,
        runnerType,
        showCrosshairs,
        maestroChromeOnboarding,
        disableAnimations,
        renderEngine,
      });
      telemetry.recordEncryption({ env: encrypt && env.length > 0, flow: encrypt });

      // Device-matrix cost preview: the server prices the exact fan-out (quote
      // == charge) so the user sees the cell count and estimated cost before the
      // flow zip is uploaded. An unsupported cell fails fast here. Skipped when
      // there is no matrix, and tolerant of older APIs that lack the endpoint.
      if (deviceMatrix.length > 0) {
        const estimate = await ApiGateway.estimateMatrix(apiUrl, auth, fields);
        // A null estimate means the API predates the matrix (404/405). It would
        // silently strip deviceMatrix and run one device — refuse rather than
        // hand back a green single-device run the user reads as a matrix.
        assertMatrixSupported(deviceMatrix, estimate);
        if (estimate) {
          const osPrefix = matrixIsIos(deviceMatrix) ? 'iOS' : 'API';
          const rows = ui.fields([
            ['cells', colors.highlight(String(estimate.cellCount))],
            ['est. cost', colors.highlight(`$${estimate.totalCost.toFixed(2)}`)],
          ]);
          for (const col of estimate.columns) {
            const label = [
              col.deviceName,
              col.osVersion && `${osPrefix} ${col.osVersion}`,
              col.googlePlay && 'Play',
            ]
              .filter(Boolean)
              .join(' · ');
            rows.push(
              ...ui.fields([
                [
                  label,
                  colors.dim(
                    `${col.flowCount} flow${col.flowCount === 1 ? '' : 's'} · $${col.cost.toFixed(2)}`,
                  ),
                ],
              ]),
            );
          }
          if (estimate.excludedFlows.length > 0) {
            rows.push(
              colors.dim(
                `${estimate.excludedFlows.length} flow${estimate.excludedFlows.length === 1 ? '' : 's'} target their own device (excluded from the matrix)`,
              ),
            );
          }
          out(ui.section('Device matrix'));
          out(ui.branch(rows));
        }
      }

      // New path: upload the zip directly to storage, then submit a JSON test
      // referencing it. Older API deployments lack these endpoints — a real API
      // 404s (route undefined), some proxies 405 (path/method not allowed); in
      // either case fall back to the legacy multipart POST /uploads/flow, which
      // is byte-identical bar the storage reference.
      const submitMultipart = (status: number) => {
        if (debug) {
          out(
            `[DEBUG] Client-direct flow upload unavailable (HTTP ${status}); falling back to multipart ${apiUrl}/uploads/flow`,
          );
        }

        const testFormData = testSubmissionService.buildFormData(fields, buffer);
        return ApiGateway.uploadFlow(apiUrl, auth, testFormData);
      };

      const submitFlows = async (): Promise<
        Awaited<ReturnType<typeof ApiGateway.submitFlowTest>>
      > => {
        let storageRef: Awaited<ReturnType<typeof uploadFlowZip>>;
        try {
          storageRef = await uploadFlowZip({ apiUrl, auth, buffer, debug });
        } catch (error) {
          if (!isSubmitEndpointMissing(error)) throw error;
          return submitMultipart((error as ApiError).status);
        }

        if (debug) {
          out(
            `[DEBUG] Flow zip uploaded (id=${storageRef.id}, supabase=${storageRef.supabaseSuccess}, backblaze=${storageRef.backblazeSuccess})`,
          );
          out(`[DEBUG] Submitting flow test to ${apiUrl}/uploads/submitFlowTest`);
        }

        // The same body on every attempt: its upload id is what lets the API
        // answer a repeat with the run it already created (dcd#1617 follow-up).
        const submitBody = { ...fields, ...storageRef };
        // The retries can outlast a `dcd login` access token, so each attempt
        // re-checks it, as the poll loop does.
        let submitAuth = auth;
        const submitted = await submitWithRetry({
          fallback: (error) => submitMultipart(error.status),
          // Recorded before each attempt, so `command failed` carries it too.
          onAttempt: (attempt) => telemetry.recordSubmitAttempts(attempt),
          onRetry: ({ attempt, attempts, delayMs, reason }) =>
            warnOut(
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

      if (debug) {
        out(`[DEBUG] Flow submission response received`);
        out(`[DEBUG] Message: ${message}`);
        out(`[DEBUG] Results count: ${results?.length || 0}`);
      }

      if (!results?.length) {
        throw new CliError('No tests created: ' + message);
      }
      out(message ? `${ui.success('Submitted')} ${colors.dim(message)}` : ui.success('Submitted'));

      const testNames = results
        .map((r) => r.test_file_name)
        .sort((a, b) => a.localeCompare(b))
        .join(colors.dim(', '));
      const url = getConsoleUrl(apiUrl, results[0].test_upload_id, results[0].id);

      out(ui.section(`Created ${results.length} test${results.length === 1 ? '' : 's'}`));
      out(
        ui.branch([
          testNames,
          ...ui.fields([
            ['results', formatUrl(url)],
            ['upload id', formatId(results[0].test_upload_id)],
            [
              'poll status',
              colors.info(`dcd status --upload-id ${results[0].test_upload_id}`),
            ],
          ]),
        ]),
      );

      if (async) {
        if (debug) {
          out(`[DEBUG] Async flag is set, not waiting for results`);
        }

        const jsonOutput = {
          consoleUrl: url,
          status: 'PENDING',
          tests: results.map((r) => ({
            device: deviceFromResultRow(r),
            fileName: r.test_file_name,
            flowName:
              testMetadataMap[r.test_file_name]?.flowName ||
              path.parse(r.test_file_name).name,
            name: r.test_file_name,
            status: r.status,
            tags: testMetadataMap[r.test_file_name]?.tags || [],
          })),
          uploadId: results[0].test_upload_id,
          notices: noticesForJson,
        };

        if (jsonFileFlag) {
          const jsonFilePath = jsonFileName || `${results[0].test_upload_id}_dcd.json`;
          writeJSONFile(jsonFilePath, jsonOutput, {
            log: (m: string) => out(m),
            warn: (m: string) => warnOut(m),
          });
        }

        if (json) {
          logger.json(jsonOutput);
          return;
        }

        out(ui.info('Not waiting for results as async flag is set to true'));
        return;
      }

      const pollingResult = await resultsPollingService
        .pollUntilComplete(
          {
            auth,
            apiUrl,
            consoleUrl: url,
            debug,
            json,
            logger: (m: string) => out(m),
            quiet,
            uploadId: results[0].test_upload_id as string,
          },
          testMetadataMap,
        )
        .catch(async (error: Error) => {
          if (error instanceof RunFailedError) {
            const jsonOutput = error.result;
            if (jsonFileFlag) {
              const jsonFilePath =
                jsonFileName || `${results[0].test_upload_id}_dcd.json`;
              writeJSONFile(jsonFilePath, jsonOutput, {
                log: (m: string) => out(m),
                warn: (m: string) => warnOut(m),
              });
            }

            if (json) {
              output = jsonOutput;
            }

            // A download failure must not mask the run-failed signal (it
            // would flip exit code 2 → 1 and drop the JSON output).
            try {
              if (downloadArtifacts) {
                await reportDownloadService.downloadArtifacts({
                  auth,
                  apiUrl,
                  artifactsPath,
                  debug,
                  downloadType: downloadArtifacts,
                  logger: (m: string) => out(m),
                  uploadId: results[0].test_upload_id as string,
                  warnLogger: (m: string) => warnOut(m),
                });
              }

              if (report) {
                await reportDownloadService.downloadReports({
                  allurePath,
                  auth,
                  apiUrl,
                  debug,
                  htmlPath,
                  junitPath,
                  logger: (m: string) => out(m),
                  reportType: report,
                  uploadId: results[0].test_upload_id as string,
                  warnLogger: (m: string) => warnOut(m),
                });
              }
            } catch (downloadError) {
              warnOut(
                `Failed to download artifacts/reports for the failed run: ${
                  downloadError instanceof Error
                    ? downloadError.message
                    : String(downloadError)
                }`,
              );
            }

            throw new Error('RUN_FAILED');
          }

          throw error;
        });

      if (downloadArtifacts) {
        await reportDownloadService.downloadArtifacts({
          auth,
          apiUrl,
          artifactsPath,
          debug,
          downloadType: downloadArtifacts,
          logger: (m: string) => out(m),
          uploadId: results[0].test_upload_id as string,
          warnLogger: (m: string) => warnOut(m),
        });
      }

      if (report) {
        await reportDownloadService.downloadReports({
          allurePath,
          auth,
          apiUrl,
          debug,
          htmlPath,
          junitPath,
          logger: (m: string) => out(m),
          reportType: report,
          uploadId: results[0].test_upload_id as string,
          warnLogger: (m: string) => warnOut(m),
        });
      }

      const jsonOutput = { ...pollingResult, notices: noticesForJson };
      if (jsonFileFlag) {
        const jsonFilePath = jsonFileName || `${results[0].test_upload_id}_dcd.json`;
        writeJSONFile(jsonFilePath, jsonOutput, {
          log: (m: string) => out(m),
          warn: (m: string) => warnOut(m),
        });
      }

      if (json) {
        output = jsonOutput;
      }
    } catch (error) {
      if (debugFlag && error instanceof Error) {
        out(`[DEBUG] Error in command execution: ${error.message}`);
        out(`[DEBUG] Error stack: ${error.stack}`);
      }

      // Defer exiting until after the finally block — process.exit here would
      // skip it, dropping the --json output and leaking temp files.
      caughtError = error;
    } finally {
      const fsp = await import('node:fs/promises');
      for (const p of tempFiles) {
        await fsp.rm(p, { recursive: true, force: true }).catch(() => {});
      }

      if (output) {
        logger.json(output);
      }
    }

    if (caughtError) {
      if (caughtError instanceof Error && caughtError.message === 'RUN_FAILED') {
        // --json-file keeps exit 0 on a failed run (documented contract);
        // otherwise 2 distinguishes test failure from infra errors (1).
        const exitCode = jsonFile ? 0 : 2;
        telemetry.recordCommandFailure({ error: 'RUN_FAILED', exitCode });
        telemetry.flushSync();
        process.exit(exitCode);
      }

      logger.error(caughtError as Error, { exit: 1, json: jsonFlag });
    }
  },
});

export default cloudCommand;
