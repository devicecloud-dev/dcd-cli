/**
 * The DeviceCloud device provider for e2e (https://github.com/e2e-inc/e2e),
 * published as `@devicecloud.dev/dcd/e2e`. The public entry point is
 * `./index.ts`; this module takes its dependencies as arguments so the unit
 * tests can replace the network and the upload.
 *
 * Each e2e worker slot gets its own DeviceCloud device session. The provider
 * starts it, waits until its device is up and the build is installed, then
 * asks for the device's engine (`POST /device/sessions/:id/engine`). The
 * answer is the address of the session's own agent-device daemon, reached
 * through DeviceCloud's relay, and a token for it: that is what an e2e lease
 * is. e2e then drives the device directly, so its calls do not pass through
 * the API's command queue. `release` stops the session.
 *
 * From the handover until `release`, the provider keeps the session open
 * (`POST /device/sessions/:id/keepalive`, once a minute). A session ends
 * after 5 minutes without a command, and e2e can hold a device that long
 * without one: it starts no device until it has all of them, so a device
 * leased while another was still queued waited unused, and e2e's own reads
 * (screenshots, the screen's elements) count as no command. If this process
 * stops, so do the keepalives, and the session ends idle as before. The
 * session never runs past its maximum length.
 *
 * When a test records video, `record` gives e2e a link for it instead of a
 * file: the session's page in the DeviceCloud console, at that test's part of
 * the session's own recording (`?from=&to=`, clock times). The recording is
 * one video for the whole session, finished when the session ends, so no
 * per-test file exists when the test does.
 *
 * A run that DeviceCloud itself hosts (`dcd cloud --framework e2e`) is the
 * exception to all of that. There e2e runs on a DeviceCloud runner, beside a
 * device that is already up with the build installed, and the runner says so
 * in the run's environment (`DCD_E2E_LEASE`). The provider then hands e2e
 * that device and starts, bills and stops nothing, so one config serves both
 * ways of running.
 *
 * The types below describe e2e's provider contract (`DeviceProvider` in
 * `@e2e-dev/mobile`) by shape, for the fields this provider uses, so the
 * package does not depend on e2e. An object of this type can be passed to
 * `mobile({ device })`.
 */
import { checkApiUrl } from '../utils/api-url.js';
import type { CliRuntime } from '../utils/cli.js';

/** What e2e asks for: one device for one worker slot of a run. */
export interface E2eDeviceRequest {
  readonly platform: 'android' | 'ios';
  /** The agent-device version the e2e client speaks. */
  readonly agentDeviceVersion: string;
  /** The target's `app.bundleId`, when the config names one. */
  readonly app?: string | undefined;
  /** The target's `app.appPath`, resolved to an absolute path, when the config names one. */
  readonly appPath?: string | undefined;
  /** The run's environment. A provider reads its credentials from here, never `process.env`. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Aborts when the run is interrupted. */
  readonly signal: AbortSignal;
  /** One line of progress in the run's output. */
  readonly log: (line: string) => void;
}

/** One leased device, as `acquire` returns it and `release` gets it back. */
export interface E2eDeviceLease {
  /** The device session's id. */
  readonly id: string;
  readonly daemon?:
    { readonly authToken: string; readonly baseUrl: string } | undefined;
  readonly deviceId?: string | undefined;
  /** The bundle id or package of the build this provider installed from the request's `appPath`. */
  readonly installedApp?: string | undefined;
}

/** Handed to `release`, once per lease at the end of the run. */
export interface E2eReleaseContext {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
}

/** Handed to `record`, once per test attempt that records video. */
export interface E2eRecordContext {
  readonly attemptId: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly runId: string;
  readonly signal: AbortSignal;
  readonly targetName: string;
}

/** What a stopped recording became: here always a link, with its media type. */
export interface E2eRecordingResult {
  readonly mediaType: string;
  readonly url: string;
}

/** A test attempt's recording, as `record` starts it (`ProviderRecording` in `@e2e-dev/core/engine`). */
export interface E2eRecording {
  /** When it started, as an ISO time. */
  readonly startedAt: string;
  stop(context: {
    readonly dir: string;
    readonly signal: AbortSignal;
  }): Promise<E2eRecordingResult>;
}

/** A source of DeviceCloud devices for e2e, the shape of `@e2e-dev/mobile`'s `DeviceProvider`. */
export interface DeviceCloudProvider {
  readonly name: string;
  acquire(request: E2eDeviceRequest): Promise<E2eDeviceLease>;
  /** A test attempt's video: a console link to its part of the session's recording. */
  record(
    lease: E2eDeviceLease,
    context: E2eRecordContext,
  ): Promise<E2eRecording>;
  release(lease: E2eDeviceLease, context: E2eReleaseContext): Promise<void>;
}

export interface DeviceCloudOptions {
  /**
   * The DeviceCloud API key. Without it, `DEVICE_CLOUD_API_KEY` from the run's
   * environment. The key needs access to device sessions.
   */
  apiKey?: string;
  /** The DeviceCloud API. Without it, `DCD_API_URL` from the run's environment, then https://api.devicecloud.dev. */
  apiUrl?: string;
  /**
   * A build already uploaded (the id `dcd upload` prints). Without it, the
   * provider uploads the target's `app.appPath`, when the config names one,
   * once per run. Either way the session installs the build, and e2e
   * installs nothing itself.
   */
  appBinaryId?: string;
  /** Device model, as `GET /device/models` lists them. The platform's default without. */
  model?: string;
  /** OS version for that model. Its default without. */
  os?: string;
  /** How long each session may last, in minutes. The organization's limit without. */
  maxDurationMin?: number;
  /**
   * The device's locale, as `en_US` or `en-US`: set before the build is
   * installed or opened. The device's own default without.
   */
  locale?: string;
}

/** What the provider calls out to: the network, the upload, and the clock. */
export interface ProviderDeps {
  fetch: typeof fetch;
  /** Uploads a local build the way `dcd upload` does and answers its binary id. */
  upload: (args: {
    apiKey: string;
    apiUrl: string;
    filePath: string;
    log: (line: string) => void;
  }) => Promise<string>;
  /** Sent as `x-dcd-cli-version`, so the API knows which provider version called. */
  version: string;
  /** Sent as `x-dcd-cli-runtime`: what the test runner runs on, `bun` or `node`. */
  runtime: CliRuntime;
  /** Between polls. */
  pollMs: number;
  /** How long a session may take to be ready: queued, starting, installing. */
  startTimeoutMs: number;
  /** Between keepalives to a leased session, from the handover until `release`. */
  keepaliveMs: number;
  /** The clock, in ms. `Date.now` without. */
  now?: () => number;
}

const DEFAULT_API_URL = 'https://api.devicecloud.dev';
const ENDED = new Set(['expired', 'failed', 'released']);
/** How many times to ask for the engine while the device is up but not quite ready for it (425). */
const ENGINE_ATTEMPTS = 10;
/**
 * How many times a request that is safe to repeat is sent again after the
 * network failed it (no answer at all). Polls run for minutes, and one lost
 * request must not end a run. Never a session start: sent twice, it could
 * start two sessions.
 */
const NETWORK_RETRIES = 4;

interface SessionBlock {
  id: string;
  install?: { error?: null | string; status?: string } | null;
  monitor_url?: string;
  release_reason?: null | string;
  state: string;
}

interface EngineBlock {
  agentDeviceVersion?: string;
  daemon: { authToken: string; baseUrl: string };
  deviceId: string;
}

interface Reply {
  json: Record<string, unknown> | null;
  status: number;
  text: string;
}

const wait = (ms: number, signal: AbortSignal | undefined) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Interrupted'));
      return;
    }

    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Interrupted'));
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** The API's own words for a failed request: its message, or the start of the body. */
function failure(what: string, reply: Reply): Error {
  const message = reply.json?.message;
  const said = Array.isArray(message)
    ? message.join('; ')
    : String(message ?? reply.text).slice(0, 300);
  const code =
    typeof reply.json?.error === 'string' && reply.json.error !== said
      ? ` (${reply.json.error})`
      : '';
  return new Error(
    `DeviceCloud: ${what} answered ${reply.status}: ${said}${code}`,
  );
}

/** Where to send requests, and with which key: checked before the key goes anywhere. */
function connection(
  options: DeviceCloudOptions,
  env: Readonly<Record<string, string | undefined>>,
  log: (line: string) => void,
): { apiKey: string; apiUrl: string } {
  const apiKey = (options.apiKey ?? env.DEVICE_CLOUD_API_KEY ?? '').trim();
  if (!apiKey) {
    throw new Error(
      'DeviceCloud: no API key. Set DEVICE_CLOUD_API_KEY in the environment e2e runs with, or pass apiKey to deviceCloud().',
    );
  }

  const raw =
    (options.apiUrl ?? env.DCD_API_URL ?? '').trim() || DEFAULT_API_URL;
  const check = checkApiUrl(raw);
  if (!check.ok) throw new Error(`DeviceCloud: ${check.reason}`);
  if (check.warning) log(check.warning);
  return { apiKey, apiUrl: check.origin };
}

/**
 * Set by a DeviceCloud runner for a run it hosts: `DCD_E2E_HOSTED` is `1`,
 * and `DCD_E2E_LEASE` is the device as JSON,
 * `{ "v": 1, "id", "deviceId", "daemon": { "baseUrl", "authToken" } }`.
 */
const HOSTED_FLAG = 'DCD_E2E_HOSTED';
const HOSTED_LEASE = 'DCD_E2E_LEASE';

type Env = Readonly<Record<string, string | undefined>>;

/** Whether DeviceCloud hosts this run, so its device is the runner's to start and stop. */
const isHosted = (env: Env): boolean =>
  env[HOSTED_FLAG] === '1' || Boolean(env[HOSTED_LEASE]);

/**
 * The device a hosted run was given, or undefined for a run that is not
 * hosted. A hosted run without a usable device is an error, never a reason to
 * start a session: that would bill a second device for a test that already
 * has one.
 */
export function hostedLease(env: Env): E2eDeviceLease | undefined {
  if (!isHosted(env)) return undefined;
  const raw = env[HOSTED_LEASE];
  if (!raw) {
    throw new Error(
      `DeviceCloud: this run is hosted by DeviceCloud (${HOSTED_FLAG} is set) but was given no device (${HOSTED_LEASE} is not). The runner sets both; do not set either yourself.`,
    );
  }

  let lease: {
    daemon?: { authToken?: unknown; baseUrl?: unknown };
    deviceId?: unknown;
    id?: unknown;
    v?: unknown;
  } | null;
  try {
    lease = JSON.parse(raw) as typeof lease;
  } catch {
    throw new Error(`DeviceCloud: ${HOSTED_LEASE} is not JSON.`);
  }

  const text = (value: unknown): value is string =>
    typeof value === 'string' && value.length > 0;
  if (typeof lease !== 'object' || lease === null || lease.v !== 1) {
    throw new Error(
      `DeviceCloud: ${HOSTED_LEASE} is not a device this version of @devicecloud.dev/dcd can read (it reads v 1). Update @devicecloud.dev/dcd in the project.`,
    );
  }

  const { daemon, deviceId, id } = lease;
  if (
    !text(id) ||
    !text(deviceId) ||
    !text(daemon?.authToken) ||
    !text(daemon?.baseUrl) ||
    !/^https?:\/\//.test(daemon.baseUrl)
  ) {
    throw new Error(
      `DeviceCloud: ${HOSTED_LEASE} is missing its id, deviceId or daemon.`,
    );
  }

  return {
    daemon: { authToken: daemon.authToken, baseUrl: daemon.baseUrl },
    deviceId,
    id,
  };
}

/** A locale as the API takes it, `en_US`, from that or `en-US`. */
const LOCALE = /^[a-z]{2,3}_[A-Z]{2}$/;

function deviceLocale(locale: string | undefined): string | undefined {
  if (locale === undefined) return undefined;
  const normalised = locale.trim().replace('-', '_');
  if (!LOCALE.test(normalised)) {
    throw new Error(
      `DeviceCloud: "${locale}" is not a locale. Use a language and region, such as en_US or en-US.`,
    );
  }

  return normalised;
}

export function createProvider(
  options: DeviceCloudOptions,
  deps: ProviderDeps,
): DeviceCloudProvider {
  // Checked when the config is read, before any session is started or billed.
  const locale = deviceLocale(options.locale);
  // One upload per build per run: e2e acquires every worker slot at once.
  const uploads = new Map<string, Promise<string>>();
  const now = deps.now ?? Date.now;
  // Each lease's page in the console, read once per worker process: e2e
  // records in the worker, which has the lease's id but not the session.
  const pages = new Map<string, Promise<string>>();
  // Each leased session's keepalive, from the handover until `release`.
  const beats = new Map<string, ReturnType<typeof setInterval>>();

  const client =
    (apiKey: string, apiUrl: string) =>
    async (
      method: 'DELETE' | 'GET' | 'POST',
      path: string,
      body?: unknown,
      signal?: AbortSignal,
      { repeatable = method !== 'POST' }: { repeatable?: boolean } = {},
    ): Promise<Reply> => {
      let response: Response;
      for (let attempt = 0; ; attempt++) {
        try {
          response = await deps.fetch(`${apiUrl}${path}`, {
            headers: {
              'x-app-api-key': apiKey,
              'x-dcd-cli-version': deps.version,
              'x-dcd-cli-runtime': deps.runtime,
              'x-dcd-source': 'cli',
              ...(body === undefined
                ? {}
                : { 'content-type': 'application/json' }),
            },
            method,
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            ...(signal ? { signal } : {}),
          });
          break;
        } catch (error) {
          if (signal?.aborted) throw signal.reason ?? error;
          if (!repeatable || attempt >= NETWORK_RETRIES) {
            const cause = (
              error as { cause?: { code?: string; message?: string } }
            ).cause;
            const why =
              cause?.code ?? cause?.message ?? (error as Error).message;
            throw new Error(
              `DeviceCloud: ${method} ${path} could not reach ${apiUrl} (${why})`,
              { cause: error },
            );
          }

          await wait(deps.pollMs * (attempt + 1), signal);
        }
      }

      const text = await response.text();
      let json: null | Record<string, unknown> = null;
      try {
        json = JSON.parse(text) as Record<string, unknown>;
      } catch {
        // Not JSON: the status and the text say what happened.
      }

      return { json, status: response.status, text };
    };

  const binaryFor = async (
    request: E2eDeviceRequest,
    apiKey: string,
    apiUrl: string,
  ): Promise<string | undefined> => {
    if (options.appBinaryId) {
      if (request.appPath)
        request.log(
          `installing build ${options.appBinaryId}, not uploading ${request.appPath}`,
        );
      return options.appBinaryId;
    }

    if (!request.appPath) return undefined;
    let upload = uploads.get(request.appPath);
    if (!upload) {
      request.log(`uploading ${request.appPath}`);
      upload = deps.upload({
        apiKey,
        apiUrl,
        filePath: request.appPath,
        log: request.log,
      });
      uploads.set(request.appPath, upload);
      // A failed upload is tried again by the next run, not remembered.
      upload.catch(() => uploads.delete(request.appPath!));
    }

    return upload;
  };

  const stopKeepingOpen = (id: string) => {
    clearInterval(beats.get(id));
    beats.delete(id);
  };

  /**
   * Keeps a leased session open until `release`: one keepalive every
   * `keepaliveMs`, never two at once. A lost one is made up by the next, so
   * the network, a busy API (429, 5xx) and a slow answer end nothing. The
   * API's refusal does: the session has ended, or this API has no keepalive.
   * That is said once, in the run's output, and the keepalives stop.
   */
  const keepOpen = (
    id: string,
    api: ReturnType<typeof client>,
    log: (line: string) => void,
  ) => {
    const path = `/device/sessions/${encodeURIComponent(id)}/keepalive`;
    let busy = false;
    const beat = async () => {
      if (busy) return;
      busy = true;
      // Its own controller, held here until the answer: a slow keepalive
      // gives way to the next one instead of holding it back.
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), deps.keepaliveMs);
      try {
        const reply = await api('POST', path, {}, controller.signal, {
          repeatable: true,
        });
        // Released while it was on its way: nothing left to say.
        if (!beats.has(id)) return;
        const busyApi =
          reply.status === 408 || reply.status === 429 || reply.status >= 500;
        if (reply.status < 300 || busyApi) return;
        stopKeepingOpen(id);
        const ended =
          reply.json?.error === 'LIVE_SESSION_ENDED'
            ? (reply.json.session as SessionBlock | undefined)
            : undefined;
        log(
          ended
            ? `session ${id} ended (${ended.release_reason ?? ended.state}) while e2e held it`
            : failure(`keeping session ${id} open`, reply).message,
        );
      } catch {
        // Not reached, or too slow: the next keepalive asks again.
      } finally {
        clearTimeout(timer);
        busy = false;
      }
    };

    const timer = setInterval(() => void beat(), deps.keepaliveMs);
    // Never what keeps this process running: once it stops, so do these.
    timer.unref?.();
    beats.set(id, timer);
  };

  return {
    async acquire(request) {
      // e2e cannot install a build on a DeviceCloud device; the session does.
      // e2e is told so (installedApp), which needs the build's bundle id.
      if (request.appPath && !request.app) {
        throw new Error(
          "DeviceCloud: the target names app.appPath but not app.bundleId. Set app.bundleId to the build's bundle id or package name.",
        );
      }

      // Hosted by DeviceCloud: the runner's device, with the run's build
      // already on it. No key, no upload, no session.
      const hosted = hostedLease(request.env);
      if (hosted) {
        request.log(`using the device of this DeviceCloud run (${hosted.id})`);
        return {
          ...hosted,
          // As below: the build is installed, so e2e installs nothing.
          ...(request.appPath ? { installedApp: request.app } : {}),
        };
      }

      const { apiKey, apiUrl } = connection(options, request.env, request.log);
      const api = client(apiKey, apiUrl);
      const binaryUploadId = await binaryFor(request, apiKey, apiUrl);

      const started = await api(
        'POST',
        '/device/sessions',
        {
          // The session runs this exact version: the client works with no other.
          agentDeviceVersion: request.agentDeviceVersion,
          clientLabel: 'e2e',
          platform: request.platform,
          ...(binaryUploadId ? { binaryUploadId } : {}),
          ...(options.model ? { model: options.model } : {}),
          ...(options.os ? { os: options.os } : {}),
          ...(options.maxDurationMin
            ? { maxDurationMin: options.maxDurationMin }
            : {}),
          ...(locale ? { deviceLocale: locale } : {}),
        },
        request.signal,
      );
      if (started.status >= 300 || !started.json?.session)
        throw failure('starting a device session', started);
      let session = started.json.session as SessionBlock;
      const path = `/device/sessions/${encodeURIComponent(session.id)}`;
      // A session left running is billed until it idles out.
      const stop = () => api('DELETE', path).catch(() => {});

      try {
        if (session.monitor_url) request.log(`watch at ${session.monitor_url}`);
        // Queued, then starting, then installing: minutes when the fleet is busy.
        const deadline = Date.now() + deps.startTimeoutMs;
        for (;;) {
          if (ENDED.has(session.state)) {
            throw new Error(
              `DeviceCloud: session ${session.id} ended before it was ready (${session.release_reason ?? session.state})`,
            );
          }

          if (session.install?.status === 'failed') {
            throw new Error(
              `DeviceCloud: the build could not be installed on session ${session.id}: ${session.install.error ?? 'no reason given'}`,
            );
          }

          if (
            (session.state === 'ready' || session.state === 'active') &&
            session.install?.status !== 'installing'
          )
            break;
          if (Date.now() > deadline) {
            throw new Error(
              `DeviceCloud: session ${session.id} was not ready within ${Math.round(deps.startTimeoutMs / 60_000)} minutes`,
            );
          }

          await wait(deps.pollMs, request.signal);
          const read = await api('GET', path, undefined, request.signal);
          if (read.status >= 300 || !read.json?.session)
            throw failure('reading the device session', read);
          session = read.json.session as SessionBlock;
        }

        // The device is up; its engine may need a moment more (425).
        let engine: EngineBlock | null = null;
        for (let attempt = 0; attempt < ENGINE_ATTEMPTS && !engine; attempt++) {
          // Asking again is safe: the session has one engine, and every answer names it.
          const asked = await api(
            'POST',
            `${path}/engine`,
            {},
            request.signal,
            { repeatable: true },
          );
          if (asked.status === 425) {
            await wait(deps.pollMs, request.signal);
            continue;
          }

          if (asked.status >= 300 || !asked.json?.engine)
            throw failure("asking for the device's engine", asked);
          engine = asked.json.engine as EngineBlock;
        }

        if (!engine)
          throw new Error(
            `DeviceCloud: session ${session.id} never became ready for e2e`,
          );
        if (
          engine.agentDeviceVersion &&
          engine.agentDeviceVersion !== request.agentDeviceVersion
        ) {
          // The client refuses a daemon of another protocol and misreads one of
          // another release, so a session on the wrong version is stopped now,
          // not billed until a test fails. A DeviceCloud API or runner from
          // before sessions took a version runs its own.
          throw new Error(
            `DeviceCloud: session ${session.id} runs agent-device ${engine.agentDeviceVersion}, and this e2e needs ${request.agentDeviceVersion}. The session was stopped.`,
          );
        }

        // Held from here until release: e2e may not drive it for minutes.
        keepOpen(session.id, api, request.log);
        return {
          daemon: engine.daemon,
          deviceId: engine.deviceId,
          id: session.id,
          // Only when the target names a build (appPath): the session installed one, so e2e installs nothing.
          ...(request.appPath ? { installedApp: request.app } : {}),
        };
      } catch (error) {
        await stop();
        throw error;
      }
    },

    name: 'devicecloud',

    async record(lease, context) {
      // A hosted run has no session page to link to. DeviceCloud records the
      // device itself and the video is on the result, so the runner turns
      // e2e's own video off and this is never reached. Should that change,
      // the attempt fails here and says why, rather than report a link to
      // nothing.
      if (isHosted(context.env)) {
        throw new Error(
          "DeviceCloud: e2e's own video is not available in a run DeviceCloud hosts. The device is recorded for you: the video is on the test's result.",
        );
      }

      // The test starts once this returns: from now on is its part.
      const startedAt = new Date(now()).toISOString();
      let page = pages.get(lease.id);
      if (!page) {
        page = (async () => {
          const { apiKey, apiUrl } = connection(options, context.env, () => {});
          const read = await client(apiKey, apiUrl)(
            'GET',
            `/device/sessions/${encodeURIComponent(lease.id)}`,
            undefined,
            context.signal,
          );
          if (read.status >= 300 || !read.json?.session)
            throw failure(`reading device session ${lease.id}`, read);
          const { monitor_url: monitorUrl } = read.json.session as SessionBlock;
          if (!monitorUrl)
            throw new Error(
              `DeviceCloud: session ${lease.id} has no console page to link a test's video to`,
            );
          return monitorUrl;
        })();
        pages.set(lease.id, page);
        // A failed read is tried again by the next attempt, not remembered.
        page.catch(() => pages.delete(lease.id));
      }

      const monitorUrl = await page;
      return {
        startedAt,
        // No request here: stopping can't fail once the test is over.
        async stop() {
          const url = new URL(monitorUrl);
          url.searchParams.set('from', startedAt);
          url.searchParams.set('to', new Date(now()).toISOString());
          return { mediaType: 'text/html', url: url.href };
        },
      };
    },

    async release(lease, context) {
      // The runner's device: it is the runner's to tear down.
      if (isHosted(context.env)) return;

      stopKeepingOpen(lease.id);
      const { apiKey, apiUrl } = connection(options, context.env, context.log);
      const stopped = await client(apiKey, apiUrl)(
        'DELETE',
        `/device/sessions/${encodeURIComponent(lease.id)}`,
        undefined,
        context.signal,
      );
      // 404 and 409: already gone, which is what was asked for.
      if (
        stopped.status >= 300 &&
        stopped.status !== 404 &&
        stopped.status !== 409
      ) {
        throw failure(`stopping device session ${lease.id}`, stopped);
      }
    },
  };
}
