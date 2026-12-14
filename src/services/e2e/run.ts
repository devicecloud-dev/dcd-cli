/**
 * Planning and submitting an e2e run, shared by `dcd cloud --framework e2e`
 * and the MCP tool. Nothing here prints: what to show is the caller's.
 *
 * A plan is everything that can be known, and refused, before a byte is
 * uploaded: that this API runs e2e, that it runs the versions the project
 * pins, which tests there are and on which target, and what of the project
 * would be sent.
 */
import { ApiGateway } from '../../gateways/api-gateway.js';
import { uploadFlowZip } from '../../methods.js';
import type { AuthContext } from '../../types/domain/auth.types.js';
import { refreshAuth } from '../../utils/auth.js';
import { CliError } from '../../utils/cli.js';
import type { CompatibilityData } from '../../utils/compatibility.js';
import {
  submitWithRetry,
  type SubmitRetryNotice,
} from '../flow-submit.service.js';
import {
  type E2eTestEntry,
  e2eEntryName,
  E2E_TITLE_SEPARATOR,
  listE2ePairs,
  pickE2eTarget,
  type RunNode,
  toE2eEntries,
} from './discovery.js';
import {
  formatBytes,
  listProjectFiles,
  type ProjectFile,
  type ProjectFileSet,
  zipProjectFiles,
} from './package.js';
import {
  type E2eProject,
  type E2eVersions,
  findE2eProject,
  installedE2eBin,
  localLockfilePackages,
  readE2eVersions,
} from './project.js';
import {
  buildE2ePayload,
  type E2eSubmissionConfig,
  parseKeyValuePairs,
} from './submission.js';

/** What the API says it runs. */
export interface E2eSupport {
  versions: E2eVersions[];
  /** The most tests (result rows) one upload may have. */
  maxTests: number;
  /** The largest project upload, in bytes. */
  maxProjectBytes: number;
}

/** The API's own words for it, so the CLI and the API say the same thing. */
export const E2E_NOT_YET = 'DeviceCloud does not run e2e tests yet.';

/** The limits an API that names none applies. */
const DEFAULT_MAX_TESTS = 1000;
const DEFAULT_MAX_PROJECT_BYTES = 50 * 1024 * 1024;

/**
 * How far past the limit the files may add up before they are even zipped. A
 * zip is built in memory, and source compresses well, so the files are allowed
 * to be several times the limit; a folder of videos is refused unread.
 */
const UNZIPPED_ALLOWANCE = 8;

const isText = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

/**
 * What this API runs, from its compatibility data. An API from before e2e has
 * no `e2e` block and one that has not switched it on lists no version: both
 * are refused here, before anything of the project is read or sent.
 */
export function e2eSupport(
  compatibility: Pick<CompatibilityData, 'e2e'>,
): E2eSupport {
  const listed = compatibility.e2e?.supportedVersions;
  const versions: E2eVersions[] = [];
  for (const raw of Array.isArray(listed) ? listed : []) {
    // The engine is a version here; an API that sends more about it (its
    // integrity hash) still names the version.
    const engine = raw?.agentDevice as unknown;
    const agentDevice = isText(engine)
      ? engine
      : (engine as { version?: unknown } | null | undefined)?.version;
    if (isText(raw?.e2e) && isText(raw?.mobile) && isText(agentDevice)) {
      versions.push({ agentDevice, e2e: raw.e2e, mobile: raw.mobile });
    }
  }

  if (versions.length === 0) {
    throw new CliError(
      `${E2E_NOT_YET} --framework e2e is experimental and this API has not switched it on.`,
    );
  }

  const limit = (value: unknown, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0
      ? value
      : fallback;
  return {
    maxProjectBytes: limit(
      compatibility.e2e?.maxProjectBytes,
      DEFAULT_MAX_PROJECT_BYTES,
    ),
    maxTests: limit(compatibility.e2e?.maxTests, DEFAULT_MAX_TESTS),
    versions,
  };
}

/**
 * The project's pinned versions must be a pair DeviceCloud has run. The runner
 * reads e2e's report and exit codes and starts the exact agent-device the
 * engine speaks, so "close enough" is not a thing.
 */
export function assertE2eVersionsSupported(
  versions: E2eVersions,
  support: E2eSupport,
): void {
  const pair = support.versions.find(
    (offered) =>
      offered.e2e === versions.e2e && offered.mobile === versions.mobile,
  );
  if (!pair) {
    const offered = support.versions
      .map((v) => `e2e ${v.e2e} with @e2e-dev/mobile ${v.mobile}`)
      .join('; ');
    throw new CliError(
      `The project pins e2e ${versions.e2e} with @e2e-dev/mobile ${versions.mobile}, which DeviceCloud does not run. It runs: ${offered}. Pin one of those exactly in package.json and run \`npm install\`.`,
    );
  }

  if (pair.agentDevice !== versions.agentDevice) {
    throw new CliError(
      `package-lock.json pins agent-device ${versions.agentDevice}, and @e2e-dev/mobile ${versions.mobile} runs on DeviceCloud with agent-device ${pair.agentDevice}, the version it depends on. Remove any override of agent-device and run \`npm install\`.`,
    );
  }
}

/** A target's name as the API takes it. */
const TARGET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface E2eRunPlan {
  project: E2eProject;
  versions: E2eVersions;
  support: E2eSupport;
  /** The target of the project's config the run is on. */
  target: string;
  /** One per result: a test, or a serial group. */
  entries: E2eTestEntry[];
  /** Tests of the target that the project itself skips. */
  skipped: number;
  /** What of the project is uploaded, and what is left out. */
  files: ProjectFileSet;
  /** The upload, before it is sealed. */
  zip: Buffer;
}

export interface PlanE2eRunOptions {
  compatibility: Pick<CompatibilityData, 'e2e'>;
  /** The project's folder, or a test file or folder inside it. */
  projectPath: string;
  /** The target asked for by name. */
  target?: string;
  /** The app's platform, when it is known: picks the target named after it. */
  platform?: 'android' | 'ios';
  includeTags?: string[];
  excludeTags?: string[];
  /** The run's variables as `KEY=VALUE`: the tests are listed with them set. */
  env?: readonly string[];
  /** Replaced in tests. */
  deps?: {
    git?: (root: string) => Promise<string[] | undefined>;
    runNode?: RunNode;
  };
}

const largest = (files: readonly ProjectFile[]): string =>
  [...files]
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 5)
    .map((file) => `${file.path} (${formatBytes(file.bytes)})`)
    .join(', ');

const tooBig = (
  what: string,
  files: ProjectFileSet,
  support: E2eSupport,
): CliError =>
  new CliError(
    `The project upload is ${what}, and DeviceCloud takes up to ${formatBytes(support.maxProjectBytes)} zipped. The largest files: ${largest(files.files)}. ` +
      (files.from === 'git'
        ? 'What git ignores is not uploaded: add what the tests do not need to .gitignore.'
        : 'The folder is not a git work tree, so everything in it is uploaded but node_modules: in a git work tree, what git ignores is left out.'),
  );

export async function planE2eRun(
  options: PlanE2eRunOptions,
): Promise<E2eRunPlan> {
  // First: with e2e off, nothing else is worth checking.
  const support = e2eSupport(options.compatibility);

  const project = findE2eProject(options.projectPath);
  const versions = readE2eVersions(project.root);
  assertE2eVersionsSupported(versions, support);
  const local = localLockfilePackages(project.root);
  if (local.length > 0) {
    throw new CliError(
      `package-lock.json has ${local.length === 1 ? 'a package that is' : 'packages that are'} not installed from a registry: ${local.slice(0, 5).join(', ')}${local.length > 5 ? ', …' : ''}. DeviceCloud installs a project's dependencies from its package.json and package-lock.json alone, so a workspace member, a linked folder or a tarball on disk cannot be installed there. Depend on published versions instead.`,
    );
  }

  const bin = installedE2eBin(project.root, versions);

  const pairs = await listE2ePairs({
    bin,
    env: parseKeyValuePairs(options.env ?? []),
    excludeTags: options.excludeTags,
    includeTags: options.includeTags,
    root: project.root,
    run: options.deps?.runNode,
    selector: project.selector,
    target: options.target,
  });
  const target = pickE2eTarget(pairs, {
    platform: options.platform,
    requested: options.target,
  });
  if (!TARGET_NAME.test(target)) {
    throw new CliError(
      `DeviceCloud cannot run the target "${target}": a target's name must start with a letter or digit and hold only letters, digits, ".", "_" and "-" (64 at most). Rename it in the e2e config.`,
    );
  }

  const { entries, skipped } = toE2eEntries(pairs, target);
  if (entries.length === 0) {
    throw new CliError(
      `No test to run on target "${target}"` +
        (skipped > 0
          ? `: the project skips ${skipped === 1 ? 'its one test' : `all ${skipped}`} there.`
          : '.'),
    );
  }

  if (entries.length > support.maxTests) {
    throw new CliError(
      `${entries.length} tests on target "${target}", and one upload runs up to ${support.maxTests}. Narrow the run: give a test file or folder, or --include-tags.`,
    );
  }

  const files = await listProjectFiles(
    project.root,
    [project.config, 'package.json', 'package-lock.json'],
    { git: options.deps?.git },
  );
  const uploaded = new Set(files.files.map((file) => file.path));
  const notSent = [...new Set(entries.map((entry) => entry.file))].filter(
    (file) => !uploaded.has(file),
  );
  if (notSent.length > 0) {
    throw new CliError(
      `${notSent.length === 1 ? 'This test file is' : 'These test files are'} not in the upload, so the tests in ${notSent.length === 1 ? 'it' : 'them'} could not run: ${notSent.slice(0, 5).join(', ')}. ` +
        (files.from === 'git'
          ? 'git ignores them, or their names look like a secret or a link.'
          : 'Their names look like a secret or a link.') +
        ' --dry-run lists what is uploaded and what is left out.',
    );
  }

  const bytes = files.files.reduce((sum, file) => sum + file.bytes, 0);
  if (bytes > support.maxProjectBytes * UNZIPPED_ALLOWANCE) {
    throw tooBig(`${formatBytes(bytes)} of files`, files, support);
  }

  const zip = await zipProjectFiles(project.root, files.files);
  if (zip.length > support.maxProjectBytes) {
    throw tooBig(`${formatBytes(zip.length)} zipped`, files, support);
  }

  return { entries, files, project, skipped, support, target, versions, zip };
}

/**
 * The names and tags of a plan's tests by result name, the way the results
 * poll takes a Maestro run's flows: `flowName` is the test's own titles.
 */
export function e2eTestMetadata(
  entries: readonly E2eTestEntry[],
): Record<string, { flowName: string; tags: string[] }> {
  const map: Record<string, { flowName: string; tags: string[] }> = {};
  for (const entry of entries) {
    map[e2eEntryName(entry)] = {
      flowName: entry.titlePath.join(E2E_TITLE_SEPARATOR),
      tags: entry.tags,
    };
  }

  return map;
}

export interface SubmitE2eRunOptions {
  auth: AuthContext;
  plan: E2eRunPlan;
  /** Everything of the submission that is not the project itself. */
  run: Omit<E2eSubmissionConfig, 'entries' | 'versions' | 'zip'>;
  debug?: boolean;
  /** Before each attempt, with its number from 1. */
  onAttempt?: (attempt: number) => void;
  onRetry?: (notice: SubmitRetryNotice) => void;
  /** Once the project is in storage, before the submit. */
  onUploaded?: (stored: { bytes: number; id: string }) => void;
}

/**
 * Seal the project, put it in storage and submit the run. The submit is sent
 * again while its outcome is unknown, like a flow submit: the API answers a
 * repeat with the run it already created.
 */
export async function submitE2eRun(options: SubmitE2eRunOptions) {
  const { plan, run } = options;
  const { body, buffer } = await buildE2ePayload({
    ...run,
    entries: plan.entries,
    versions: plan.versions,
    zip: plan.zip,
  });
  // Sealing adds a little; the limit is on what is stored.
  if (buffer.length > plan.support.maxProjectBytes) {
    throw tooBig(
      `${formatBytes(buffer.length)} once sealed`,
      plan.files,
      plan.support,
    );
  }

  const stored = await uploadFlowZip({
    apiUrl: run.apiUrl,
    auth: options.auth,
    buffer,
    debug: options.debug,
  });
  options.onUploaded?.({ bytes: stored.bytes, id: stored.id });

  // The same body on every attempt: its upload id is what lets the API answer
  // a repeat with the run it already created.
  const submitBody = { ...body, ...stored };
  let auth = options.auth;
  const submitted = await submitWithRetry({
    // No older way to submit an e2e run exists: an API without the route does
    // not run e2e.
    fallback: () =>
      Promise.reject(
        new CliError(
          `${E2E_NOT_YET} This API has no e2e submit (it answered as if the route did not exist).`,
        ),
      ),
    onAttempt: options.onAttempt,
    onRetry: options.onRetry,
    async submit() {
      // The retries can outlast a `dcd login` access token.
      auth = await refreshAuth(auth);
      return ApiGateway.submitE2eTest(run.apiUrl, auth, submitBody);
    },
  });
  return submitted.response;
}
