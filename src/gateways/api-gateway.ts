import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import {
  type BundleFallbackReason,
  type BundleFallbackTelemetry,
  telemetry,
} from '../services/telemetry.service.js';
import { TAppMetadata } from '../types.js';
import type { AuthContext } from '../types/domain/auth.types.js';
import type {
  LiveCommandStatus,
  LiveExecResult,
  LiveSession,
  LiveSessionSummary,
} from '../types/domain/live.types.js';
import type { TeamSettings } from '../types/domain/team-settings.types.js';
import { components, paths } from '../types/generated/schema.types.js';
import type { SignedUpload } from './supabase-gateway.js';
import { expandHome } from '../utils/paths.js';
import { assertCompleteZip, IncompleteZipError } from '../utils/zip-integrity.js';

/** Extra checks a bundle download makes before it trusts the manifest. */
interface BundleDownloadOptions {
  /**
   * The manifest's `filename` must start with this, or the download throws
   * `unsupportedMessage` instead of falling back: how a filtered request
   * tells an API that applied the filter from an older one that ignored it.
   */
  requiredFilenamePrefix?: string;
  /**
   * Throws the error the inline route gives for the same answer. Called for a
   * manifest status in {@link FINAL_MANIFEST_STATUSES} instead of falling
   * back, so the caller's message is the one the user saw before.
   */
  throwFinalError?: (res: Response) => Promise<never>;
  unsupportedMessage?: string;
}

/**
 * Manifest answers the inline route would only repeat: a bad request, a key
 * that can't reach the run, a run that isn't there. Falling back on them cost
 * a second request for the same error. 413 (too many files for the bundle)
 * and 501 (no bundle delivery here) still fall back, since the inline route
 * can serve those.
 */
const FINAL_MANIFEST_STATUSES: ReadonlySet<number> = new Set([400, 403, 404]);

/** What went wrong in a bundle attempt, minus the route/timing added later. */
type BundleFailure = Omit<
  BundleFallbackTelemetry,
  'duration_ms' | 'route' | 'upload_id'
>;

/** Name, message and low-level code (e.g. ECONNRESET) of a thrown error. */
function errorDetail(error: unknown): Pick<
  BundleFallbackTelemetry,
  'error_code' | 'error_message' | 'error_name'
> {
  const err = error instanceof Error ? error : new Error(String(error));
  const cause = (err as { cause?: { code?: unknown } }).cause;
  const code = cause?.code ?? (err as { code?: unknown }).code;
  return {
    error_code: typeof code === 'string' ? code : undefined,
    error_message: err.message.slice(0, 300),
    error_name: err.name,
  };
}

/**
 * A Node file-system error (EACCES, ENOSPC, EISDIR…) on the local side of a
 * download. These name a `syscall` and a `path`; network errors from fetch
 * carry neither.
 */
function isLocalFileError(error: unknown): boolean {
  const e = error as { path?: unknown; syscall?: unknown } | null;
  return typeof e?.syscall === 'string' && typeof e?.path === 'string';
}

function failure(
  reason: BundleFallbackReason,
  extra: Omit<BundleFailure, 'reason'> = {},
): BundleFailure {
  return { reason, ...extra };
}

/**
 * Error thrown for non-OK API responses, carrying the HTTP status so callers
 * can branch on auth failures etc. without string matching.
 */
export class ApiError extends Error {
  status: number;
  /** The API's machine-readable error code, such as `API_KEY_SCOPE`, when it sent one. */
  code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

/**
 * API errors no retry can clear: an API key whose access doesn't cover the
 * call (`API_KEY_SCOPE`), or an upload the key can't see (`UPLOAD_NOT_FOUND`).
 * A key's access is fixed when it is created.
 */
export function isPermanentApiError(error: unknown): error is ApiError {
  return (
    error instanceof ApiError &&
    (error.code === 'API_KEY_SCOPE' || error.code === 'UPLOAD_NOT_FOUND')
  );
}

/**
 * Parses a successful response body as JSON, wrapping parse failures in a
 * descriptive error (a 200 with an HTML body otherwise surfaces as a bare
 * SyntaxError with no context about which call failed).
 */
async function parseJsonResponse<T>(res: Response, operation: string): Promise<T> {
  try {
    return (await res.json()) as T;
  } catch (error) {
    throw new Error(
      `${operation}: API returned an invalid JSON response (${error instanceof Error ? error.message : String(error)})`,
      { cause: error },
    );
  }
}

type ResultsResponse =
  paths['/results/{uploadId}']['get']['responses']['200']['content']['application/json'];

/**
 * The last results body a poll loop received and the ETag it came with, so
 * the next poll can revalidate with `If-None-Match` and get an empty 304 back
 * when nothing changed. Create one per poll loop; `getResultsForUpload` fills
 * and clears it.
 */
export interface ResultsPollCache {
  body?: ResultsResponse;
  etag?: string;
}

/**
 * An upload-URL response. `signedUpload` comes only from an API that supports
 * direct uploads, and only when the request asked for it; without it the
 * client uploads to `tempPath`.
 */
type UploadUrlResponse = components['schemas']['IGetBinaryUploadUrlResponse'] & {
  signedUpload?: SignedUpload;
};

export const ApiGateway = {
  /**
   * Enhances generic "fetch failed" errors with more specific diagnostic information
   * @param error - The original TypeError from fetch
   * @param url - The URL that was being fetched
   * @returns Enhanced error with diagnostic information
   */
  enhanceFetchError(error: TypeError, url: string): Error {
    const urlObj = new URL(url);
    const {hostname, origin} = urlObj;

    let message = `Network request failed: ${url}\n\n`;
    message += `Possible causes:\n`;
    message += `  1. No internet connection - check your network connectivity\n`;
    message += `  2. DNS resolution failed - unable to resolve "${hostname}"\n`;
    message += `  3. Firewall or proxy blocking the request\n`;
    message += `  4. API server is down or unreachable\n`;
    message += `  5. SSL/TLS certificate validation failed\n\n`;
    message += `Troubleshooting steps:\n`;
    message += `  • Check internet connection: ping google.com\n`;
    message += `  • Test API reachability: curl ${origin}\n`;
    message += `  • Verify API URL is correct: ${origin}\n`;
    message += `  • Check for proxy/VPN interference\n`;
    message += `  • Try again in a few moments if server is temporarily down\n\n`;
    // undici puts the real reason on `cause` (UND_ERR_HEADERS_TIMEOUT,
    // ECONNRESET, ENOTFOUND, …); without it a timeout, a reset and a DNS
    // failure all read as the same "fetch failed".
    const cause = (error as { cause?: unknown }).cause;
    const code = (cause as { code?: unknown } | undefined)?.code;
    message += `Original error: ${error.message}${typeof code === 'string' ? ` (${code})` : ''}`;

    const enhancedError = new Error(message, { cause: cause ?? error });
    enhancedError.name = 'NetworkError';
    enhancedError.stack = error.stack;
    return enhancedError;
  },

  /**
   * Standardized error handling for API responses
   * @param res - The fetch response object
   * @param operation - Description of the operation that failed
   * @returns Never returns, always throws
   */
  async handleApiError(res: Response, operation: string): Promise<never> {
    const errorText = await res.text();
    let userMessage: string;
    let code: string | undefined;

    // Parse common API error formats
    try {
      const errorData = JSON.parse(errorText);
      userMessage = errorData.message || errorData.error || errorText;
      // The API's own codes are UPPER_SNAKE_CASE. Its framework fills `error`
      // with the HTTP reason ("Forbidden") otherwise, which is not a code.
      if (typeof errorData.error === 'string' && /^[A-Z][A-Z0-9_]+$/.test(errorData.error)) {
        code = errorData.error;
      }
    } catch {
      userMessage = errorText;
    }

    // Add context and improve readability
    switch (res.status) {
      case 400: {
        throw new ApiError(`Invalid request: ${userMessage}`, 400, code);
      }

      case 401: {
        // Auth-mode-neutral: the CLI accepts both API keys and Bearer sessions.
        // status.ts matches on the "Authentication failed" / "API key" substrings.
        let message =
          `Authentication failed — your credentials are invalid or expired. ` +
          `Re-run \`dcd login\` or check your API key. (${operation})`;
        if (userMessage) {
          message += `\nServer response: ${userMessage}`;
        }

        throw new ApiError(message, 401, code);
      }

      case 403: {
        // A valid key whose access is limited, such as a CI-only key. The
        // revoked-key advice below would send the user looking in the wrong
        // place, and the server's message already names what to use instead.
        if (code === 'API_KEY_SCOPE') {
          throw new ApiError(
            `Access denied. ${userMessage}\n` +
              `An API key's access is chosen when the key is created, under Settings → API keys in the console.`,
            403,
            code,
          );
        }

        // For 403, use the server's error message directly as it's now detailed
        // If the message suggests an API key issue, provide additional guidance
        if (userMessage.toLowerCase().includes('api key')) {
          throw new ApiError(
            `${userMessage}\n\nTroubleshooting steps:\n` +
              `  1. Verify DEVICE_CLOUD_API_KEY environment variable is set\n` +
              `  2. Check you're using the correct API key for this environment\n` +
              `  3. Ensure the API key hasn't been deleted or revoked\n` +
              `  4. Confirm you're connecting to the correct API URL`,
            403,
            code,
          );
        }

        throw new ApiError(`Access denied. ${userMessage}`, 403, code);
      }

      case 404: {
        throw new ApiError(`Resource not found. ${userMessage}`, 404, code);
      }

      case 429: {
        throw new ApiError(`Rate limit exceeded. Please try again later. (${operation})`, 429, code);
      }

      case 500: {
        throw new ApiError(`Server error occurred. Please try again or contact support. (${operation})`, 500, code);
      }

      default: {
        // `operation` is already phrased as "Failed to …", so don't append
        // another "failed" here (avoids "Failed to execute test failed: …").
        throw new ApiError(`${operation}: ${userMessage} (HTTP ${res.status})`, res.status, code);
      }
    }
  },

  /**
   * Streams a fetch response body to disk, expanding a leading tilde and
   * creating the destination directory if needed. Internal helper shared by
   * the download methods.
   */
  async streamResponseToFile(res: Response, destinationPath: string, operation: string) {
    if (res.body === null) {
      throw new Error(`${operation}: server response contained no body to download`);
    }

    let fileStream: WriteStream;
    try {
      // Handle tilde expansion for home directory
      const expandedPath = expandHome(destinationPath);

      // Create directory structure if it doesn't exist
      const directory = path.dirname(expandedPath);
      if (directory !== '.') {
        mkdirSync(directory, { recursive: true });
      }

      // Use 'w' flag to overwrite existing files instead of failing.
      fileStream = createWriteStream(expandedPath, { flags: 'w' });
    } catch (error) {
      // Nothing will read the body now, so cancel it. Left alone, the
      // connection stays open with the server stalled behind it, and in a
      // process that keeps running (the MCP server) that lasts until a
      // timeout somewhere closes it, minutes later.
      await res.body.cancel(error).catch(() => {});
      throw error;
    }

    // pipeline (unlike .pipe) propagates source-stream errors, so a
    // mid-download network failure rejects instead of hanging forever. A
    // failure on either side destroys both, which cancels the body.
    await pipeline(
      Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]),
      fileStream,
    );
  },

  /**
   * Prefer server-assembled bundle delivery. The API returns a signed manifest
   * plus a URL to a delivery service that streams the ZIP straight from
   * storage, so large downloads don't flow through the API itself. The client
   * just relays the signed `{ manifest, sig }` to that URL — no auth header,
   * because the manifest is already signed.
   *
   * Returns true once the bundle has been streamed to disk. Returns false when
   * the bundle path is unavailable or anything about it doesn't pan out — a
   * `501` (deployment doesn't offer it), a non-OK manifest response, a body
   * that isn't a manifest, or a delivery-service error — so the caller can fall
   * back to the inline download endpoint. A manifest 400, 403 or 404 throws
   * `throwFinalError`'s error instead, without a fallback.
   */
  async tryBundleDownload(
    baseUrl: string,
    auth: AuthContext,
    manifestEndpoint: string,
    destinationPath: string,
    operation: string,
    options: BundleDownloadOptions = {},
  ): Promise<boolean> {
    const startedAt = Date.now();
    const outcome = await this.attemptBundleDownload(
      baseUrl,
      auth,
      manifestEndpoint,
      destinationPath,
      operation,
      options,
    );
    if (outcome === true) return true;

    // The fallback is silent to the user (the inline download still delivers
    // the file), so this event is the only record of why the bundle path was
    // skipped.
    const route = /\/results\/([^/?]+)\/([a-z-]+)/.exec(manifestEndpoint);
    telemetry.recordBundleFallback({
      ...outcome,
      duration_ms: Date.now() - startedAt,
      route: route?.[2] ?? manifestEndpoint.split('?')[0],
      upload_id: route?.[1],
    });
    return false;
  },

  /**
   * One bundle-download attempt. Resolves `true` once the ZIP is on disk, or
   * with the reason it fell through, for {@link tryBundleDownload} to record.
   */
  async attemptBundleDownload(
    baseUrl: string,
    auth: AuthContext,
    manifestEndpoint: string,
    destinationPath: string,
    operation: string,
    options: BundleDownloadOptions = {},
  ): Promise<BundleFailure | true> {
    let manifestRes: Response;
    try {
      manifestRes = await fetch(`${baseUrl}${manifestEndpoint}`, {
        headers: { ...auth.headers },
        method: 'GET',
      });
    } catch (error) {
      return failure('manifest_request_failed', errorDetail(error));
    }

    // 400/403/404 => the inline route would answer the same, so throw its
    // error now. 501 => this deployment has no bundle delivery; any other
    // non-OK (413, 5xx) => the inline path may still deliver.
    if (!manifestRes.ok) {
      if (
        options.throwFinalError &&
        FINAL_MANIFEST_STATUSES.has(manifestRes.status)
      ) {
        await options.throwFinalError(manifestRes);
      }
      return failure(
        manifestRes.status === 501 ? 'manifest_unavailable' : 'manifest_http_error',
        { status: manifestRes.status },
      );
    }

    let bundle: {
      bundleUrl?: string;
      filename?: string;
      manifest?: string;
      sig?: string;
    };
    try {
      bundle = (await manifestRes.json()) as typeof bundle;
    } catch (error) {
      return failure('manifest_invalid_json', errorDetail(error));
    }
    if (!bundle?.bundleUrl || !bundle?.manifest || !bundle?.sig) {
      return failure('manifest_incomplete');
    }

    // An API that predates a filter ignores it and bundles the whole upload,
    // named as such. Thrown, not a fallback: the inline route would ignore the
    // filter just the same and save the wrong ZIP.
    const prefix = options.requiredFilenamePrefix;
    if (prefix !== undefined && !bundle.filename?.startsWith(prefix)) {
      throw new Error(options.unsupportedMessage ?? `${operation}: the API ignored the request filter`);
    }

    let zipRes: Response;
    try {
      zipRes = await fetch(bundle.bundleUrl, {
        body: JSON.stringify({ manifest: bundle.manifest, sig: bundle.sig }),
        // No auth header: the manifest is signed and is the access token.
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      });
    } catch (error) {
      return failure('bundle_request_failed', errorDetail(error));
    }
    if (!zipRes.ok) {
      // Nothing reads this body; cancel it so the connection isn't held open.
      await zipRes.body?.cancel().catch(() => {});
      return failure('bundle_http_error', { status: zipRes.status });
    }

    // A mid-stream failure (dropped/truncated connection) or a null body on an
    // otherwise-OK response throws here — fall back to the inline path rather
    // than let it escape past the caller's fallback. The inline path re-opens
    // the destination with flags: 'w', truncating any partial file left behind.
    // Count bytes as they arrive, so a broken stream records how far it got.
    // (The file's size on disk understates it: the write stream is torn down
    // with buffered bytes still unflushed.)
    let bytesReceived = 0;
    const counted = zipRes.body?.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          bytesReceived += chunk.byteLength;
          controller.enqueue(chunk);
        },
      }),
    );
    try {
      await this.streamResponseToFile(
        counted ? new Response(counted) : zipRes,
        destinationPath,
        operation,
      );
    } catch (error) {
      // The destination can't be written (a permission, a full disk): the
      // inline path would hit the same wall, after making the API build the
      // whole ZIP. Report it as it is instead of falling back.
      if (isLocalFileError(error)) throw error;
      return failure('bundle_stream_failed', {
        ...errorDetail(error),
        bytes_received: bytesReceived,
      });
    }

    // A bundle that fails after its 200 headers still ends cleanly, so the
    // stream above succeeds and leaves a ZIP with no central directory. Check
    // before calling it done; the inline path then overwrites the file.
    try {
      await assertCompleteZip(expandHome(destinationPath));
    } catch (error) {
      return failure('bundle_truncated', {
        ...errorDetail(error),
        bytes_received: bytesReceived,
      });
    }

    return true;
  },

  /**
   * Fail an inline ZIP download that ended before its central directory: the
   * API streams the ZIP as it builds it, so a failure after the headers can
   * still close the response cleanly. Deletes the partial file, so nothing
   * downstream (a CI artifact upload, say) picks up a corrupt ZIP.
   */
  async assertInlineZipComplete(
    destinationPath: string,
    operation: string,
    route: string,
    uploadId: string,
  ) {
    const file = expandHome(destinationPath);
    try {
      await assertCompleteZip(file);
    } catch (error) {
      if (!(error instanceof IncompleteZipError)) throw error;
      await rm(file, { force: true }).catch(() => {});
      telemetry.recordDownloadIncomplete({
        bytes: error.bytes,
        route,
        upload_id: uploadId,
      });
      throw new Error(
        `${operation}: the download ended early and ${error.message}. Please retry.`,
        { cause: error },
      );
    }
  },

  /**
   * Look for an already-uploaded binary to skip re-uploading.
   *
   * Two lookup keys, because encryption changes what is stable (dcd#1168).
   * Unencrypted uploads pass `sha` (the hash of exactly what gets stored).
   * Encrypted uploads pass `shaPlain` plus `encrypted: true`: their ciphertext is
   * freshly keyed on every upload, so its hash never matches, and the plaintext
   * hash is the only stable key. `sha` is deliberately not sent in that case —
   * see the caller in methods.ts for why sending it would be unsafe.
   *
   * `encrypted` in the response reports whether the *matched* binary is stored
   * encrypted, so the caller can verify the invariant it asked for instead of
   * trusting the server to have applied the right predicate.
   */
  async checkForExistingUpload(
    baseUrl: string,
    auth: AuthContext,
    lookup: { encrypted?: boolean; sha?: string; shaPlain?: string } | string,
  ) {
    // Historically this took a bare sha string; keep that shape working.
    const body =
      typeof lookup === 'string' ? { sha: lookup } : { ...lookup };

    try {
      const res = await fetch(`${baseUrl}/uploads/checkForExistingUpload`, {
        body: JSON.stringify(body),
        headers: {
          'content-type': 'application/json',
          ...auth.headers,
        },
        method: 'POST',
      });

      if (!res.ok) {
        await this.handleApiError(res, 'Failed to check for existing upload');
      }

      return await parseJsonResponse<
        paths['/uploads/checkForExistingUpload']['post']['responses']['201']['content']['application/json'] & {
          encrypted?: boolean;
        }
      >(res, 'Failed to check for existing upload');
    } catch (error) {
      // Handle network-level errors (DNS, connection refused, timeout, etc.)
      if (error instanceof TypeError && error.message === 'fetch failed') {
        throw this.enhanceFetchError(error, `${baseUrl}/uploads/checkForExistingUpload`);
      }

      throw error;
    }
  },


  /**
   * Download an upload's artifacts ZIP. With `resultId`, only the attempts of
   * the flow run that result belongs to; the parameter is sent only when set,
   * so an unfiltered request is exactly what it always was.
   */
  async downloadArtifactsZip(
    baseUrl: string,
    auth: AuthContext,
    uploadId: string,
    results: 'ALL' | 'FAILED',
    artifactsPath: string = './artifacts.zip',
    resultId?: number,
  ) {
    const filtered = resultId !== undefined;
    // Prefer bundle delivery; fall back to the inline download below.
    if (
      await this.tryBundleDownload(
        baseUrl,
        auth,
        `/results/${uploadId}/artifacts-bundle?results=${results}` +
          (filtered ? `&resultId=${resultId}` : ''),
        artifactsPath,
        'Failed to download artifacts',
        {
          throwFinalError: (res) =>
            this.handleApiError(res, 'Failed to download artifacts'),
          ...(filtered
            ? {
                // What the API names a bundle it narrowed to one result.
                requiredFilenamePrefix: 'artifacts-result-',
                unsupportedMessage:
                  'Failed to download artifacts: this API does not support downloading one result yet. Download without --result-id or --flow.',
              }
            : {}),
        },
      )
    ) {
      return;
    }

    try {
      const res = await fetch(`${baseUrl}/results/${uploadId}/download`, {
        body: JSON.stringify(filtered ? { results, resultId } : { results }),
        headers: {
          'content-type': 'application/json',
          ...auth.headers,
        },
        method: 'POST',
      });
      if (!res.ok) {
        await this.handleApiError(res, 'Failed to download artifacts');
      }

      await this.streamResponseToFile(res, artifactsPath, 'Failed to download artifacts');
      await this.assertInlineZipComplete(
        artifactsPath,
        'Failed to download artifacts',
        'download',
        uploadId,
      );
    } catch (error) {
      if (error instanceof TypeError && error.message === 'fetch failed') {
        throw this.enhanceFetchError(error, `${baseUrl}/results/${uploadId}/download`);
      }

      throw error;
    }
  },

  async finaliseUpload(config: {
    auth: AuthContext;
    backblazeSuccess: boolean;
    baseUrl: string;
    bytes: number;
    id: string;
    metadata: TAppMetadata;
    path: string;
    sha?: string;
    /**
     * Hash of the PLAINTEXT, sent only for encrypted uploads (dcd#1168). Stored
     * as `binaries.sha_plain` so later encrypted uploads of the same input can
     * dedup; `sha` remains the ciphertext hash.
     */
    shaPlain?: string;
    supabaseSuccess: boolean;
    /**
     * True when `path` is the final path a signed token uploaded to. The API
     * then checks the object is there and skips its copy.
     */
    useTus?: boolean;
  }) {
    const { baseUrl, auth, id, metadata, path, sha, shaPlain, supabaseSuccess, backblazeSuccess, bytes, useTus } = config;
    try {
      const res = await fetch(`${baseUrl}/uploads/finaliseUpload`, {
        body: JSON.stringify({
          backblazeSuccess,
          bytes,
          id,
          metadata,
          path, // tempPath, or the signed final path when useTus is set
          ...(sha ? { sha } : {}),
          ...(shaPlain ? { shaPlain } : {}),
          supabaseSuccess,
          ...(useTus ? { useTus } : {}),
        }),
        headers: {
          'content-type': 'application/json',
          ...auth.headers,
        },
        method: 'POST',
      });
      if (!res.ok) {
        await this.handleApiError(res, 'Failed to finalize upload');
      }

      return await parseJsonResponse<
        paths['/uploads/finaliseUpload']['post']['responses']['201']['content']['application/json']
      >(res, 'Failed to finalize upload');
    } catch (error) {
      if (error instanceof TypeError && error.message === 'fetch failed') {
        throw this.enhanceFetchError(error, `${baseUrl}/uploads/finaliseUpload`);
      }

      throw error;
    }
  },

  async getBinaryUploadUrl(
    baseUrl: string,
    auth: AuthContext,
    platform: 'android' | 'ios',
    fileSize: number,
  ) {
    try {
      const res = await fetch(`${baseUrl}/uploads/getBinaryUploadUrl`, {
        // signedUpload: ask for a token to upload straight to the final
        // path. An API without direct uploads ignores the field.
        body: JSON.stringify({ platform, fileSize, signedUpload: true }),
        headers: {
          'content-type': 'application/json',
          ...auth.headers,
        },
        method: 'POST',
      });
      if (!res.ok) {
        await this.handleApiError(res, 'Failed to get upload URL');
      }

      return await parseJsonResponse<UploadUrlResponse>(res, 'Failed to get upload URL');
    } catch (error) {
      if (error instanceof TypeError && error.message === 'fetch failed') {
        throw this.enhanceFetchError(error, `${baseUrl}/uploads/getBinaryUploadUrl`);
      }

      throw error;
    }
  },

  async finishLargeFile(
    baseUrl: string,
    auth: AuthContext,
    fileId: string,
    partSha1Array: string[],
  ) {
    try {
      const res = await fetch(`${baseUrl}/uploads/finishLargeFile`, {
        body: JSON.stringify({ fileId, partSha1Array }),
        headers: {
          'content-type': 'application/json',
          ...auth.headers,
        },
        method: 'POST',
      });
      if (!res.ok) {
        await this.handleApiError(res, 'Failed to finish large file');
      }

      return await parseJsonResponse<unknown>(res, 'Failed to finish large file');
    } catch (error) {
      if (error instanceof TypeError && error.message === 'fetch failed') {
        throw this.enhanceFetchError(error, `${baseUrl}/uploads/finishLargeFile`);
      }

      throw error;
    }
  },

  /**
   * Fetch the result rows for an upload, for the `dcd cloud` poll loop.
   *
   * Asks for `?view=summary`, which leaves out `result_files` and the rest of
   * the columns the CLI never reads. An API that predates the view ignores
   * the parameter and returns the full rows, a superset, so this works
   * against either.
   *
   * With a `cache`, a repeat poll revalidates with `If-None-Match` and a 304
   * hands back the cached body.
   * @param baseUrl API base URL
   * @param auth AuthContext carrying request headers
   * @param uploadId Upload ID to fetch results for
   * @param cache Optional per-poll-loop cache, filled and cleared here
   * @returns The results response body
   */
  async getResultsForUpload(
    baseUrl: string,
    auth: AuthContext,
    uploadId: string,
    cache?: ResultsPollCache,
  ) {
    // TODO: merge with getUploadStatus
    const url = `${baseUrl}/results/${uploadId}?view=summary`;
    try {
      const headers: Record<string, string> = { ...auth.headers };
      if (cache?.body && cache.etag) {
        headers['if-none-match'] = cache.etag;
        // Per the Fetch spec, undici appends `Cache-Control: no-cache` to any
        // request that carries a conditional header and no Cache-Control of
        // its own, and Express's `fresh` never answers 304 to a no-cache
        // request. So every poll would get a full 200. max-age=0 still asks
        // for revalidation, and keeps undici from adding no-cache.
        headers['cache-control'] = 'max-age=0';
      }

      const res = await fetch(url, { headers });

      // Before the `!res.ok` check, since a 304 is not `ok`.
      if (res.status === 304) {
        if (cache?.body) {
          return cache.body;
        }

        // We sent no If-None-Match, so there is nothing to reuse. Start over
        // with an unconditional request on the next poll.
        if (cache) {
          delete cache.body;
          delete cache.etag;
        }

        throw new Error(
          'Failed to get results: API returned 304 Not Modified to an unconditional request',
        );
      }

      if (!res.ok) {
        await this.handleApiError(res, 'Failed to get results');
      }

      const body = await parseJsonResponse<ResultsResponse>(res, 'Failed to get results');

      if (cache) {
        // Only pin a real result set. The API reports some errors as a 200
        // with a `{ statusCode, message }` envelope, and an empty set is
        // rejected by the poll loop; caching either would replay it on 304.
        const etag = res.headers.get('etag');
        if (etag && Array.isArray(body.results) && body.results.length > 0) {
          cache.body = body;
          cache.etag = etag;
        } else {
          delete cache.body;
          delete cache.etag;
        }
      }

      return body;
    } catch (error) {
      if (error instanceof TypeError && error.message === 'fetch failed') {
        throw this.enhanceFetchError(error, url);
      }

      throw error;
    }
  },

  async getUploadStatus(
    baseUrl: string,
    auth: AuthContext,
    options: { name?: string; uploadId?: string },
  ) {
    const queryParams = new URLSearchParams();
    if (options.uploadId) {
      queryParams.append('uploadId', options.uploadId);
    }

    if (options.name) {
      queryParams.append('name', options.name);
    }

    try {
      const response = await fetch(`${baseUrl}/uploads/status?${queryParams}`, {
        headers: {
          ...auth.headers,
        },
      });

      if (!response.ok) {
        await this.handleApiError(response, 'Failed to get upload status');
      }

      return await parseJsonResponse<{
        createdAt?: string;
        name?: string;
        status: 'CANCELLED' | 'FAILED' | 'PASSED' | 'PENDING';
        tests: Array<{
          createdAt?: string;
          durationSeconds?: number;
          failReason?: string;
          name: string;
          status: 'CANCELLED' | 'FAILED' | 'PASSED' | 'PENDING';
        }>;
      }>(response, 'Failed to get upload status');
    } catch (error) {
      if (error instanceof TypeError && error.message === 'fetch failed') {
        throw this.enhanceFetchError(error, `${baseUrl}/uploads/status?${queryParams}`);
      }

      throw error;
    }
  },

  /**
   * The team's settings (`GET /org/settings`). A 404 means the API predates
   * the endpoint, so it gets a message that says so rather than "not found".
   */
  async getTeamSettings(baseUrl: string, auth: AuthContext): Promise<TeamSettings> {
    const url = `${baseUrl}/org/settings`;
    try {
      const response = await fetch(url, { headers: { ...auth.headers } });

      if (response.status === 404) {
        throw new ApiError(
          "This DeviceCloud API doesn't support reading team settings yet.",
          404,
        );
      }

      if (!response.ok) {
        await this.handleApiError(response, 'Failed to get team settings');
      }

      return await parseJsonResponse<TeamSettings>(response, 'Failed to get team settings');
    } catch (error) {
      if (error instanceof TypeError && error.message === 'fetch failed') {
        throw this.enhanceFetchError(error, url);
      }

      throw error;
    }
  },

  async listUploads(
    baseUrl: string,
    auth: AuthContext,
    options: {
      from?: string;
      limit?: number;
      name?: string;
      offset?: number;
      to?: string;
    } = {},
  ) {
    const queryParams = new URLSearchParams();
    if (options.name) {
      queryParams.append('name', options.name);
    }

    if (options.from) {
      queryParams.append('from', options.from);
    }

    if (options.to) {
      queryParams.append('to', options.to);
    }

    if (options.limit !== undefined) {
      queryParams.append('limit', String(options.limit));
    }

    if (options.offset !== undefined) {
      queryParams.append('offset', String(options.offset));
    }

    const url = `${baseUrl}/uploads/list?${queryParams}`;

    try {
      const response = await fetch(url, {
        headers: {
          ...auth.headers,
        },
      });

      if (!response.ok) {
        await this.handleApiError(response, 'Failed to list uploads');
      }

      return await parseJsonResponse<{
        limit: number;
        offset: number;
        total: number;
        uploads: Array<{
          consoleUrl: string;
          created_at: string;
          id: string;
          name: null | string;
        }>;
      }>(response, 'Failed to list uploads');
    } catch (error) {
      if (error instanceof TypeError && error.message === 'fetch failed') {
        throw this.enhanceFetchError(error, url);
      }

      throw error;
    }
  },

  async uploadFlow(
    baseUrl: string,
    auth: AuthContext,
    testFormData: FormData,
  ) {
    try {
      const res = await fetch(`${baseUrl}/uploads/flow`, {
        body: testFormData,
        headers: {
          ...auth.headers,
        },
        method: 'POST',
      });
      if (!res.ok) {
        await this.handleApiError(res, 'Failed to upload test flows');
      }

      return await parseJsonResponse<
        paths['/uploads/flow']['post']['responses']['201']['content']['application/json']
      >(res, 'Failed to upload test flows');
    } catch (error) {
      if (error instanceof TypeError && error.message === 'fetch failed') {
        throw this.enhanceFetchError(error, `${baseUrl}/uploads/flow`);
      }

      throw error;
    }
  },

  /**
   * Requests a storage URL for a client-direct flow zip upload. Mirrors
   * `getBinaryUploadUrl` (same response shape) but stages the zip under
   * `<orgId>/tests/` instead of the app-binary path. A 404 here means the API
   * predates the client-direct flow path — callers fall back to `uploadFlow`.
   */
  async getFlowUploadUrl(
    baseUrl: string,
    auth: AuthContext,
    fileSize: number,
  ) {
    try {
      const res = await fetch(`${baseUrl}/uploads/getFlowUploadUrl`, {
        body: JSON.stringify({ fileSize, signedUpload: true, useTus: true }),
        headers: {
          'content-type': 'application/json',
          ...auth.headers,
        },
        method: 'POST',
      });
      if (!res.ok) {
        await this.handleApiError(res, 'Failed to get flow upload URL');
      }

      // Same response shape as getBinaryUploadUrl.
      return await parseJsonResponse<UploadUrlResponse>(res, 'Failed to get flow upload URL');
    } catch (error) {
      if (error instanceof TypeError && error.message === 'fetch failed') {
        throw this.enhanceFetchError(error, `${baseUrl}/uploads/getFlowUploadUrl`);
      }

      throw error;
    }
  },

  /**
   * A fresh signed upload token for a path an upload-URL response gave us,
   * so an upload whose token expired can carry on. The API refuses a path
   * outside the caller's org and an upload that is already finalised.
   */
  async refreshUploadToken(baseUrl: string, auth: AuthContext, path: string): Promise<SignedUpload> {
    try {
      const res = await fetch(`${baseUrl}/uploads/refreshUploadToken`, {
        body: JSON.stringify({ path }),
        headers: {
          'content-type': 'application/json',
          ...auth.headers,
        },
        method: 'POST',
      });
      if (!res.ok) {
        await this.handleApiError(res, 'Failed to refresh upload token');
      }

      const { signedUpload } = await parseJsonResponse<{ signedUpload: SignedUpload }>(
        res,
        'Failed to refresh upload token',
      );
      return signedUpload;
    } catch (error) {
      if (error instanceof TypeError && error.message === 'fetch failed') {
        throw this.enhanceFetchError(error, `${baseUrl}/uploads/refreshUploadToken`);
      }

      throw error;
    }
  },

  /**
   * Submits a flow test that references an already-uploaded zip (JSON body, no
   * multipart). The response is identical to the legacy `POST /uploads/flow`.
   * A 404 means the API predates this endpoint — callers fall back to
   * `uploadFlow`.
   */
  async submitFlowTest(
    baseUrl: string,
    auth: AuthContext,
    body: Record<string, unknown>,
  ) {
    try {
      const res = await fetch(`${baseUrl}/uploads/submitFlowTest`, {
        body: JSON.stringify(body),
        headers: {
          'content-type': 'application/json',
          ...auth.headers,
        },
        method: 'POST',
        signal: AbortSignal.timeout(this.submitAttemptTimeoutMs),
      });
      if (!res.ok) {
        await this.handleApiError(res, 'Failed to submit test flows');
      }

      // Identical response to the legacy multipart POST /uploads/flow.
      return await parseJsonResponse<{
        message?: string;
        results?: components['schemas']['IDBResult'][];
      }>(res, 'Failed to submit test flows');
    } catch (error) {
      if (error instanceof TypeError && error.message === 'fetch failed') {
        throw this.enhanceFetchError(error, `${baseUrl}/uploads/submitFlowTest`);
      }

      if (error instanceof Error && error.name === 'TimeoutError') {
        const timeout = new Error(
          `Failed to submit test flows: no response from the API within ${this.submitAttemptTimeoutMs / 1000}s`,
          { cause: error },
        );
        timeout.name = 'SubmitTimeoutError';
        throw timeout;
      }

      throw error;
    }
  },

  /**
   * Submits an e2e run that references an already-uploaded project zip
   * (`POST /uploads/submitE2eTest`). The answer has the flow submit's shape,
   * and the API answers a repeat of the same submission with the run it
   * already created, so `submitWithRetry` applies here too. A 404 means the
   * API predates e2e: there is nothing to fall back to.
   */
  async submitE2eTest(
    baseUrl: string,
    auth: AuthContext,
    body: Record<string, unknown>,
  ) {
    const url = `${baseUrl}/uploads/submitE2eTest`;
    try {
      const res = await fetch(url, {
        body: JSON.stringify(body),
        headers: {
          'content-type': 'application/json',
          ...auth.headers,
        },
        method: 'POST',
        signal: AbortSignal.timeout(this.submitAttemptTimeoutMs),
      });
      if (!res.ok) {
        await this.handleApiError(res, 'Failed to submit e2e tests');
      }

      return await parseJsonResponse<{
        message?: string;
        results?: components['schemas']['IDBResult'][];
      }>(res, 'Failed to submit e2e tests');
    } catch (error) {
      if (error instanceof TypeError && error.message === 'fetch failed') {
        throw this.enhanceFetchError(error, url);
      }

      if (error instanceof Error && error.name === 'TimeoutError') {
        const timeout = new Error(
          `Failed to submit e2e tests: no response from the API within ${this.submitAttemptTimeoutMs / 1000}s`,
          { cause: error },
        );
        timeout.name = 'SubmitTimeoutError';
        throw timeout;
      }

      throw error;
    }
  },

  /**
   * Retry tests that already ran (`POST /uploads/retryTest`). Give a
   * `resultId` to retry that one result (the answer carries the new result's
   * `id`), or an `uploadId` to retry every failed test in the upload (the
   * answer carries `retriedCount`). The API charges nothing for a retry, but
   * each one starts a new run on a device, so sending the request twice would
   * run the test twice. This makes one attempt and never retries itself.
   */
  async retryTest(
    baseUrl: string,
    auth: AuthContext,
    body: components['schemas']['IRetryTestArgs'],
  ) {
    const url = `${baseUrl}/uploads/retryTest`;
    try {
      const res = await fetch(url, {
        body: JSON.stringify(body),
        headers: {
          'content-type': 'application/json',
          ...auth.headers,
        },
        method: 'POST',
      });
      if (!res.ok) {
        await this.handleApiError(res, 'Failed to retry');
      }

      return await parseJsonResponse<
        paths['/uploads/retryTest']['post']['responses']['201']['content']['application/json']
      >(res, 'Failed to retry');
    } catch (error) {
      if (error instanceof TypeError && error.message === 'fetch failed') {
        throw this.enhanceFetchError(error, url);
      }

      throw error;
    }
  },

  /**
   * How long one submit attempt may take (dcd#1617 follow-up). A submit
   * normally answers in a second or two; one held by a Supabase stall is
   * abandoned and re-sent by `submitWithRetry`, which is safe because the API
   * answers a repeat with the run it already created. Well under the 300s at
   * which Railway's edge would cut it with a 502. Settable so tests can
   * shorten it.
   */
  submitAttemptTimeoutMs: 90_000,

  /**
   * Dry-run cost + cell-count estimate for a (possibly device-matrix)
   * submission. Runs the same resolve → validate → fan-out → price core as the
   * submit path server-side, without persisting. The preview is best-effort:
   * an API that predates this endpoint 404s (route undefined) or 405s (route
   * matched a sibling path, no POST) — in either case return null so the caller
   * proceeds without a preview. A 400 (an invalid config) still surfaces as a
   * normal API error so the CLI can fail fast before uploading the flow zip.
   */
  async estimateMatrix(baseUrl: string, auth: AuthContext, body: Record<string, unknown>) {
    try {
      const res = await fetch(`${baseUrl}/uploads/estimateMatrix`, {
        body: JSON.stringify(body),
        headers: {
          'content-type': 'application/json',
          ...auth.headers,
        },
        method: 'POST',
      });
      if (res.status === 404 || res.status === 405) {
        return null;
      }
      if (!res.ok) {
        await this.handleApiError(res, 'Failed to estimate device matrix');
      }
      return await parseJsonResponse<{
        cellCount: number;
        totalCost: number;
        excludedFlows: string[];
        columns: Array<{
          deviceName: string;
          osVersion: string;
          googlePlay: boolean;
          flowCount: number;
          cost: number;
        }>;
      }>(res, 'Failed to estimate device matrix');
    } catch (error) {
      if (error instanceof TypeError && error.message === 'fetch failed') {
        throw this.enhanceFetchError(error, `${baseUrl}/uploads/estimateMatrix`);
      }

      throw error;
    }
  },


  /**
   * Generic report download method that handles both junit and allure reports
   * @param baseUrl - API base URL
   * @param auth - AuthContext (API key or Bearer session) for authentication
   * @param uploadId - Upload ID to download report for
   * @param reportType - Type of report to download ('junit' or 'allure')
   * @param reportPath - Optional custom path for the downloaded report
   * @returns Promise that resolves when download is complete
   */
  async downloadReportGeneric(
    baseUrl: string,
    auth: AuthContext,
    uploadId: string,
    reportType: 'allure' | 'html' | 'junit',
    reportPath?: string,
  ) {
    // Define endpoint and default filename mappings
    const config = {
      junit: {
        endpoint: `/results/${uploadId}/report`,
        defaultFilename: `report-${uploadId}.xml`,
        notFoundMessage: `Upload ID '${uploadId}' not found or no results available for this upload`,
        errorPrefix: 'Failed to download report',
      },
      allure: {
        endpoint: `/allure/${uploadId}/download`,
        defaultFilename: `report-${uploadId}.html`,
        notFoundMessage: `Upload ID '${uploadId}' not found or no Allure report available for this upload`,
        errorPrefix: 'Failed to download Allure report',
      },
      html: {
        endpoint: `/results/${uploadId}/html-report`,
        // A ZIP of report.html plus its assets, not a bare HTML file.
        defaultFilename: `report-${uploadId}.zip`,
        notFoundMessage: `Upload ID '${uploadId}' not found or no HTML report available for this upload`,
        errorPrefix: 'Failed to download HTML report',
      },
    };

    const { endpoint, defaultFilename, notFoundMessage, errorPrefix } = config[reportType];
    const finalReportPath = reportPath || path.resolve(process.cwd(), defaultFilename);
    const url = `${baseUrl}${endpoint}`;

    // The error for a non-OK answer, from the inline route or, for the html
    // report, a final answer from its bundle route.
    const throwHttpError = async (res: Response): Promise<never> => {
      const errorText = await res.text();
      if (res.status === 404) {
        throw new Error(notFoundMessage);
      }

      throw new Error(`${errorPrefix}: ${res.status} ${errorText}`);
    };

    // The HTML report is a ZIP bundle; prefer bundle delivery when available.
    // (junit is a single small file and allure has its own endpoint — both stay
    // on the inline path.)
    if (
      reportType === 'html' &&
      (await this.tryBundleDownload(
        baseUrl,
        auth,
        `/results/${uploadId}/report-bundle`,
        finalReportPath,
        errorPrefix,
        { throwFinalError: throwHttpError },
      ))
    ) {
      return;
    }

    try {
      // Make the download request
      const res = await fetch(url, {
        headers: {
          ...auth.headers,
        },
        method: 'GET',
      });

      if (!res.ok) {
        await throwHttpError(res);
      }

      await this.streamResponseToFile(res, finalReportPath, errorPrefix);
      // Only the HTML report is a ZIP; junit is XML and allure is one HTML file.
      if (reportType === 'html') {
        await this.assertInlineZipComplete(
          finalReportPath,
          errorPrefix,
          'html-report',
          uploadId,
        );
      }
    } catch (error) {
      if (error instanceof TypeError && error.message === 'fetch failed') {
        throw this.enhanceFetchError(error, url);
      }

      throw error;
    }
  },

  async startLiveSession(
    baseUrl: string,
    auth: AuthContext,
    params: {
      binaryUploadId?: string;
      deviceLocale?: string;
      platform: string;
      androidDevice?: string;
      androidApiLevel?: string;
    },
  ): Promise<LiveSessionSummary> {
    try {
      const res = await fetch(`${baseUrl}/live`, {
        body: JSON.stringify({
          binaryUploadId: params.binaryUploadId,
          deviceLocale: params.deviceLocale,
          platform: params.platform,
          androidDevice: params.androidDevice,
          androidApiLevel: params.androidApiLevel,
        }),
        headers: {
          'content-type': 'application/json',
          ...auth.headers,
        },
        method: 'POST',
      });
      if (!res.ok) {
        await this.handleApiError(res, 'Failed to start live session');
      }

      return await parseJsonResponse<LiveSessionSummary>(res, 'Failed to start live session');
    } catch (error) {
      if (error instanceof TypeError && error.message === 'fetch failed') {
        throw this.enhanceFetchError(error, `${baseUrl}/live`);
      }

      throw error;
    }
  },

  async installLiveBinary(
    baseUrl: string,
    auth: AuthContext,
    sessionName: string,
    binaryUploadId: string,
  ): Promise<void> {
    const url = `${baseUrl}/live/${sessionName}/install`;
    try {
      const res = await fetch(url, {
        body: JSON.stringify({ binaryUploadId }),
        headers: {
          'content-type': 'application/json',
          ...auth.headers,
        },
        method: 'POST',
      });
      if (!res.ok) {
        await this.handleApiError(res, 'Failed to install binary');
      }
    } catch (error) {
      if (error instanceof TypeError && error.message === 'fetch failed') {
        throw this.enhanceFetchError(error, url);
      }

      throw error;
    }
  },

  async execLiveYaml(
    baseUrl: string,
    auth: AuthContext,
    sessionName: string,
    yaml: string,
    opts: { async?: boolean } = {},
  ): Promise<LiveExecResult> {
    const url = `${baseUrl}/live/${sessionName}/exec`;
    try {
      const res = await fetch(url, {
        body: JSON.stringify({ yaml, async: opts.async }),
        headers: {
          'content-type': 'application/json',
          ...auth.headers,
        },
        method: 'POST',
      });
      if (!res.ok) {
        await this.handleApiError(res, 'Failed to execute test');
      }

      return await parseJsonResponse<LiveExecResult>(res, 'Failed to execute test');
    } catch (error) {
      if (error instanceof TypeError && error.message === 'fetch failed') {
        throw this.enhanceFetchError(error, url);
      }

      throw error;
    }
  },

  async getLiveCommand(
    baseUrl: string,
    auth: AuthContext,
    sessionName: string,
    commandId: string,
  ): Promise<LiveCommandStatus> {
    const url = `${baseUrl}/live/${sessionName}/commands/${commandId}`;
    try {
      const res = await fetch(url, { headers: { ...auth.headers }, method: 'GET' });
      if (!res.ok) {
        await this.handleApiError(res, 'Failed to get command status');
      }
      return await parseJsonResponse<LiveCommandStatus>(res, 'Failed to get command status');
    } catch (error) {
      if (error instanceof TypeError && error.message === 'fetch failed') {
        throw this.enhanceFetchError(error, url);
      }

      throw error;
    }
  },

  async keepaliveLiveSession(
    baseUrl: string,
    auth: AuthContext,
    sessionName: string,
  ): Promise<void> {
    const url = `${baseUrl}/live/${sessionName}/keepalive`;
    try {
      const res = await fetch(url, { headers: { ...auth.headers }, method: 'POST' });
      // A keepalive failure shouldn't kill a long-running poll; swallow non-OK.
      if (!res.ok) return;
    } catch {
      // best effort
    }
  },

  async stopLiveSession(
    baseUrl: string,
    auth: AuthContext,
    sessionName: string,
  ): Promise<void> {
    const url = `${baseUrl}/live/${sessionName}`;
    try {
      const res = await fetch(url, {
        headers: { ...auth.headers },
        method: 'DELETE',
      });
      if (!res.ok) {
        await this.handleApiError(res, 'Failed to stop session');
      }
    } catch (error) {
      if (error instanceof TypeError && error.message === 'fetch failed') {
        throw this.enhanceFetchError(error, url);
      }

      throw error;
    }
  },

  async getLiveSession(
    baseUrl: string,
    auth: AuthContext,
    sessionName: string,
  ): Promise<LiveSession> {
    const url = `${baseUrl}/live/${sessionName}`;
    try {
      const res = await fetch(url, {
        headers: { ...auth.headers },
        method: 'GET',
      });
      if (!res.ok) {
        await this.handleApiError(res, 'Failed to get session status');
      }

      return await parseJsonResponse<LiveSession>(res, 'Failed to get session status');
    } catch (error) {
      if (error instanceof TypeError && error.message === 'fetch failed') {
        throw this.enhanceFetchError(error, url);
      }

      throw error;
    }
  },
};
