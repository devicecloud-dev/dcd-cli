/**
 * Which tests an e2e project has, for `dcd cloud --framework e2e`.
 *
 * The project's own e2e says: `e2e list --reporter json` prints one entry per
 * test and target, with the id e2e gives it. DeviceCloud runs each test on a
 * device of its own (`e2e run <file>:<line> --target <target>`), so each
 * becomes one entry of the run. The tests of a serial group must share a
 * device and run in order, so a group is one entry.
 *
 * e2e needs Node and refuses to run under Bun, which the standalone `dcd`
 * binary is built on, so the list is always a `node` child process. It loads
 * the project's config and tests, which is the project's code running on this
 * machine: it gets the environment `child-env.ts` builds and no other.
 */
import { spawn } from 'node:child_process';

import { CliError, getRuntime } from '../../utils/cli.js';
import { e2eListEnv } from './child-env.js';

/** How e2e prints a test, and how DeviceCloud names its result: `file › group › title`. */
export const E2E_TITLE_SEPARATOR = ' › ';

/** One test on one target, as `e2e list --reporter json` gives it (the fields read here). */
export interface E2ePair {
  id: string;
  file: string;
  titlePath: string[];
  tags: string[];
  line: number;
  target: string;
  /** `run`, or why e2e would not run it (`skip`, `filtered`). */
  disposition: string;
  /** `test`, or a kind DeviceCloud does not run on its own (a setup test). */
  kind: string;
  /** Set on the members of a serial group. */
  serialId?: string;
}

/** One entry of an e2e run: a test, or a serial group, on a device of its own. */
export interface E2eTestEntry {
  file: string;
  /** A line `e2e run <file>:<line>` selects the entry by. */
  line: number;
  target: string;
  /** The ids of the tests the entry runs: one, or every member of a serial group. */
  ids: string[];
  titlePath: string[];
  tags: string[];
  serial: boolean;
}

/** The name DeviceCloud gives an entry's result (`results.test_file_name`). */
export const e2eEntryName = (entry: Pick<E2eTestEntry, 'file' | 'titlePath'>) =>
  `${entry.file}${E2E_TITLE_SEPARATOR}${entry.titlePath.join(E2E_TITLE_SEPARATOR)}`;

export interface ListOptions {
  /** The project folder: e2e runs there. */
  root: string;
  /** The project's own e2e command (a JavaScript file). */
  bin: string;
  /** A test file or folder inside the project, to list only that. */
  selector?: string;
  /** Only tests carrying any of these tags. */
  includeTags?: string[];
  /** Leave out tests carrying any of these tags. */
  excludeTags?: string[];
  /** Only this target of the config. */
  target?: string;
  /**
   * The run's own variables (`-e`). The list sees them, as the run will, and
   * almost nothing of this process's environment (`e2eListEnv`).
   */
  env?: Record<string, string>;
  /** How to run `node`; replaced in tests. */
  run?: RunNode;
}

export interface NodeResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** The command could not be started at all. */
  error?: Error & { code?: string };
}

/** Runs `node` with `env` as its whole environment: nothing is inherited. */
export type RunNode = (
  args: string[],
  cwd: string,
  env: Record<string, string>,
) => Promise<NodeResult>;

const LIST_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/**
 * Under Node this process's own binary is a Node that e2e can run on. The
 * standalone `dcd` is not, so there it has to be the `node` on PATH.
 */
const nodeCommand = (): string =>
  getRuntime() === 'node' ? process.execPath : 'node';

const runNode: RunNode = (args, cwd, env) =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let bytes = 0;
    let settled = false;
    const done = (result: NodeResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const child = spawn(nodeCommand(), args, {
      cwd,
      // Always given, and never spread over process.env: left out, the child
      // would inherit all of this process's environment.
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: LIST_TIMEOUT_MS,
      windowsHide: true,
    });
    const take = (into: 'out' | 'err') => (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) {
        child.kill();
        return;
      }

      if (into === 'out') stdout += chunk.toString('utf8');
      else stderr += chunk.toString('utf8');
    };

    child.stdout.on('data', take('out'));
    child.stderr.on('data', take('err'));
    child.on('error', (error) => done({ code: null, error, stderr, stdout }));
    child.on('close', (code) => done({ code, stderr, stdout }));
  });

/** e2e's own words for a failed list, without its stack or blank lines. */
const said = (stderr: string): string =>
  stderr
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() && !/^\s+at\s/.test(line))
    .slice(0, 12)
    .join('\n');

const isText = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const readPair = (raw: unknown): E2ePair | undefined => {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const pair = raw as Record<string, unknown>;
  const line = (pair.source as { line?: unknown } | undefined)?.line;
  if (
    !isText(pair.id) ||
    !isText(pair.file) ||
    !isText(pair.target) ||
    !Array.isArray(pair.titlePath) ||
    pair.titlePath.length === 0 ||
    !pair.titlePath.every(isText) ||
    typeof line !== 'number' ||
    !Number.isInteger(line) ||
    line < 1
  ) {
    return undefined;
  }

  return {
    disposition: isText(pair.disposition) ? pair.disposition : 'run',
    file: pair.file,
    id: pair.id,
    kind: isText(pair.kind) ? pair.kind : 'test',
    line,
    tags: Array.isArray(pair.tags) ? pair.tags.filter(isText) : [],
    target: pair.target,
    titlePath: pair.titlePath as string[],
    ...(isText(pair.serialId) ? { serialId: pair.serialId } : {}),
  };
};

/**
 * Every test of the project on every target (or one), as its own e2e lists
 * them. A project that e2e cannot collect (a syntax error, an unknown tag, no
 * test at all) fails here with e2e's own message.
 */
export async function listE2ePairs(options: ListOptions): Promise<E2ePair[]> {
  const args = [options.bin, 'list', '--reporter', 'json'];
  if (options.target) args.push('--target', options.target);
  for (const tag of options.includeTags ?? []) args.push('--tag', tag);
  for (const tag of options.excludeTags ?? []) args.push('--exclude-tag', tag);
  // After `--`: a path is never read as an option.
  if (options.selector) args.push('--', options.selector);

  const result = await (options.run ?? runNode)(
    args,
    options.root,
    e2eListEnv(options.env),
  );
  if (result.error) {
    if (result.error.code === 'ENOENT') {
      throw new CliError(
        'Listing the e2e tests needs Node.js, and no `node` was found on PATH. Install Node.js 24 or later.',
      );
    }

    throw new CliError(`Could not start e2e to list the tests: ${result.error.message}`);
  }

  if (result.code !== 0) {
    throw new CliError(
      `e2e could not list the project's tests (\`e2e list\` exited ${result.code ?? 'on a signal'}):\n${said(result.stderr) || 'it printed no reason'}`,
    );
  }

  let document: unknown;
  try {
    document = JSON.parse(result.stdout);
  } catch {
    throw new CliError(
      '`e2e list --reporter json` did not print JSON. dcd reads the test list from it: check the e2e version is one DeviceCloud supports.',
    );
  }

  const rawPairs = (document as { pairs?: unknown } | null)?.pairs;
  if (!Array.isArray(rawPairs)) {
    throw new CliError(
      '`e2e list --reporter json` printed no `pairs`. dcd reads the test list from it: check the e2e version is one DeviceCloud supports.',
    );
  }

  const pairs: E2ePair[] = [];
  for (const raw of rawPairs) {
    const pair = readPair(raw);
    if (!pair) {
      throw new CliError(
        '`e2e list --reporter json` printed a test dcd cannot read (no id, file, title, line or target). Check the e2e version is one DeviceCloud supports.',
      );
    }

    pairs.push(pair);
  }

  return pairs;
}

const PLATFORM_WORD: Record<'android' | 'ios', RegExp> = {
  android: /android/i,
  ios: /ios/i,
};

/**
 * The target of the project's config an upload runs on. An upload has one app
 * and one device, so one target.
 *
 * `e2e list` names the targets but not their platforms. So: the one asked for,
 * else the only one, else the only one named after the app's platform.
 */
export function pickE2eTarget(
  pairs: readonly E2ePair[],
  options: { requested?: string; platform?: 'android' | 'ios' },
): string {
  const targets = [...new Set(pairs.map((pair) => pair.target))];
  const listed = targets.join(', ');
  if (options.requested) {
    if (!targets.includes(options.requested)) {
      throw new CliError(
        `The project has no target "${options.requested}" with tests to run. Its targets: ${listed || 'none'}.`,
      );
    }

    return options.requested;
  }

  if (targets.length === 0) {
    throw new CliError('The project has no tests to run.');
  }

  if (targets.length === 1) return targets[0];

  if (options.platform) {
    const word = PLATFORM_WORD[options.platform];
    const exact = targets.filter(
      (target) => target.toLowerCase() === options.platform,
    );
    const named = exact.length > 0 ? exact : targets.filter((t) => word.test(t));
    if (named.length === 1) return named[0];
  }

  throw new CliError(
    `The project has ${targets.length} targets (${listed}) and dcd cannot tell which one this app runs on. Pass --target <name>.`,
  );
}

/** The titles every member starts with: the group's own. */
const commonTitles = (paths: readonly string[][]): string[] => {
  const [first, ...rest] = paths;
  let length = first.length;
  for (const other of rest) {
    let same = 0;
    while (same < length && same < other.length && first[same] === other[same]) same++;
    length = same;
  }

  return first.slice(0, length);
};

export interface E2eSelection {
  entries: E2eTestEntry[];
  /** Tests of the target that e2e itself would not run (skipped in the code). */
  skipped: number;
}

/**
 * The entries of a run on one target: each runnable test, with the members of
 * a serial group folded into one entry, in the order e2e listed them.
 */
export function toE2eEntries(
  pairs: readonly E2ePair[],
  target: string,
): E2eSelection {
  const ofTarget = pairs.filter(
    (pair) => pair.target === target && pair.kind === 'test',
  );
  const runnable = ofTarget.filter((pair) => pair.disposition === 'run');
  const skipped = ofTarget.filter((pair) => pair.disposition === 'skip').length;

  const groups = new Map<string, E2ePair[]>();
  for (const pair of runnable) {
    if (!pair.serialId) continue;
    const members = groups.get(pair.serialId) ?? [];
    members.push(pair);
    groups.set(pair.serialId, members);
  }

  const entries: E2eTestEntry[] = [];
  const done = new Set<string>();
  for (const pair of runnable) {
    if (!pair.serialId) {
      entries.push({
        file: pair.file,
        ids: [pair.id],
        line: pair.line,
        serial: false,
        tags: pair.tags,
        target,
        titlePath: pair.titlePath,
      });
      continue;
    }

    if (done.has(pair.serialId)) continue;
    done.add(pair.serialId);
    const members = groups.get(pair.serialId)!;
    // A group of one is named as its test. So is a group whose tests share no
    // title (a whole file run in order): by its first test.
    const shared =
      members.length > 1 ? commonTitles(members.map((m) => m.titlePath)) : [];
    entries.push({
      file: pair.file,
      ids: members.map((member) => member.id),
      // Any line inside the group selects all of it; the first is the stable one.
      line: Math.min(...members.map((member) => member.line)),
      serial: true,
      tags: [...new Set(members.flatMap((member) => member.tags))],
      target,
      titlePath: shared.length > 0 ? shared : members[0].titlePath,
    });
  }

  const seen = new Map<string, number>();
  for (const entry of entries) {
    const name = e2eEntryName(entry);
    seen.set(name, (seen.get(name) ?? 0) + 1);
  }

  const twice = [...seen].filter(([, count]) => count > 1).map(([name]) => name);
  if (twice.length > 0) {
    throw new CliError(
      `These tests have the same file and titles, and DeviceCloud names a result by them: ${twice.slice(0, 5).join('; ')}. Give each test, and each serial group, its own title.`,
    );
  }

  return { entries, skipped };
}
