/**
 * An e2e project on disk for tests, with a stand-in for the `e2e` package in
 * its `node_modules`.
 *
 * The CLI lists a project's tests with the project's own e2e
 * (`e2e list --reporter json`). The stand-in answers that one command from a
 * list the test gives it, selecting by `--target`, `--tag`, `--exclude-tag`
 * and the files after `--` the way e2e does, and writes down how it was
 * called. So a test drives the real lookup of the command, a real child
 * process and real parsing, without e2e itself.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface StandInPair {
  disposition?: string;
  file: string;
  kind?: string;
  line: number;
  serialId?: string;
  tags?: string[];
  target: string;
  titlePath: string[];
}

export const STAND_IN_VERSIONS = {
  agentDevice: '0.21.45',
  e2e: '0.26.1',
  mobile: '0.13.1',
};

/** What an API that runs the stand-in's versions lists. */
export const STAND_IN_SUPPORT = {
  maxProjectBytes: 50 * 1024 * 1024,
  maxTests: 1000,
  supportedVersions: [{ ...STAND_IN_VERSIONS }],
};

/** Two tests and a serial pair on `android`, the same on `ios`. */
export const STAND_IN_PAIRS: StandInPair[] = ['android', 'ios'].flatMap(
  (target) => [
    {
      file: 'tests/home.e2e.ts',
      line: 6,
      tags: ['smoke'],
      target,
      titlePath: ['home shows the welcome text'],
    },
    {
      file: 'tests/explore.e2e.ts',
      line: 15,
      tags: ['regression'],
      target,
      titlePath: ['explore tab', 'fails on purpose'],
    },
    {
      file: 'tests/serial.e2e.ts',
      line: 7,
      serialId: 'serial::tests/serial.e2e.ts::serial%20pair',
      tags: ['smoke'],
      target,
      titlePath: ['serial pair', 'first goes to explore'],
    },
    {
      file: 'tests/serial.e2e.ts',
      line: 13,
      serialId: 'serial::tests/serial.e2e.ts::serial%20pair',
      tags: ['smoke', 'slow'],
      target,
      titlePath: ['serial pair', 'second comes home'],
    },
  ],
);

/** The id the stand-in gives a pair: readable, and unique per test and target. */
export const standInId = (pair: StandInPair): string =>
  `${pair.target}:${pair.file}:${pair.line}`;

const STAND_IN_BIN = `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
// The names of everything in the environment, and the values of the few a test
// asks about: never every value, which on a developer's machine is theirs.
const shown = ['CI', 'DCD_E2E_HOSTED', 'DCD_E2E_LEASE', 'DCD_TEST_PROBE', 'E2E_TELEMETRY_DISABLED', 'NO_COLOR'];
writeFileSync(
  new URL('./last-call.json', import.meta.url),
  JSON.stringify({
    args,
    cwd: process.cwd(),
    names: Object.keys(process.env).sort(),
    probe: process.env.DCD_TEST_PROBE ?? null,
    values: Object.fromEntries(shown.filter((name) => name in process.env).map((name) => [name, process.env[name]])),
  }),
);
if (args[0] !== 'list') {
  console.error('stand-in e2e: only list');
  process.exit(64);
}

const pairs = JSON.parse(readFileSync(new URL('./pairs.json', import.meta.url), 'utf8'));
const dashes = args.indexOf('--');
const flags = dashes === -1 ? args : args.slice(0, dashes);
const files = dashes === -1 ? [] : args.slice(dashes + 1);
const values = (flag) => flags.flatMap((arg, i) => (arg === flag ? flags[i + 1].split(',') : []));
const targets = values('--target');
const tags = values('--tag');
const excluded = values('--exclude-tag');

const known = [...new Set(pairs.map((pair) => pair.target))];
const unknown = targets.find((target) => !known.includes(target));
if (unknown) {
  console.error('UNKNOWN_TARGET: no target "' + unknown + '"; the config has ' + known.join(', '));
  console.error('    at somewhere (stand-in.js:1:1)');
  process.exit(2);
}

const selected = pairs.filter(
  (pair) =>
    (targets.length === 0 || targets.includes(pair.target)) &&
    (tags.length === 0 || pair.tags.some((tag) => tags.includes(tag))) &&
    !pair.tags.some((tag) => excluded.includes(tag)) &&
    (files.length === 0 ||
      files.some((file) => pair.file === file || pair.file.startsWith(file.replace(/\\/?$/, '/')))),
);
if (selected.length === 0) {
  console.error('NO_TESTS: no test is runnable');
  process.exit(2);
}

console.log(JSON.stringify({ pairs: selected }));
`;

export interface E2eProjectOptions {
  /** Extra files, by path inside the project. */
  files?: Record<string, string>;
  /** The version of the stand-in in `node_modules`; false for none installed. */
  installed?: false | string;
  /** The lockfile's content; false for no lockfile. */
  lock?: false | Record<string, unknown>;
  pairs?: StandInPair[];
}

/** Write the project into `dir` (created if missing) and return `dir`. */
export function writeE2eProject(
  dir: string,
  options: E2eProjectOptions = {},
): string {
  const pairs = options.pairs ?? STAND_IN_PAIRS;
  const write = (relative: string, content: string) => {
    const file = path.join(dir, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };

  write('e2e.config.ts', 'export default { targets: [] };\n');
  write(
    'package.json',
    `${JSON.stringify(
      {
        dependencies: {
          '@e2e-dev/mobile': STAND_IN_VERSIONS.mobile,
          e2e: STAND_IN_VERSIONS.e2e,
        },
        name: 'stand-in-project',
        private: true,
        type: 'module',
      },
      null,
      2,
    )}\n`,
  );
  if (options.lock !== false) {
    write(
      'package-lock.json',
      `${JSON.stringify(
        options.lock ?? {
          lockfileVersion: 3,
          name: 'stand-in-project',
          packages: {
            '': { name: 'stand-in-project' },
            'node_modules/@e2e-dev/mobile': {
              version: STAND_IN_VERSIONS.mobile,
            },
            'node_modules/agent-device': {
              version: STAND_IN_VERSIONS.agentDevice,
            },
            'node_modules/e2e': { version: STAND_IN_VERSIONS.e2e },
          },
        },
        null,
        2,
      )}\n`,
    );
  }

  for (const file of new Set(pairs.map((pair) => pair.file))) {
    write(file, `// ${file}\n`);
  }

  for (const [relative, content] of Object.entries(options.files ?? {})) {
    write(relative, content);
  }

  if (options.installed !== false) {
    write(
      'node_modules/e2e/package.json',
      JSON.stringify({
        bin: { e2e: './bin.mjs' },
        name: 'e2e',
        type: 'module',
        version: options.installed ?? STAND_IN_VERSIONS.e2e,
      }),
    );
    write('node_modules/e2e/bin.mjs', STAND_IN_BIN);
    write(
      'node_modules/e2e/pairs.json',
      JSON.stringify(
        pairs.map((pair) => ({
          disposition: pair.disposition ?? 'run',
          file: pair.file,
          id: standInId(pair),
          kind: pair.kind ?? 'test',
          ...(pair.serialId ? { serialId: pair.serialId } : {}),
          source: { column: 1, file: pair.file, line: pair.line },
          tags: pair.tags ?? [],
          target: pair.target,
          title: pair.titlePath.at(-1),
          titlePath: pair.titlePath,
        })),
      ),
    );
  }

  return dir;
}

export interface ListCall {
  args: string[];
  cwd: string;
  /** The name of every variable in the stand-in's environment, sorted. */
  names: string[];
  probe: null | string;
  /** The values of the variables a run or a runner sets, where set. */
  values: Record<string, string>;
}

/** How the stand-in was last called in a project. */
export function lastListCall(dir: string): ListCall {
  return JSON.parse(
    fs.readFileSync(path.join(dir, 'node_modules/e2e/last-call.json'), 'utf8'),
  ) as ListCall;
}

/**
 * The variables of this machine a command started in a project may have
 * (`src/services/e2e/child-env.ts`), written out again here so that a name
 * added there shows up as a failing test and is looked at.
 */
export const HOST_CHILD_NAMES = [
  'HOME',
  'PATH',
  'TMPDIR',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
];

/** What a runner sets for a run, and the list is given too. */
export const RUNNER_CONSTANTS = {
  CI: '1',
  DCD_E2E_HOSTED: '1',
  E2E_TELEMETRY_DISABLED: '1',
  NO_COLOR: '1',
};
