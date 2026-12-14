/**
 * The environment of the commands `dcd` starts in an e2e project on this
 * machine: the project's own `e2e list`, and `git`.
 *
 * `e2e list` loads the project's config and test files, so it runs the
 * project's code here, before anything is uploaded. That code gets none of
 * this machine's environment beyond what a program needs to start and find
 * its folders. Through the MCP server an agent picks the project, and the
 * server's environment holds its API key and whatever else its host set: the
 * server lets a tool call pass on only the variables its `DCD_MCP_ENV_ALLOW`
 * names, and a child that inherited everything would hand the rest to the
 * same code by another door. `git` gets the same, because a repository's own
 * configuration can name commands for git to run.
 *
 * The list then gets what the run will have on a DeviceCloud runner: the
 * run's own variables (`-e`), and the constants a runner sets. A config that
 * reads its environment then lists the tests the run will collect, on a
 * developer's machine as much as on a CI runner.
 *
 * This is not a sandbox. The project's code still runs as this user, with
 * this user's files. What it is kept from is the environment.
 */

type Env = Readonly<Record<string, string | undefined>>;

/**
 * What a child takes from this machine, where it is set: where programs are,
 * and where the home, temporary and per-user configuration folders are (a
 * `node` on PATH may be a version manager's shim, which looks there).
 */
const HOST_NAMES_POSIX = [
  'PATH',
  'HOME',
  'TMPDIR',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
];

/** The same for Windows, where Node also needs the system's own folders to start. */
const HOST_NAMES_WINDOWS = [
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
];

/**
 * What a runner sets for `e2e run`, apart from the device it hands over. The
 * list is given the same, so nothing of this machine decides which tests a
 * config defines. Telemetry is among them: a list by `dcd` reports nothing to
 * e2e on the developer's behalf, whatever their own setting was.
 */
const RUNNER_CONSTANTS: Readonly<Record<string, string>> = {
  CI: '1',
  DCD_E2E_HOSTED: '1',
  E2E_TELEMETRY_DISABLED: '1',
  NO_COLOR: '1',
};

/**
 * Names a runner sets itself, so that a run's own variable of the same name
 * never reaches the run. It does not reach the list either.
 */
const RUNNER_RESERVED = new Set([
  ...Object.keys(RUNNER_CONSTANTS),
  'DCD_E2E_LEASE',
  'HOME',
  'LOGNAME',
  'PATH',
  'SHELL',
  'TMPDIR',
  'USER',
]);

const isWindows = (platform: NodeJS.Platform): boolean => platform === 'win32';

/**
 * This machine's variables a child may have, as named above. On Windows a
 * name matches whatever its case (`Path`), and keeps the case it has.
 */
export function hostChildEnv(
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const windows = isWindows(platform);
  const names = new Set(windows ? HOST_NAMES_WINDOWS : HOST_NAMES_POSIX);
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (names.has(windows ? name.toUpperCase() : name)) out[name] = value;
  }

  return out;
}

/**
 * The environment `e2e list` runs in: this machine's short list, the run's
 * own variables, then the runner's constants, which nothing replaces.
 */
export function e2eListEnv(
  runEnv: Readonly<Record<string, string>> = {},
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const windows = isWindows(platform);
  const host = hostChildEnv(env, platform);
  // Windows reads names without their case, so there a run's `path` would
  // stand in for this machine's `Path`.
  const taken = new Set(
    windows
      ? [...Object.keys(host), ...RUNNER_RESERVED].map((name) =>
          name.toUpperCase(),
        )
      : RUNNER_RESERVED,
  );
  const own = Object.fromEntries(
    Object.entries(runEnv).filter(
      ([name]) => !taken.has(windows ? name.toUpperCase() : name),
    ),
  );
  return { ...host, ...own, ...RUNNER_CONSTANTS };
}
