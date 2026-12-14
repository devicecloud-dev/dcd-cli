/**
 * What of an e2e project is uploaded for `dcd cloud --framework e2e`.
 *
 * The whole project goes, because a test may import any file of it. So the
 * rules here are about what must never go:
 *
 * - `node_modules`: the runner installs from the lockfile;
 * - files that usually hold secrets (`.env*`, `.npmrc`, keys and keystores);
 * - e2e's own output (`.e2e/`), but for its replay cache (`.e2e/cache/`);
 * - links, which could point anywhere on this machine.
 *
 * Inside a git work tree the starting set is what git would add: tracked files
 * plus untracked ones that no ignore rule covers. That keeps build output,
 * local scratch files and anything else the project already ignores out of the
 * upload. Elsewhere it is every file in the folder.
 *
 * `--dry-run` prints the result, so it can be checked before anything is sent.
 */
import { execFile } from 'node:child_process';
import { lstat, readdir } from 'node:fs/promises';
import * as path from 'node:path';
import * as yazl from 'yazl';

import { CliError } from '../../utils/cli.js';
import { hostChildEnv } from './child-env.js';

export type LeftOutReason =
  | 'dependencies'
  | 'e2e output'
  | 'link'
  | 'may hold secrets'
  | 'version control';

export interface ProjectFile {
  /** Relative to the project folder, with forward slashes. */
  path: string;
  bytes: number;
}

export interface ProjectFileSet {
  files: ProjectFile[];
  /** What was left out and why. A folder left out whole is listed once, with a trailing slash. */
  leftOut: Array<{ path: string; why: LeftOutReason }>;
  /** Where the starting set came from. */
  from: 'folder' | 'git';
}

/** File names that usually hold a credential. Matched on the name alone. */
const SECRET_NAMES: readonly RegExp[] = [
  /^\.env(\..*)?$/i,
  /^\.envrc$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)$/i,
  /\.(pem|key|p8|p12|pfx|jks|keystore|mobileprovision)$/i,
];

/**
 * Why a path is never uploaded, and the folder to report when the whole folder
 * is the reason. Undefined: it may go.
 */
export function leftOutReason(
  relativePath: string,
): { why: LeftOutReason; folder?: string } | undefined {
  const segments = relativePath.split('/');
  const name = segments[segments.length - 1];

  const modules = segments.indexOf('node_modules');
  if (modules !== -1 && modules < segments.length - 1) {
    return {
      folder: `${segments.slice(0, modules + 1).join('/')}/`,
      why: 'dependencies',
    };
  }

  const vcs = segments.indexOf('.git');
  if (vcs !== -1 && vcs < segments.length - 1) {
    return { folder: `${segments.slice(0, vcs + 1).join('/')}/`, why: 'version control' };
  }

  if (segments[0] === '.e2e' && segments.length > 1 && segments[1] !== 'cache') {
    return { folder: '.e2e/', why: 'e2e output' };
  }

  if (SECRET_NAMES.some((pattern) => pattern.test(name))) {
    return { why: 'may hold secrets' };
  }

  return undefined;
}

/**
 * A repository's own configuration can name a command for git to run while it
 * lists files (`core.fsmonitor`), and the project folder is not this machine's
 * to trust: through the MCP server an agent picks it. So that setting is off
 * for this call, and git gets the short environment every command started in
 * the project gets (`child-env.ts`), which still has the home folder its
 * global ignore file is found from.
 */
const gitFiles = (root: string): Promise<string[] | undefined> =>
  new Promise((resolve) => {
    execFile(
      'git',
      [
        '-c',
        'core.fsmonitor=false',
        '-C',
        root,
        'ls-files',
        '-z',
        '--cached',
        '--others',
        '--exclude-standard',
      ],
      { env: hostChildEnv(), maxBuffer: 256 * 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        // No git, or not a work tree: the folder is read as it is.
        if (error) resolve(undefined);
        else resolve(stdout.split('\0').filter(Boolean));
      },
    );
  });

/** Every file under the folder, without going into what is never uploaded. */
async function walk(root: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        // The two big trees are not read at all. One stand-in file reports
        // the folder, so it is listed as left out. (`.e2e` is read: its
        // `cache` folder goes.)
        const reason = leftOutReason(`${relative}/x`);
        if (
          reason?.folder === `${relative}/` &&
          (reason.why === 'dependencies' || reason.why === 'version control')
        ) {
          found.push(`${relative}/x`);
          continue;
        }

        await visit(path.join(dir, entry.name), relative);
      } else {
        found.push(relative);
      }
    }
  };

  await visit(root, '');
  return found;
}

/**
 * The files of a project that would be uploaded, and those left out.
 * `required` are files the run cannot do without (the config, `package.json`,
 * the lockfile): they go even when git ignores them.
 */
export async function listProjectFiles(
  root: string,
  required: readonly string[],
  deps: { git?: (root: string) => Promise<string[] | undefined> } = {},
): Promise<ProjectFileSet> {
  const tracked = await (deps.git ?? gitFiles)(root);
  const candidates = [...new Set([...(tracked ?? (await walk(root))), ...required])].sort();

  const files: ProjectFile[] = [];
  const leftOut = new Map<string, LeftOutReason>();
  for (const candidate of candidates) {
    const relative = candidate.split(path.sep).join('/');
    const reason = leftOutReason(relative);
    if (reason) {
      leftOut.set(reason.folder ?? relative, reason.why);
      continue;
    }

    let stats;
    try {
      stats = await lstat(path.join(root, relative));
    } catch {
      // In git's index but gone from disk.
      continue;
    }

    if (stats.isSymbolicLink()) {
      leftOut.set(relative, 'link');
      continue;
    }

    // A submodule, a socket: nothing a zip entry can hold.
    if (!stats.isFile()) continue;
    files.push({ bytes: stats.size, path: relative });
  }

  for (const name of required) {
    if (!files.some((file) => file.path === name)) {
      throw new CliError(
        `The e2e project's ${name} cannot be uploaded (it is a link, or not a file). The run needs it.`,
      );
    }
  }

  return {
    files,
    from: tracked ? 'git' : 'folder',
    leftOut: [...leftOut].map(([file, why]) => ({ path: file, why })),
  };
}

/** The project as a zip, each file under its path inside the project. */
export async function zipProjectFiles(
  root: string,
  files: readonly ProjectFile[],
): Promise<Buffer> {
  const zipfile = new yazl.ZipFile();
  for (const file of files) {
    zipfile.addFile(path.join(root, file.path), file.path);
  }

  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    zipfile.outputStream.on('data', (chunk: Buffer) => chunks.push(chunk));
    zipfile.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
    zipfile.outputStream.on('error', reject);
    zipfile.on('error', reject);
    zipfile.end();
  });
}

export const formatBytes = (bytes: number): string =>
  bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
