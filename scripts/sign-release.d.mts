// Types for scripts/sign-release.mjs, which test/unit/release-signature.test.ts imports.

export const RELEASE_MESSAGE_HEADER: string;
export const SIGNATURE_FILE_HEADER: string;

export const SIGNERS: ReadonlyArray<{
  alg: 'ecdsa-p256-sha256' | 'ml-dsa-65';
  env: string;
  idPart: string;
  keyType: string;
}>;

export function releaseMessage(version: string, sumsSha256: string): Buffer;

export function signRelease(options: {
  channel: 'beta' | 'stable';
  keys: { keyId: string; privateKeyPem: string }[];
  publicKeyPem: (keyId: string) => string;
  sums: Buffer;
  version: string;
}): string;
