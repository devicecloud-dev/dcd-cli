import { parseBuffer } from 'bplist-parser';
import { open, readFile, rm } from 'node:fs/promises';
import * as path from 'node:path';
import type { Readable } from 'node:stream';
import StreamZip from 'node-stream-zip';
import { parse } from 'plist';

import { readManifestPackage } from '../utils/android-manifest.js';

export type CpuArchitecture = 'arm' | 'x86';

export interface TAppMetadata {
  /** APK only: the native ABIs shipped under `lib/<abi>/`, sorted. */
  abis?: string[];
  appId: string;
  /**
   * The CPU families the app can run on. APK: see `apkArchitectures`. iOS:
   * the slices in the main executable, see `machOArchitectures`. Left out when
   * an iOS executable can't be read.
   */
  architectures?: CpuArchitecture[];
  platform: 'android' | 'ios';
}

/**
 * Interface for platform-specific metadata extractors
 */
export interface IMetadataExtractor {
  canHandle(filePath: string): boolean;
  extract(filePath: string): Promise<TAppMetadata>;
}

/**
 * Parses an Info.plist buffer (XML, UTF-8 BOM'd XML, or binary bplist).
 * Shared by the .app and .zip extractors.
 */
function parseInfoPlist(buffer: Buffer): {
  CFBundleExecutable?: string;
  CFBundleIdentifier: string;
} {
  let data;
  const bufferType = buffer[0];
  // 60 = '<' (XML plist), 239 = UTF-8 BOM, 98 = 'b' (binary "bplist")
  if (bufferType === 60 || bufferType === 239) {
    data = parse(buffer.toString());
  } else if (bufferType === 98) {
    data = parseBuffer(buffer)[0];
  } else {
    throw new Error('Unknown plist buffer type.');
  }

  return data;
}

/**
 * How many bytes of an iOS executable to read. A fat header is 8 bytes plus
 * 20 (or 32) per slice, and a thin header puts the CPU type at byte 4, so
 * this covers any real binary many times over.
 */
export const MACH_O_HEADER_BYTES = 4096;

const CPU_ARCH_ABI64 = 0x01_00_00_00;
const CPU_TYPE_X86 = 7;
const CPU_TYPE_ARM = 12;

function cpuFamily(cpuType: number): CpuArchitecture | undefined {
  switch (cpuType & ~CPU_ARCH_ABI64) {
    case CPU_TYPE_ARM: {
      return 'arm';
    }

    case CPU_TYPE_X86: {
      return 'x86';
    }

    default: {
      return undefined;
    }
  }
}

/**
 * The CPU families in a Mach-O executable, from the start of the file: one
 * for a thin binary, one per slice for a fat (universal) one. Undefined when
 * the bytes are not a Mach-O header we know.
 *
 * WHY: an iOS simulator build with only an x86_64 slice runs under Rosetta on
 * an Apple Silicon Mac. Apple drops general-purpose Rosetta in macOS 28, so
 * the platform needs to know which uploads have no arm64 slice before its
 * hosts move there. Simulator and device arm64 slices share a CPU type; a
 * device-only build never reaches a simulator, so `arm` is enough.
 */
export function machOArchitectures(header: Buffer): CpuArchitecture[] | undefined {
  if (header.length < 8) return undefined;
  const found = new Set<CpuArchitecture>();
  const magicBE = header.readUInt32BE(0);

  if (magicBE === 0xca_fe_ba_be || magicBE === 0xca_fe_ba_bf) {
    // Fat header: big-endian, then one fat_arch (20 bytes) or fat_arch_64
    // (32 bytes) per slice, each starting with its CPU type.
    const stride = magicBE === 0xca_fe_ba_be ? 20 : 32;
    const count = header.readUInt32BE(4);
    if (count === 0 || 8 + count * stride > header.length) return undefined;
    for (let i = 0; i < count; i++) {
      const family = cpuFamily(header.readUInt32BE(8 + i * stride));
      if (family) found.add(family);
    }
  } else {
    // Thin header: 0xfeedface / 0xfeedfacf, stored little-endian on every
    // CPU Apple ships, with the CPU type straight after the magic.
    const magicLE = header.readUInt32LE(0);
    if (magicLE !== 0xfe_ed_fa_ce && magicLE !== 0xfe_ed_fa_cf) return undefined;
    const family = cpuFamily(header.readUInt32LE(4));
    if (family) found.add(family);
  }

  return (['arm', 'x86'] as const).filter((arch) => found.has(arch));
}

/** The first `bytes` bytes of a file, or fewer if it is shorter. */
async function readFileStart(filePath: string, bytes: number): Promise<Buffer> {
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** The first `bytes` bytes of a zip entry, without inflating the rest of it. */
async function readZipEntryStart(
  zip: InstanceType<typeof StreamZip.async>,
  name: string,
  bytes: number,
): Promise<Buffer> {
  // node-stream-zip types it as NodeJS.ReadableStream; it is a Readable.
  const stream = (await zip.stream(name)) as Readable;
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of stream) {
      const buffer = chunk as Buffer;
      chunks.push(buffer);
      total += buffer.length;
      if (total >= bytes) break;
    }
  } finally {
    stream.destroy();
  }

  return Buffer.concat(chunks).subarray(0, bytes);
}

/** Adds `architectures` when the executable's header can be read. */
async function withArchitectures(
  metadata: TAppMetadata,
  readHeader: () => Promise<Buffer>,
): Promise<TAppMetadata> {
  try {
    const architectures = machOArchitectures(await readHeader());
    return architectures ? { ...metadata, architectures } : metadata;
  } catch {
    // Unknown is fine: the platform treats a missing value as "runs anywhere".
    return metadata;
  }
}

const ABI_ARCHITECTURE: Record<string, CpuArchitecture> = {
  armeabi: 'arm',
  'armeabi-v7a': 'arm',
  'arm64-v8a': 'arm',
  x86: 'x86',
  x86_64: 'x86',
};

/** The native ABIs in an APK: each `lib/<abi>/` directory that holds a file. */
export function apkAbis(entryNames: string[]): string[] {
  const abis = new Set<string>();
  for (const name of entryNames) {
    const match = /^lib\/([^/]+)\/[^/]+$/.exec(name);
    if (match) abis.add(match[1]);
  }

  return [...abis].sort();
}

/**
 * The CPU families an APK can run on, from its native ABIs. An APK with no
 * native code runs on both. ABIs outside arm and x86 (mips, riscv64) are
 * ignored, so an APK that ships only those gets an empty list.
 */
export function apkArchitectures(abis: string[]): CpuArchitecture[] {
  if (abis.length === 0) return ['arm', 'x86'];
  const found = new Set(abis.map((abi) => ABI_ARCHITECTURE[abi]).filter(Boolean));
  return (['arm', 'x86'] as const).filter((arch) => found.has(arch));
}

/**
 * Extracts metadata from Android APK files
 */
export class AndroidMetadataExtractor implements IMetadataExtractor {
  canHandle(filePath: string): boolean {
    return filePath.endsWith('.apk');
  }

  async extract(filePath: string): Promise<TAppMetadata> {
    const zip = new StreamZip.async({ file: filePath });
    try {
      const manifest = await zip.entryData('AndroidManifest.xml');
      const abis = apkAbis(Object.keys(await zip.entries()));
      return {
        abis,
        appId: readManifestPackage(manifest),
        architectures: apkArchitectures(abis),
        platform: 'android',
      };
    } finally {
      await zip.close().catch(() => {});
    }
  }
}

/**
 * The entry that marks an APK as shipping the Flutter engine: the x86_64
 * build, the one an emulator loads. Must match FLUTTER_ENGINE_ENTRY in the
 * dcd API (api/src/apps/uploads/flutter-detection.ts).
 */
export const FLUTTER_ENGINE_ENTRY = 'lib/x86_64/libflutter.so';

/**
 * Whether the APK at `apkPath` ships the Flutter engine, read from the zip's
 * central directory. The API works this out itself for a plaintext binary
 * but can't see inside an encrypted one, so an encrypted upload sends the
 * verdict in its metadata (dcd#1138). Without it a Flutter app runs on the
 * lavapipe renderer, which crashes it.
 *
 * Same rule as the API, which byte-searches the central directory for the
 * entry name, so a name that contains it counts too: an APK then gets the
 * same renderer whether or not it was encrypted. Undefined when the APK
 * can't be read, which the API also treats as unknown.
 */
export async function detectFlutterEngine(
  apkPath: string,
): Promise<boolean | undefined> {
  const zip = new StreamZip.async({ file: apkPath });
  try {
    const names = Object.keys(await zip.entries());
    return names.some((name) => name.includes(FLUTTER_ENGINE_ENTRY));
  } catch {
    return undefined;
  } finally {
    await zip.close().catch(() => {});
  }
}

/**
 * Extracts metadata from iOS .app directories
 */
export class IosAppMetadataExtractor implements IMetadataExtractor {
  canHandle(filePath: string): boolean {
    return filePath.endsWith('.app');
  }

  async extract(filePath: string): Promise<TAppMetadata> {
    const infoPlistPath = path.normalize(path.join(filePath, 'Info.plist'));
    const buffer = await readFile(infoPlistPath);
    const data = parseInfoPlist(buffer);
    const metadata: TAppMetadata = { appId: data.CFBundleIdentifier, platform: 'ios' };
    const executable = data.CFBundleExecutable;
    if (!executable) return metadata;
    return withArchitectures(metadata, () =>
      readFileStart(path.join(filePath, executable), MACH_O_HEADER_BYTES),
    );
  }
}

/**
 * Extracts metadata from iOS .zip files containing .app bundles
 */
export class IosZipMetadataExtractor implements IMetadataExtractor {
  canHandle(filePath: string): boolean {
    return filePath.endsWith('.zip');
  }

  async extract(filePath: string): Promise<TAppMetadata> {
    const zip = new StreamZip.async({ file: filePath });
    try {
      // The first Info.plist in the shallowest directory is the app's own;
      // deeper ones belong to frameworks and plugins inside it.
      const entries = Object.values(await zip.entries());
      const infoPlist = entries
        .filter((e) => e.name.endsWith('.app/Info.plist'))
        .sort((a, b) => a.name.split('/').length - b.name.split('/').length)[0];

      if (!infoPlist) {
        throw new Error('Failed to find info plist');
      }

      const data = parseInfoPlist(await zip.entryData(infoPlist.name));
      const metadata: TAppMetadata = {
        appId: data.CFBundleIdentifier,
        platform: 'ios',
      };
      const executable = data.CFBundleExecutable;
      if (!executable) return metadata;
      const executableEntry = path.posix.join(
        path.posix.dirname(infoPlist.name),
        executable,
      );
      return await withArchitectures(metadata, () =>
        readZipEntryStart(zip, executableEntry, MACH_O_HEADER_BYTES),
      );
    } finally {
      await zip.close().catch(() => {});
    }
  }
}

/**
 * Extracts metadata from Expo iOS .tar.gz archives by extracting the
 * archive to a temp directory, finding the .app bundle inside, then
 * delegating to IosAppMetadataExtractor.
 */
export class ExpoTarGzMetadataExtractor implements IMetadataExtractor {
  canHandle(filePath: string): boolean {
    return filePath.endsWith('.tar.gz');
  }

  async extract(filePath: string): Promise<TAppMetadata> {
    const { extractTarGz, findAppBundle } = await import('../utils/expo.js');
    const extractDir = await extractTarGz(filePath, false);
    try {
      const appPath = await findAppBundle(extractDir);
      const iosExtractor = new IosAppMetadataExtractor();
      return await iosExtractor.extract(appPath);
    } finally {
      await rm(extractDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * Service for extracting app metadata from various file formats
 */
export class MetadataExtractorService {
  private extractors: IMetadataExtractor[] = [
    new AndroidMetadataExtractor(),
    new ExpoTarGzMetadataExtractor(),
    new IosZipMetadataExtractor(),
    new IosAppMetadataExtractor(),
  ];

  /**
   * Extract app metadata from a file
   * @param filePath - Path to the app file (.apk, .app, or .zip)
   * @returns App metadata or undefined if extraction fails
   */
  async extract(filePath: string): Promise<TAppMetadata | undefined> {
    const extractor = this.extractors.find((e) => e.canHandle(filePath));
    if (!extractor) {
      return undefined;
    }

    try {
      return await extractor.extract(filePath);
    } catch {
      console.warn(
        'Failed to extract app metadata, please share with support@devicecloud.dev so we can improve our parsing.',
      );
      return undefined;
    }
  }
}
