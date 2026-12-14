/**
 * The body of an e2e run's submit (`POST /uploads/submitE2eTest`).
 *
 * The app, device, environment and run options are sent as a Maestro run sends
 * them, so the API treats them the same way. What differs is what runs: the
 * project's versions and its tests, in `e2e`. The project zip and the
 * environment are sealed before upload like a flow zip and its environment.
 */
import { createHash } from 'node:crypto';

import {
  type BinaryEnvelope,
  encryptEnv,
  encryptFlowBuffer,
  resolveKekPublicKey,
} from '../../utils/envelope.js';
import type { E2eTestEntry } from './discovery.js';
import type { E2eVersions } from './project.js';

export interface E2eSubmissionConfig {
  androidApiLevel?: string;
  androidDevice?: string;
  androidNoSnapshot?: boolean;
  apiUrl: string;
  appBinaryId: string;
  cancelPrevious?: boolean;
  cliVersion: string;
  deviceLocale?: string;
  disableAnimations?: boolean;
  /** Seal the project zip and the environment before upload. */
  encrypt: boolean;
  entries: readonly E2eTestEntry[];
  /** `KEY=VALUE` pairs, as `-e` gives them. */
  env?: readonly string[];
  googlePlay?: boolean;
  iOSDevice?: string;
  iOSVersion?: string;
  /** `KEY=VALUE` pairs, as `-m` gives them. */
  metadata?: readonly string[];
  name?: string;
  orientation?: string;
  priority?: 'high' | 'low' | 'normal';
  renderEngine?: string;
  report?: string;
  retry?: number;
  runnerType?: string;
  showCrosshairs?: boolean;
  versions: E2eVersions;
  /** The project zip, as `zipProjectFiles` made it. */
  zip: Buffer;
}

/** `KEY=VALUE` pairs as an object. The key is everything before the first `=`. */
export function parseKeyValuePairs(
  pairs: readonly string[],
): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (const pair of pairs) {
    const [key, ...value] = pair.split('=');
    parsed[key] = value.join('=');
  }

  return parsed;
}

export async function buildE2ePayload(config: E2eSubmissionConfig): Promise<{
  /** What to send to `submitE2eTest`, but for the upload's storage reference. */
  body: Record<string, unknown>;
  /** What to upload: the zip, sealed when `encrypt` is on. */
  buffer: Buffer;
}> {
  const envObject = parseKeyValuePairs(config.env ?? []);
  const metadataObject = parseKeyValuePairs(config.metadata ?? []);

  let buffer = config.zip;
  let envToSend: Record<string, unknown> = envObject;
  let enc: BinaryEnvelope | undefined;
  if (config.encrypt) {
    const kek = await resolveKekPublicKey(config.apiUrl);
    if (!kek) {
      throw new Error(
        'Encryption is on but no KEK public key is configured for this API. ' +
          'Set DCD_BINARY_KEK_PUBLIC=<version>:<base64>.',
      );
    }

    const sealed = encryptFlowBuffer(config.zip, kek);
    buffer = sealed.ciphertext;
    enc = sealed.enc;
    // An empty environment has nothing to protect and stays `{}`.
    if (Object.keys(envObject).length > 0) {
      envToSend = { enc: encryptEnv(envObject, kek) };
    }
  }

  // Only what an e2e run reads: the API refuses any other key.
  const runConfig = {
    androidNoSnapshot: config.androidNoSnapshot,
    autoRetriesRemaining: config.retry,
    deviceLocale: config.deviceLocale,
    disableAnimations: config.disableAnimations,
    googlePlay: config.googlePlay ?? false,
    orientation: config.orientation,
    renderEngine: config.renderEngine,
    report: config.report,
    showCrosshairs: config.showCrosshairs,
    version: config.cliVersion,
  };

  const body: Record<string, unknown> = {
    // Of what is uploaded: the sealed zip when encryption is on.
    sha: createHash('sha256').update(buffer).digest('hex'),
    appBinaryId: config.appBinaryId,
    env: JSON.stringify(envToSend),
    ...(enc ? { enc: JSON.stringify(enc) } : {}),
    config: JSON.stringify(runConfig),
    framework: 'e2e',
    e2e: {
      versions: { ...config.versions },
      tests: config.entries.map((entry) => ({
        file: entry.file,
        line: entry.line,
        target: entry.target,
        ids: entry.ids,
        titlePath: entry.titlePath,
        tags: entry.tags,
        ...(entry.serial ? { serial: true } : {}),
      })),
    },
  };

  if (Object.keys(metadataObject).length > 0) {
    body.metadata = JSON.stringify({ userMetadata: metadataObject });
  }

  if (config.cancelPrevious) body.cancelPrevious = 'true';
  if (config.priority && config.priority !== 'normal') {
    body.priority = config.priority;
  }

  for (const [key, value] of Object.entries({
    androidApiLevel: config.androidApiLevel,
    androidDevice: config.androidDevice,
    iOSDevice: config.iOSDevice,
    iOSVersion: config.iOSVersion,
    name: config.name,
    runnerType: config.runnerType,
  })) {
    if (value) body[key] = value;
  }

  return { body, buffer };
}
