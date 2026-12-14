/**
 * Finding an e2e (https://github.com/e2e-inc/e2e) project on disk and reading
 * the versions it pins, for `dcd cloud --framework e2e`.
 *
 * DeviceCloud installs the project from its lockfile on the runner, so the
 * lockfile is what says which e2e runs. The copy in `node_modules` is only used
 * here, to list the project's tests, and must be the same version or the list
 * would describe another e2e's tests.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';

import { CliError } from '../../utils/cli.js';

/** The config files e2e itself looks for, in its order. */
export const E2E_CONFIG_NAMES = [
  'e2e.config.ts',
  'e2e.config.mts',
  'e2e.config.js',
  'e2e.config.mjs',
] as const;

/** The exact versions a project's lockfile pins. */
export interface E2eVersions {
  /** The `e2e` package: the command the runner starts. */
  e2e: string;
  /** `@e2e-dev/mobile`: the engine that drives the device. */
  mobile: string;
  /** `agent-device`: what `@e2e-dev/mobile` talks to the device through. */
  agentDevice: string;
}

export interface E2eProject {
  /** The folder that holds the config, `package.json` and the lockfile. */
  root: string;
  /** The config file's name. */
  config: string;
  /**
   * The test file or folder the command named, relative to `root` with forward
   * slashes, when it named one inside the project and not the project itself.
   */
  selector?: string;
}

const configIn = (dir: string): string | undefined =>
  E2E_CONFIG_NAMES.find((name) => existsSync(path.join(dir, name)));

/**
 * The project a path belongs to: the path itself when it is a project folder,
 * else the nearest folder above it with an e2e config, the way e2e finds its
 * own.
 */
export function findE2eProject(input: string): E2eProject {
  const given = path.resolve(input);
  if (!existsSync(given)) {
    throw new CliError(`The e2e project path does not exist: ${given}`);
  }

  let dir = statSync(given).isDirectory() ? given : path.dirname(given);
  for (;;) {
    const config = configIn(dir);
    if (config) {
      const relative = path.relative(dir, given);
      return {
        root: dir,
        config,
        ...(relative ? { selector: relative.split(path.sep).join('/') } : {}),
      };
    }

    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  throw new CliError(
    `No e2e project at ${given}: no ${E2E_CONFIG_NAMES.join(', ')} there or in a folder above it. Pass the project's folder, or a test file or folder inside it.`,
  );
}

interface LockedPackage {
  link?: unknown;
  resolved?: unknown;
  version?: unknown;
}

interface Lockfile {
  packages?: Record<string, LockedPackage | undefined>;
  dependencies?: Record<string, LockedPackage | undefined>;
}

function readLockfile(root: string): Lockfile {
  const lockPath = path.join(root, 'package-lock.json');
  try {
    return JSON.parse(readFileSync(lockPath, 'utf8')) as Lockfile;
  } catch (error) {
    throw new CliError(
      `Could not read ${lockPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * The versions of e2e, `@e2e-dev/mobile` and agent-device in the project's
 * `package-lock.json`. The runner installs with `npm ci`, so a project needs
 * that lockfile; one from another package manager is not read.
 */
export function readE2eVersions(root: string): E2eVersions {
  const lockPath = path.join(root, 'package-lock.json');
  if (!existsSync(path.join(root, 'package.json'))) {
    throw new CliError(`The e2e project at ${root} has no package.json.`);
  }

  if (!existsSync(lockPath)) {
    const other = ['pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'].find(
      (name) => existsSync(path.join(root, name)),
    );
    throw new CliError(
      `The e2e project at ${root} has no package-lock.json. DeviceCloud installs the project with \`npm ci\`, which needs one` +
        (other
          ? ` (${other} is not read). Run \`npm install --package-lock-only\` to write it.`
          : '. Run `npm install` to write it.'),
    );
  }

  const lock = readLockfile(root);

  const pinned = (name: string): string | undefined => {
    const version =
      lock.packages?.[`node_modules/${name}`]?.version ??
      lock.dependencies?.[name]?.version;
    return typeof version === 'string' && EXACT_VERSION.test(version)
      ? version
      : undefined;
  };

  const e2e = pinned('e2e');
  const mobile = pinned('@e2e-dev/mobile');
  const agentDevice = pinned('agent-device');
  if (!e2e || !mobile) {
    const missing = [!e2e && 'e2e', !mobile && '@e2e-dev/mobile']
      .filter(Boolean)
      .join(' and ');
    throw new CliError(
      `${lockPath} does not pin ${missing}. DeviceCloud runs e2e's mobile tests: add ${missing} to the project's dependencies and run \`npm install\`.`,
    );
  }

  if (!agentDevice) {
    throw new CliError(
      `${lockPath} does not pin agent-device, which @e2e-dev/mobile ${mobile} depends on. Run \`npm install\` to bring the lockfile up to date.`,
    );
  }

  return { e2e, mobile, agentDevice };
}

const isLocal = (value: unknown): boolean =>
  typeof value === 'string' && value.startsWith('file:');

/**
 * The lockfile's packages that do not come from a registry: a workspace
 * member or a linked folder, or a tarball on disk. The runner installs from
 * `package.json` and `package-lock.json` alone, in a folder of its own, so
 * none of those can be installed there.
 */
export function localLockfilePackages(root: string): string[] {
  const lock = readLockfile(root);
  const names = new Set<string>();
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    // The project itself, and the folders of its workspace members.
    if (!key.includes('node_modules/')) continue;
    if (entry?.link === true || isLocal(entry?.resolved)) {
      names.add(key.slice(key.lastIndexOf('node_modules/') + 13));
    }
  }

  for (const [name, entry] of Object.entries(lock.dependencies ?? {})) {
    if (isLocal(entry?.version)) names.add(name);
  }

  return [...names].sort();
}

/**
 * The project's own e2e command, from `node_modules`. Its version must be the
 * lockfile's: the tests are listed with it here and run with the lockfile's on
 * the runner, and the two must name each test the same way.
 */
export function installedE2eBin(root: string, versions: E2eVersions): string {
  const packageDir = path.join(root, 'node_modules', 'e2e');
  const manifestPath = path.join(packageDir, 'package.json');
  if (!existsSync(manifestPath)) {
    throw new CliError(
      `The e2e project's dependencies are not installed (${manifestPath} is missing). Run \`npm ci\` in ${root} first: dcd lists the project's tests with its own e2e.`,
    );
  }

  let manifest: { bin?: unknown; version?: unknown };
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as typeof manifest;
  } catch (error) {
    throw new CliError(
      `Could not read ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (manifest.version !== versions.e2e) {
    throw new CliError(
      `node_modules has e2e ${String(manifest.version)}, and package-lock.json pins ${versions.e2e}. Run \`npm ci\` in ${root} so the two agree.`,
    );
  }

  const bin =
    typeof manifest.bin === 'string'
      ? manifest.bin
      : (manifest.bin as Record<string, unknown> | undefined)?.e2e;
  if (typeof bin !== 'string' || !bin) {
    throw new CliError(`${manifestPath} names no e2e command.`);
  }

  const binPath = path.resolve(packageDir, bin);
  // Inside the package: a manifest must not send us to run a file elsewhere.
  if (!binPath.startsWith(packageDir + path.sep) || !existsSync(binPath)) {
    throw new CliError(`The e2e command ${binPath} is missing. Run \`npm ci\` in ${root}.`);
  }

  return binPath;
}
