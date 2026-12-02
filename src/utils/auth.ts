/**
 * Resolves which credential a command should use and returns the fetch headers
 * to send. Precedence: --api-key flag > DEVICE_CLOUD_API_KEY env > stored
 * Supabase session (refreshed if near expiry). Throws CliError if none found.
 * The headers also carry the CLI's own identity (see clientHeaders).
 *
 * The refresh path writes the rotated tokens back to disk atomically. Callers
 * resolve once per invocation, not per request — except where a process can
 * outlive the session's access token (the MCP server, a long `dcd cloud`
 * poll), which re-checks with isAuthExpiring / refreshAuth below.
 */
import { closeSync, openSync, rmSync, statSync } from 'node:fs';

import {
  CliAuthGateway,
  SessionRefreshError,
} from '../gateways/cli-auth-gateway.js';
import { telemetry } from '../services/telemetry.service.js';
import type { AuthContext } from '../types/domain/auth.types.js';

import { detectCiContext } from './ci.js';
import { CliError, getCliVersion, getRuntime } from './cli.js';
import {
  StoredConfig,
  StoredSession,
  getConfigPath,
  readConfig,
  writeConfig,
} from './config-store.js';

const REFRESH_SKEW_SECONDS = 60;
// Refresh lock tuning: a refresh is a single HTTP round-trip, so anything
// holding the lock longer than this is presumed dead.
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 10_000;
const LOCK_POLL_MS = 250;

export interface ResolveAuthOptions {
  apiKeyFlag: string | undefined;
  /** When true, bypass stored session entirely (for `dcd login` itself). */
  skipSession?: boolean;
  /**
   * When true, ignore the --api-key flag / DEVICE_CLOUD_API_KEY env and
   * resolve straight from the stored session (for `dcd switch-org`, which
   * needs a browser login even when an API key is exported).
   */
  sessionOnly?: boolean;
}

/**
 * Which API key, if any, outranks the stored session — the precedence
 * resolveAuth applies. For the session-only commands (`whoami`, `switch-org`)
 * to say that what they show is not what other commands will authenticate as.
 */
export function apiKeyOverride(
  apiKeyFlag?: string,
): '--api-key' | 'DEVICE_CLOUD_API_KEY' | undefined {
  if (apiKeyFlag?.trim()) return '--api-key';
  if (process.env.DEVICE_CLOUD_API_KEY?.trim()) return 'DEVICE_CLOUD_API_KEY';
  return undefined;
}

/**
 * Who is calling, sent with every request next to the credential: the API
 * targets notices by it and records it on each upload and binary.
 * The runtime tells the standalone binary (`bun`) from the npm package
 * (`node`) at the same version.
 * The CI headers are sent only when a DCD wrapper forwarded them or the
 * provider could be inferred.
 */
function clientHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'x-dcd-cli-version': getCliVersion(),
    'x-dcd-cli-runtime': getRuntime(),
  };
  const ci = detectCiContext();
  if (ci.provider) headers['x-dcd-ci-provider'] = ci.provider;
  if (ci.wrapperVersion) headers['x-dcd-ci-wrapper-version'] = ci.wrapperVersion;
  return headers;
}

export async function resolveAuth(
  opts: ResolveAuthOptions,
): Promise<AuthContext> {
  if (!opts.sessionOnly) {
    const flag = opts.apiKeyFlag?.trim();
    if (flag) {
      const auth: AuthContext = {
        mode: 'apiKey',
        headers: { ...clientHeaders(), 'x-app-api-key': flag },
      };
      telemetry.configure({ auth });
      return auth;
    }

    const env = process.env.DEVICE_CLOUD_API_KEY?.trim();
    if (env) {
      const auth: AuthContext = {
        mode: 'apiKey',
        headers: { ...clientHeaders(), 'x-app-api-key': env },
      };
      telemetry.configure({ auth });
      return auth;
    }
  }

  if (opts.skipSession) {
    throw missingCredentialsError();
  }

  let config = readConfig();
  if (!config?.session) {
    throw missingCredentialsError();
  }

  const now = Math.floor(Date.now() / 1000);
  let session = config.session;

  if (session.expires_at <= now + REFRESH_SKEW_SECONDS) {
    ({ config, session } = await refreshSessionWithLock(config));
  }

  if (!config.current_org_id) {
    throw new CliError(
      'No active organization set. Run `dcd switch-org <slug>` to pick one.',
    );
  }

  const auth: AuthContext = {
    mode: 'bearer',
    accessToken: session.access_token,
    env: config.env,
    expiresAt: session.expires_at,
    orgId: config.current_org_id,
    userEmail: session.user_email,
    headers: {
      ...clientHeaders(),
      authorization: `Bearer ${session.access_token}`,
      'x-dcd-org': config.current_org_id,
    },
  };
  telemetry.configure({ auth, apiUrl: config.api_url });
  return auth;
}

/**
 * True when a `dcd login` (bearer) context's access token has expired or will
 * within the refresh window. API-key contexts never expire.
 */
export function isAuthExpiring(
  auth: AuthContext,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  return (
    auth.mode === 'bearer' &&
    auth.expiresAt !== undefined &&
    auth.expiresAt <= nowSeconds + REFRESH_SKEW_SECONDS
  );
}

/**
 * Keep a long-running command's credential usable. An API-key context, or a
 * session that isn't near expiry, comes back unchanged. Otherwise the stored
 * session is re-read and, if it is expiring too, refreshed under the same lock
 * resolveAuth uses — so a session another `dcd` process has already rotated
 * is picked up rather than raced for.
 *
 * Only the token changes: the org the command started with is kept, so an
 * org switched in another terminal mid-run can't redirect an in-flight poll
 * at an upload that org doesn't own.
 *
 * @throws SessionRefreshError when Supabase refuses the refresh (`definitive`
 *   when only `dcd login` can fix it), or CliError when there is no stored
 *   session any more (e.g. after `dcd logout`).
 */
export async function refreshAuth(auth: AuthContext): Promise<AuthContext> {
  if (!isAuthExpiring(auth)) return auth;

  const fresh = await resolveAuth({ apiKeyFlag: undefined, sessionOnly: true });
  if (!auth.orgId || fresh.orgId === auth.orgId) return fresh;

  return {
    ...fresh,
    orgId: auth.orgId,
    headers: { ...fresh.headers, 'x-dcd-org': auth.orgId },
  };
}

/**
 * Whether a refreshAuth failure is final for this process — the refresh token
 * was refused, or the session is gone — as opposed to a network blip that the
 * next attempt may get past.
 */
export function isDefinitiveAuthFailure(error: unknown): boolean {
  return (
    (error instanceof SessionRefreshError && error.definitive) ||
    error instanceof CliError
  );
}

/**
 * Refresh the stored session under a config-adjacent lockfile so two
 * concurrent `dcd` invocations (CI matrices) can't both consume the same
 * Supabase refresh token — token rotation would revoke the session family.
 */
async function refreshSessionWithLock(
  initial: StoredConfig,
): Promise<{ config: StoredConfig; session: StoredSession }> {
  const lockPath = `${getConfigPath()}.lock`;
  await acquireRefreshLock(lockPath);
  try {
    // Re-read: another process may have refreshed while we waited.
    const current = readConfig() ?? initial;
    const session = current.session ?? initial.session!;
    const now = Math.floor(Date.now() / 1000);
    if (session.expires_at > now + REFRESH_SKEW_SECONDS) {
      return { config: current, session };
    }

    // A failed refresh never deletes the stored session, even one Supabase
    // refused outright. A refusal is not always the session's fault: an old
    // CLI build sending a retired Supabase key gets a 401 ("Legacy API keys
    // are disabled") for a session that is still good, and wiping it then
    // forced a fresh login when an upgrade alone would have fixed it. The
    // error tells the user to log in again; only `dcd logout` (or the next
    // `dcd login`) replaces the stored session.
    const refreshed = await CliAuthGateway.refresh(current.api_url, session, clientHeaders());
    // Re-read again and merge only `session` so a concurrent `switch-org`
    // write (org fields) isn't reverted by our pre-refresh snapshot.
    const merged: StoredConfig = { ...(readConfig() ?? current), session: refreshed };
    writeConfig(merged);
    return { config: merged, session: refreshed };
  } finally {
    try { rmSync(lockPath, { force: true }); } catch { /* best effort */ }
  }
}

async function acquireRefreshLock(lockPath: string): Promise<void> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      closeSync(openSync(lockPath, 'wx'));
      return;
    } catch {
      if (Date.now() >= deadline) {
        // Don't hang the command forever: steal the lock if possible and
        // proceed regardless — worst case we race like the pre-lock code did.
        try { rmSync(lockPath, { force: true }); } catch { /* best effort */ }
        try { closeSync(openSync(lockPath, 'wx')); } catch { /* best effort */ }
        return;
      }

      try {
        if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
          // Holder presumed dead — take over.
          rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        // Lock vanished between open and stat — fall through to a short
        // sleep (not an immediate retry) so persistent fs errors can't spin.
      }

      await new Promise<void>((resolve) => { setTimeout(resolve, LOCK_POLL_MS); });
    }
  }
}

function missingCredentialsError(): CliError {
  return new CliError(
    'Not authenticated. Provide an API key via --api-key or the DEVICE_CLOUD_API_KEY environment variable, or run `dcd login`.',
  );
}
