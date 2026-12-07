/**
 * Public keys that sign the standalone release binaries.
 *
 * Every release carries `SHA256SUMS.sig` next to `SHA256SUMS`. `dcd upgrade`
 * accepts a release only when it has a valid signature from one of these keys
 * for every algorithm in REQUIRED_RELEASE_ALGS (see src/utils/release-signature.ts).
 * The same keys are committed as PEM files in release-keys/, and install.sh and
 * install.ps1 embed the P-256 ones; test/unit/release-signature.test.ts checks
 * all three copies agree.
 *
 * Scope: a `stable` key may sign any version; a `beta` key may only sign a
 * prerelease (a version with a `-`). Betas are signed in a different CI
 * environment from stable releases, so a beta key can never ship a stable
 * version.
 *
 * Rotation: the `-a` key of each pair signs and `-b` is a standby kept offline.
 * A client only trusts the keys built into it, so a new key must ship in a
 * release signed with a key the installed base already trusts. To rotate, sign
 * with `-b`, then replace `-a` here and in release-keys/.
 */

export type ReleaseSignatureAlg = 'ecdsa-p256-sha256' | 'ml-dsa-65';
export type ReleaseKeyScope = 'beta' | 'stable';

export interface ReleaseKey {
  alg: ReleaseSignatureAlg;
  scope: ReleaseKeyScope;
  /** SubjectPublicKeyInfo, DER, base64. */
  spki: string;
}

/** One classical and one post-quantum signature, both required. */
export const REQUIRED_RELEASE_ALGS: readonly ReleaseSignatureAlg[] = [
  'ecdsa-p256-sha256',
  'ml-dsa-65',
];

export const RELEASE_SIGNING_KEYS: Readonly<Record<string, ReleaseKey>> = {
  'stable-p256-a': {
    alg: 'ecdsa-p256-sha256',
    scope: 'stable',
    spki: [
      'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE7Iv4hlBLgONlWN0yT2EdgndGG/+U',
      'LTc9+6vTMugGeIFxCMzd4Da059Vu06I47NlruFeKaWAhj9R/66zVjs91Bg==',
    ].join(''),
  },
  'stable-p256-b': {
    alg: 'ecdsa-p256-sha256',
    scope: 'stable',
    spki: [
      'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEV89JSdgJbq1LWLOpOA3p1whizFjd',
      'RPaTiHKLd1im7oW8CXLSYRle46Mi6IpSjVeXrflQeXJpswWUFV60+275lQ==',
    ].join(''),
  },
  'stable-mldsa65-a': {
    alg: 'ml-dsa-65',
    scope: 'stable',
    spki: [
      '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',
      'tikfDhwd',
    ].join(''),
  },
  'stable-mldsa65-b': {
    alg: 'ml-dsa-65',
    scope: 'stable',
    spki: [
      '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',
      'f+MhObaH',
    ].join(''),
  },
  'beta-p256-a': {
    alg: 'ecdsa-p256-sha256',
    scope: 'beta',
    spki: [
      'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE8O2oBUy5wLgDZCJvdH74Han/HE4N',
      '5tWijNfL4kIoM3KEfpzGbcVo+i0/tdFF9Of7NdSzBKROdf1rBgAz8sB8UQ==',
    ].join(''),
  },
  'beta-mldsa65-a': {
    alg: 'ml-dsa-65',
    scope: 'beta',
    spki: [
      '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',
      'bwHlJJrd',
    ].join(''),
  },
};
