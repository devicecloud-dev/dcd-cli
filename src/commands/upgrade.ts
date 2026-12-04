/**
 * `dcd upgrade` — in-place replace of the standalone binary.
 *
 * Only meaningful for the bun-compiled binary install. npm-installed users
 * are redirected to `npm install -g`. Fetches the latest version from the
 * release manifest, then the release's SHA256SUMS and SHA256SUMS.sig, and
 * checks the signature against the release keys built into this binary
 * (src/config/release-keys.ts) before trusting any checksum in it. Only then
 * does it download the matching binary, compare its SHA-256 with the signed
 * list, and atomically rename it over the running executable (the old inode
 * stays alive until the process exits). The download host is not trusted: a
 * mirror set with DCD_DOWNLOAD_BASE works as long as it serves the same files.
 */
import { createHash } from 'node:crypto';
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  renameSync,
  unlinkSync,
} from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { defineCommand } from 'citty';

import type { ReleaseKey, ReleaseSignatureAlg } from '../config/release-keys.js';
import { jsonFlag } from '../config/flags/output.flags.js';
import { type ReleaseChannel, VersionService } from '../services/version.service.js';
import {
  CliError,
  getCliVersion,
  getInstallMethod,
  logger,
} from '../utils/cli.js';
import {
  RELEASE_METADATA_MAX_BYTES,
  RELEASE_VERSION_RE,
  SIGNATURE_FILE_NAME,
  isPrerelease,
  parseSums,
  verifyReleaseSignature,
} from '../utils/release-signature.js';
import { colors } from '../utils/styling.js';
import { ui } from '../utils/ui.js';

const DEFAULT_DOWNLOAD_BASE = 'https://get.devicecloud.dev';

// Maps `${process.platform}-${process.arch}` to the GitHub Release asset filename
// produced by scripts/build-binaries.mjs. Keys must stay in sync with that script.
const ASSET_BY_PLATFORM: Record<string, string> = {
  'darwin-arm64': 'dcd-darwin-arm64',
  'darwin-x64': 'dcd-darwin-x64',
  'linux-arm64': 'dcd-linux-arm64',
  'linux-x64': 'dcd-linux-x64',
  'win32-x64': 'dcd-windows-x64.exe',
};

export const upgradeCommand = defineCommand({
  meta: {
    name: 'upgrade',
    description: 'Upgrade dcd in place to the latest released version',
  },
  args: {
    json: jsonFlag,
  },
  async run({ args }) {
    const json = Boolean(args.json);
    const out = (m: string) => {
      if (!json) logger.log(m);
    };

    if (getInstallMethod() !== 'binary') {
      throw new CliError(
        '`dcd upgrade` only applies to the standalone binary install. ' +
          'Run: npm install -g @devicecloud.dev/dcd@latest',
      );
    }

    const current = getCliVersion();
    const versionService = new VersionService();
    const result = await versionService.checkLatestCliVersion(current);

    if (!result.ok) {
      throw new CliError(
        `Could not reach the update manifest (${result.error}). Check your network connection and try again.`,
      );
    }

    // Reachable, but nothing published on this channel yet (e.g. a stable
    // install while only betas exist). Not an error — just nothing to do.
    if (result.version === null) {
      if (json) {
        logger.json({ status: 'NO_RELEASE', current, channel: result.channel });
        return;
      }
      logger.log(
        ui.info(`No newer release available on the ${result.channel} channel.`),
      );
      return;
    }

    const latest = resolveUpgradeVersion(result.version, result.channel);
    if (!versionService.isOutdated(current, latest)) {
      if (json) {
        logger.json({ status: 'UP_TO_DATE', current, latest, channel: result.channel });
        return;
      }
      logger.log(
        ui.success(`Already on the latest version (${colors.highlight(current)})`),
      );
      return;
    }

    const platformKey = `${process.platform}-${process.arch}`;
    const asset = ASSET_BY_PLATFORM[platformKey];
    if (!asset) {
      throw new CliError(
        `No binary published for ${platformKey}. Supported platforms: ${Object.keys(
          ASSET_BY_PLATFORM,
        ).join(', ')}`,
      );
    }

    if (process.platform === 'win32') {
      // Windows can't replace a running .exe; defer to a re-run of the installer.
      const base = process.env.DCD_DOWNLOAD_BASE ?? DEFAULT_DOWNLOAD_BASE;
      // Prerelease users need the beta channel opt-in or the installer resolves
      // the (currently non-existent) stable release.
      const betaHint = result.channel === 'beta' ? '$env:DCD_BETA=1; ' : '';
      throw new CliError(
        `Automatic upgrade on Windows is not yet supported. Re-run the installer:\n  ${betaHint}irm ${base}/install.ps1 | iex`,
      );
    }

    const base = process.env.DCD_DOWNLOAD_BASE ?? DEFAULT_DOWNLOAD_BASE;
    const execPath = process.execPath;

    out(ui.info(`Upgrading ${colors.highlight(current)} → ${colors.highlight(latest)}`));
    out(ui.note(`  ${base}/download/${latest}/${asset}`));

    let installed: InstallReleaseResult;
    try {
      installed = await installRelease({ asset, base, destination: execPath, version: latest });
    } catch (e) {
      throw new CliError(
        `Upgrade failed: ${(e as Error).message}. The existing binary at ${execPath} was not modified.`,
      );
    }

    if (json) {
      logger.json({
        status: 'UPGRADED',
        current,
        latest,
        channel: result.channel,
        signature: { keyIds: installed.keyIds },
      });
      return;
    }
    out(ui.note(`  Signature verified (${installed.keyIds.join(', ')})`));
    logger.log(ui.success(`Upgraded to ${colors.highlight(latest)}`));
  },
});

/**
 * Normalises the manifest's version (no leading `v`) and refuses anything that
 * isn't a release version, or a prerelease offered on the stable channel.
 */
export function resolveUpgradeVersion(version: string, channel: ReleaseChannel): string {
  const normalised = version.replace(/^v/, '');
  if (!RELEASE_VERSION_RE.test(normalised)) {
    throw new CliError(`The update manifest returned an invalid version ('${version}').`);
  }
  if (channel === 'stable' && isPrerelease(normalised)) {
    throw new CliError(
      `The update manifest offered prerelease ${normalised} on the stable channel. Not upgrading.`,
    );
  }
  return normalised;
}

export interface InstallReleaseOptions {
  asset: string;
  base: string;
  /** The file to replace, normally process.execPath. */
  destination: string;
  fetchImpl?: typeof fetch;
  /** Overrides for tests; production uses the keys built into this binary. */
  keys?: Readonly<Record<string, ReleaseKey>>;
  requiredAlgs?: readonly ReleaseSignatureAlg[];
  /** Without a leading `v`. */
  version: string;
}

export interface InstallReleaseResult {
  keyIds: string[];
}

/**
 * Downloads `asset` of release `version` from `base` and replaces
 * `destination` with it, only after the release signature and the binary's
 * SHA-256 both check out. Throws with a user-facing message otherwise, and
 * leaves `destination` untouched.
 */
export async function installRelease(options: InstallReleaseOptions): Promise<InstallReleaseResult> {
  const { asset, base, destination, version } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const releaseUrl = `${base}/download/${version}`;
  const notPublished = (file: string) =>
    new Error(
      `release ${version} has no ${file} yet, so it may still be publishing. Try again in a few minutes`,
    );

  const sums = await fetchSmall(`${releaseUrl}/SHA256SUMS`, fetchImpl);
  if (!sums) throw notPublished('SHA256SUMS');
  const sigFile = await fetchSmall(`${releaseUrl}/${SIGNATURE_FILE_NAME}`, fetchImpl);
  if (!sigFile) throw notPublished(SIGNATURE_FILE_NAME);

  const verified = verifyReleaseSignature({
    keys: options.keys,
    requiredAlgs: options.requiredAlgs,
    sigFile,
    sums,
    version,
  });
  if (!verified.ok) {
    throw new Error(`release ${version} failed its signature check (${verified.reason}), so it was not installed`);
  }

  const expected = parseSums(sums).find((entry) => entry.asset === asset)?.sha256;
  if (!expected) throw new Error(`SHA256SUMS has no entry for ${asset}`);

  const tmpPath = `${destination}.new`;
  try {
    await downloadToFile(`${releaseUrl}/${asset}`, tmpPath, fetchImpl);
    const actual = await sha256File(tmpPath);
    if (expected !== actual) {
      throw new Error(`Checksum mismatch for ${asset}: expected ${expected}, got ${actual}`);
    }
    chmodSync(tmpPath, 0o755);
    // rename is atomic on the same filesystem; on POSIX the running process
    // keeps the old inode open until exit, so this is safe to do mid-run.
    renameSync(tmpPath, destination);
  } catch (e) {
    safeUnlink(tmpPath);
    throw e;
  }
  return { keyIds: verified.keyIds };
}

/** Fetches a small release file. Returns null on 404; throws on anything else that isn't a 2xx. */
async function fetchSmall(url: string, fetchImpl: typeof fetch): Promise<null | Uint8Array> {
  const res = await fetchImpl(url, { redirect: 'follow' });
  if (res.status === 404) return null;
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} fetching ${url}`);
  const tooBig = () => new Error(`${url} is larger than ${RELEASE_METADATA_MAX_BYTES} bytes`);
  if (Number(res.headers.get('content-length') ?? 0) > RELEASE_METADATA_MAX_BYTES) throw tooBig();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > RELEASE_METADATA_MAX_BYTES) {
      await reader.cancel();
      throw tooBig();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

async function downloadToFile(url: string, dest: string, fetchImpl: typeof fetch): Promise<void> {
  const res = await fetchImpl(url, { redirect: 'follow' });
  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  // Node 22 exposes Readable.fromWeb for piping a WHATWG ReadableStream.
  await pipeline(
    Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]),
    createWriteStream(dest),
  );
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

function safeUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Best-effort cleanup; failure here would only leave a .new file.
  }
}

export default upgradeCommand;
