import { expect } from 'chai';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import yazl from 'yazl';

import {
  AndroidMetadataExtractor,
  apkAbis,
  apkArchitectures,
  IosAppMetadataExtractor,
  IosZipMetadataExtractor,
  machOArchitectures,
  MetadataExtractorService,
} from '../../src/services/metadata-extractor.service.js';

const WIKIPEDIA_APK = path.resolve('test/fixtures/wikipedia.apk');
// Its main executable is x86_64 only (`lipo -archs` says so).
const WIKIPEDIA_IOS_ZIP = path.resolve('test/fixtures/wikipedia.zip');

const CPU_X86_64 = 0x01_00_00_07;
const CPU_ARM64 = 0x01_00_00_0c;

/** A thin 64-bit Mach-O header for one CPU type, padded like a real file. */
function thinMachO(cpuType: number): Buffer {
  const buffer = Buffer.alloc(64);
  buffer.writeUInt32LE(0xfe_ed_fa_cf, 0);
  buffer.writeUInt32LE(cpuType, 4);
  return buffer;
}

/** A fat header with one slice per CPU type. */
function fatMachO(cpuTypes: number[], wide = false): Buffer {
  const stride = wide ? 32 : 20;
  const buffer = Buffer.alloc(8 + cpuTypes.length * stride + 64);
  buffer.writeUInt32BE(wide ? 0xca_fe_ba_bf : 0xca_fe_ba_be, 0);
  buffer.writeUInt32BE(cpuTypes.length, 4);
  for (const [i, cpuType] of cpuTypes.entries()) {
    buffer.writeUInt32BE(cpuType, 8 + i * stride);
  }

  return buffer;
}

function infoPlist(executable?: string): Buffer {
  const exe = executable
    ? `<key>CFBundleExecutable</key><string>${executable}</string>`
    : '';
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>` +
      `<key>CFBundleIdentifier</key><string>com.example.app</string>${exe}` +
      `</dict></plist>`,
  );
}

async function writeZip(
  zipPath: string,
  files: Record<string, Buffer>,
): Promise<void> {
  const zip = new yazl.ZipFile();
  for (const [name, data] of Object.entries(files)) zip.addBuffer(data, name);
  zip.end();
  await new Promise<void>((resolve, reject) => {
    zip.outputStream
      .pipe(fs.createWriteStream(zipPath))
      .on('close', resolve)
      .on('error', reject);
  });
}

describe('AndroidMetadataExtractor', () => {
  const extractor = new AndroidMetadataExtractor();

  it('reports it can handle .apk files', () => {
    expect(extractor.canHandle('/tmp/app.apk')).to.equal(true);
    expect(extractor.canHandle('/tmp/app.zip')).to.equal(false);
    expect(extractor.canHandle('/tmp/app.ipa')).to.equal(false);
  });

  it('extracts the package id from a real APK', async () => {
    const result = await extractor.extract(WIKIPEDIA_APK);
    expect(result).to.deep.equal({
      abis: ['arm64-v8a', 'armeabi-v7a', 'x86', 'x86_64'],
      appId: 'org.wikipedia',
      architectures: ['arm', 'x86'],
      platform: 'android',
    });
  });

  it('rejects when given a file that is not a valid APK', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcd-apk-test-'));
    const fakeApk = path.join(tempDir, 'not-really.apk');
    fs.writeFileSync(fakeApk, 'definitely not an apk');

    let threw = false;
    try {
      await extractor.extract(fakeApk);
    } catch (error) {
      threw = true;
      expect(error).to.be.instanceOf(Error);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    expect(threw, 'expected extract() to throw on invalid APK').to.equal(true);
  });
});

describe('apkAbis', () => {
  it('lists each lib/<abi>/ directory that holds a file, sorted', () => {
    expect(
      apkAbis([
        'AndroidManifest.xml',
        'lib/x86_64/libapp.so',
        'lib/arm64-v8a/libapp.so',
        'lib/arm64-v8a/libother.so',
        'lib/x86/',
        'lib/arm64-v8a/nested/libdeep.so',
        'assets/lib/x86/fake.so',
      ]),
    ).to.deep.equal(['arm64-v8a', 'x86_64']);
  });

  it('is empty for an APK with no native code', () => {
    expect(apkAbis(['AndroidManifest.xml', 'classes.dex'])).to.deep.equal([]);
  });
});

describe('apkArchitectures', () => {
  it('is arm only for arm ABIs', () => {
    expect(apkArchitectures(['arm64-v8a', 'armeabi-v7a'])).to.deep.equal(['arm']);
  });

  it('is x86 only for x86 ABIs', () => {
    expect(apkArchitectures(['x86', 'x86_64'])).to.deep.equal(['x86']);
  });

  it('is both for a fat APK', () => {
    expect(apkArchitectures(['arm64-v8a', 'x86_64'])).to.deep.equal(['arm', 'x86']);
  });

  it('is both when there is no native code', () => {
    expect(apkArchitectures([])).to.deep.equal(['arm', 'x86']);
  });

  it('ignores ABIs outside arm and x86', () => {
    expect(apkArchitectures(['riscv64'])).to.deep.equal([]);
    expect(apkArchitectures(['mips', 'arm64-v8a'])).to.deep.equal(['arm']);
  });
});

describe('MetadataExtractorService (APK path)', () => {
  const service = new MetadataExtractorService();

  it('returns android metadata for a real APK', async () => {
    const result = await service.extract(WIKIPEDIA_APK);
    expect(result).to.deep.equal({
      abis: ['arm64-v8a', 'armeabi-v7a', 'x86', 'x86_64'],
      appId: 'org.wikipedia',
      architectures: ['arm', 'x86'],
      platform: 'android',
    });
  });

  it('returns undefined for an unsupported file extension', async () => {
    const result = await service.extract('/tmp/something.unknown');
    expect(result).to.equal(undefined);
  });

  it('returns undefined (and does not throw) when extraction fails', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcd-apk-test-'));
    const fakeApk = path.join(tempDir, 'broken.apk');
    fs.writeFileSync(fakeApk, 'definitely not an apk');

    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      const result = await service.extract(fakeApk);
      expect(result).to.equal(undefined);
    } finally {
      console.warn = originalWarn;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('machOArchitectures', () => {
  it('reads a thin arm64 binary', () => {
    expect(machOArchitectures(thinMachO(CPU_ARM64))).to.deep.equal(['arm']);
  });

  it('reads a thin x86_64 binary', () => {
    expect(machOArchitectures(thinMachO(CPU_X86_64))).to.deep.equal(['x86']);
  });

  it('reads every slice of a fat binary', () => {
    expect(machOArchitectures(fatMachO([CPU_X86_64, CPU_ARM64]))).to.deep.equal([
      'arm',
      'x86',
    ]);
  });

  it('reads a fat binary with 64-bit slice entries', () => {
    expect(machOArchitectures(fatMachO([CPU_ARM64], true))).to.deep.equal(['arm']);
  });

  it('is undefined for bytes that are not Mach-O', () => {
    expect(machOArchitectures(Buffer.from('#!/bin/sh\necho hi\n'))).to.equal(
      undefined,
    );
    expect(machOArchitectures(Buffer.alloc(4))).to.equal(undefined);
  });

  it('is undefined for a fat header whose slices run past the bytes read', () => {
    const header = fatMachO([CPU_ARM64]);
    header.writeUInt32BE(10_000, 4);
    expect(machOArchitectures(header)).to.equal(undefined);
  });
});

describe('IosZipMetadataExtractor', () => {
  const extractor = new IosZipMetadataExtractor();
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcd-ios-zip-test-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('records the executable of a real x86_64-only simulator build', async () => {
    const result = await extractor.extract(WIKIPEDIA_IOS_ZIP);
    expect(result).to.deep.equal({
      appId: 'org.wikimedia.wikipedia',
      architectures: ['x86'],
      platform: 'ios',
    });
  });

  it('reads the app executable, not a nested framework', async () => {
    const zipPath = path.join(tempDir, 'app.zip');
    await writeZip(zipPath, {
      'Build/Products/My.app/Frameworks/X.framework/Info.plist': infoPlist('X'),
      'Build/Products/My.app/Frameworks/X.framework/X': thinMachO(CPU_X86_64),
      'Build/Products/My.app/Info.plist': infoPlist('My'),
      'Build/Products/My.app/My': fatMachO([CPU_ARM64, CPU_X86_64]),
    });
    const result = await extractor.extract(zipPath);
    expect(result).to.deep.equal({
      appId: 'com.example.app',
      architectures: ['arm', 'x86'],
      platform: 'ios',
    });
  });

  it('leaves architectures out when the executable is missing or unreadable', async () => {
    const missing = path.join(tempDir, 'missing.zip');
    await writeZip(missing, { 'My.app/Info.plist': infoPlist('My') });
    expect(await extractor.extract(missing)).to.deep.equal({
      appId: 'com.example.app',
      platform: 'ios',
    });

    const notMachO = path.join(tempDir, 'script.zip');
    await writeZip(notMachO, {
      'My.app/Info.plist': infoPlist('My'),
      'My.app/My': Buffer.from('#!/bin/sh\n'),
    });
    expect(await extractor.extract(notMachO)).to.deep.equal({
      appId: 'com.example.app',
      platform: 'ios',
    });

    const noKey = path.join(tempDir, 'nokey.zip');
    await writeZip(noKey, { 'My.app/Info.plist': infoPlist() });
    expect(await extractor.extract(noKey)).to.deep.equal({
      appId: 'com.example.app',
      platform: 'ios',
    });
  });

  it('rejects a zip with no app bundle', async () => {
    const zipPath = path.join(tempDir, 'empty.zip');
    await writeZip(zipPath, { 'README.txt': Buffer.from('hi') });
    let threw = false;
    try {
      await extractor.extract(zipPath);
    } catch {
      threw = true;
    }

    expect(threw).to.equal(true);
  });
});

describe('IosAppMetadataExtractor', () => {
  it('records the executable architectures of an .app directory', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcd-ios-app-test-'));
    try {
      const appDir = path.join(tempDir, 'My.app');
      fs.mkdirSync(appDir);
      fs.writeFileSync(path.join(appDir, 'Info.plist'), infoPlist('My'));
      fs.writeFileSync(path.join(appDir, 'My'), thinMachO(CPU_ARM64));
      expect(await new IosAppMetadataExtractor().extract(appDir)).to.deep.equal({
        appId: 'com.example.app',
        architectures: ['arm'],
        platform: 'ios',
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
