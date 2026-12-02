import { expect } from 'chai';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  CliAuthGateway,
  SessionRefreshError,
} from '../../src/gateways/cli-auth-gateway.js';
import { resolveAuth } from '../../src/utils/auth.js';
import { getCliVersion } from '../../src/utils/cli.js';
import {
  clearConfig,
  configFileMode,
  getConfigPath,
  readConfig,
  resolveApiUrl,
  writeConfig,
} from '../../src/utils/config-store.js';

const ORIGINAL_ENV = { ...process.env };

function withTempConfigDir<T>(fn: () => T | Promise<T>): Promise<T> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcd-auth-test-'));
  process.env.DCD_CONFIG_DIR = tmp;
  return Promise.resolve(fn()).finally(() => {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* noop */ }
    if (ORIGINAL_ENV.DCD_CONFIG_DIR) {
      process.env.DCD_CONFIG_DIR = ORIGINAL_ENV.DCD_CONFIG_DIR;
    } else {
      delete process.env.DCD_CONFIG_DIR;
    }
  });
}

describe('config-store', () => {
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('writes a file with 0600 permissions in the chosen dir', async () => {
    if (process.platform === 'win32') return; // permission bits are meaningless on Windows
    await withTempConfigDir(() => {
      writeConfig({
        version: 1,
        env: 'prod',
        api_url: 'https://api.devicecloud.dev',
        supabase_url: 'https://cloud.devicecloud.dev',
      });
      const mode = configFileMode();
      expect(mode).to.equal(0o600);
      expect(fs.existsSync(getConfigPath())).to.equal(true);
    });
  });

  it('readConfig returns null when no file exists', async () => {
    await withTempConfigDir(() => {
      expect(readConfig()).to.equal(null);
    });
  });

  it('clearConfig removes the stored file', async () => {
    await withTempConfigDir(() => {
      writeConfig({
        version: 1,
        env: 'prod',
        api_url: 'https://api.devicecloud.dev',
        supabase_url: 'https://cloud.devicecloud.dev',
      });
      clearConfig();
      expect(readConfig()).to.equal(null);
    });
  });
});

// Regression coverage for #16: session commands must honor the api_url stored
// by `dcd login` instead of always defaulting to prod, otherwise a dev/staging
// Bearer token is sent to prod and rejected as "Invalid or expired JWT".
describe('resolveApiUrl precedence', () => {
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('prefers an explicit flag over the stored config', async () => {
    await withTempConfigDir(() => {
      writeConfig({
        version: 1,
        env: 'dev',
        api_url: 'https://api.dev.devicecloud.dev',
        supabase_url: 'https://lbmsowehtjwnqlurpemb.supabase.co',
      });
      expect(resolveApiUrl('https://api.devicecloud.dev')).to.equal(
        'https://api.devicecloud.dev',
      );
    });
  });

  it('falls back to the stored api_url when no flag is given', async () => {
    await withTempConfigDir(() => {
      writeConfig({
        version: 1,
        env: 'dev',
        api_url: 'https://api.dev.devicecloud.dev',
        supabase_url: 'https://lbmsowehtjwnqlurpemb.supabase.co',
      });
      expect(resolveApiUrl(undefined)).to.equal('https://api.dev.devicecloud.dev');
      // A blank/whitespace flag is treated as "not provided".
      expect(resolveApiUrl('   ')).to.equal('https://api.dev.devicecloud.dev');
    });
  });

  it('defaults to prod when neither a flag nor a stored config exists', async () => {
    await withTempConfigDir(() => {
      expect(resolveApiUrl(undefined)).to.equal('https://api.devicecloud.dev');
    });
  });
});

describe('resolveAuth precedence', () => {
  beforeEach(() => {
    delete process.env.DEVICE_CLOUD_API_KEY;
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('prefers --api-key flag over env var and stored session', async () => {
    await withTempConfigDir(async () => {
      process.env.DEVICE_CLOUD_API_KEY = 'env-key';
      writeConfig({
        version: 1,
        env: 'prod',
        api_url: 'https://api.devicecloud.dev',
        supabase_url: 'https://cloud.devicecloud.dev',
        session: {
          access_token: 'a',
          refresh_token: 'r',
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          user_email: 'u@example.com',
          user_id: 'u1',
        },
        current_org_id: '42',
      });

      const auth = await resolveAuth({ apiKeyFlag: 'flag-key' });
      expect(auth.mode).to.equal('apiKey');
      expect(auth.headers['x-app-api-key']).to.equal('flag-key');
    });
  });

  it('falls back to DEVICE_CLOUD_API_KEY env var when no flag given', async () => {
    await withTempConfigDir(async () => {
      process.env.DEVICE_CLOUD_API_KEY = 'env-key';
      writeConfig({
        version: 1,
        env: 'prod',
        api_url: 'https://api.devicecloud.dev',
        supabase_url: 'https://cloud.devicecloud.dev',
        session: {
          access_token: 'a',
          refresh_token: 'r',
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          user_email: 'u@example.com',
          user_id: 'u1',
        },
        current_org_id: '42',
      });

      const auth = await resolveAuth({ apiKeyFlag: undefined });
      expect(auth.mode).to.equal('apiKey');
      expect(auth.headers['x-app-api-key']).to.equal('env-key');
    });
  });

  it('throws when no credentials of any kind are available', async () => {
    await withTempConfigDir(async () => {
      let caught: Error | null = null;
      try {
        await resolveAuth({ apiKeyFlag: undefined });
      } catch (e) {
        caught = e as Error;
      }
      expect(caught).to.not.equal(null);
      expect(caught!.message).to.match(/api key|DEVICE_CLOUD_API_KEY|dcd login/i);
    });
  });

  it('surfaces definitive vs transient refresh failures via SessionRefreshError', () => {
    const dead = new SessionRefreshError('Invalid Refresh Token: Already Used', true);
    const blip = new SessionRefreshError('fetch failed', false);
    expect(dead.definitive).to.equal(true);
    expect(blip.definitive).to.equal(false);
    expect(dead).to.be.instanceOf(Error);
  });

  for (const definitive of [true, false]) {
    it(`keeps the stored session when a refresh fails (definitive: ${definitive})`, async () => {
      const original = CliAuthGateway.refresh;
      CliAuthGateway.refresh = () =>
        Promise.reject(new SessionRefreshError('Legacy API keys are disabled', definitive));
      try {
        await withTempConfigDir(async () => {
          delete process.env.DEVICE_CLOUD_API_KEY;
          const session = {
            access_token: 'a',
            refresh_token: 'r',
            expires_at: Math.floor(Date.now() / 1000) - 60,
            user_email: 'u@example.com',
            user_id: 'u1',
          };
          writeConfig({
            version: 1,
            env: 'dev',
            api_url: 'https://api.dev.devicecloud.dev',
            supabase_url: 'https://lbmsowehtjwnqlurpemb.supabase.co',
            session,
            current_org_id: '42',
            current_org_name: 'Acme',
          });

          let caught: unknown = null;
          try {
            await resolveAuth({ apiKeyFlag: undefined });
          } catch (error) {
            caught = error;
          }
          expect(caught).to.be.instanceOf(SessionRefreshError);

          const after = readConfig();
          expect(after!.session).to.deep.equal(session);
          expect(after!.current_org_id).to.equal('42');
        });
      } finally {
        CliAuthGateway.refresh = original;
      }
    });
  }

  it('uses a non-expired stored session as a last resort', async () => {
    await withTempConfigDir(async () => {
      writeConfig({
        version: 1,
        env: 'prod',
        api_url: 'https://api.devicecloud.dev',
        supabase_url: 'https://cloud.devicecloud.dev',
        session: {
          access_token: 'bearer-token',
          refresh_token: 'refresh',
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          user_email: 'u@example.com',
          user_id: 'u1',
        },
        current_org_id: '42',
      });

      const auth = await resolveAuth({ apiKeyFlag: undefined });
      expect(auth.mode).to.equal('bearer');
      expect(auth.headers.authorization).to.equal('Bearer bearer-token');
      expect(auth.headers['x-dcd-org']).to.equal('42');
    });
  });
});

// the API records which CLI and CI wrapper sent each upload, so the
// identity has to ride on every request, whichever credential is used.
describe('resolveAuth client identity headers', () => {
  // Everything ci.ts reads, so a run inside CI (GITHUB_ACTIONS) can't leak in.
  const CI_ENV = [
    'DCD_CI_PROVIDER',
    'DCD_CI_WRAPPER_VERSION',
    'GITHUB_ACTIONS',
    'BITRISE_IO',
    'BITRISE_BUILD_NUMBER',
    'BITBUCKET_BUILD_NUMBER',
    'EAS_BUILD',
    'EAS_BUILD_RUNNER',
    'EAS_BUILD_ID',
    'GITLAB_CI',
    'CIRCLECI',
  ];
  const cliVersion = getCliVersion();

  beforeEach(() => {
    delete process.env.DEVICE_CLOUD_API_KEY;
    for (const name of CI_ENV) delete process.env[name];
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('sends the CLI version and runtime on the --api-key, env and session paths', async () => {
    await withTempConfigDir(async () => {
      writeConfig({
        version: 1,
        env: 'prod',
        api_url: 'https://api.devicecloud.dev',
        supabase_url: 'https://cloud.devicecloud.dev',
        session: {
          access_token: 'bearer-token',
          refresh_token: 'refresh',
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          user_email: 'u@example.com',
          user_id: 'u1',
        },
        current_org_id: '42',
      });

      const flag = await resolveAuth({ apiKeyFlag: 'flag-key' });
      process.env.DEVICE_CLOUD_API_KEY = 'env-key';
      const env = await resolveAuth({ apiKeyFlag: undefined });
      const session = await resolveAuth({ apiKeyFlag: undefined, sessionOnly: true });

      for (const auth of [flag, env, session]) {
        expect(auth.headers['x-dcd-cli-version']).to.equal(cliVersion);
        // The suite runs under Node, so this is the npm package's value.
        expect(auth.headers['x-dcd-cli-runtime']).to.equal('node');
        expect(auth.headers).to.not.have.property('x-dcd-ci-provider');
        expect(auth.headers).to.not.have.property('x-dcd-ci-wrapper-version');
      }
      expect(session.headers.authorization).to.equal('Bearer bearer-token');
    });
  });

  it('sends the CI provider and wrapper version a DCD wrapper forwarded', async () => {
    process.env.DCD_CI_PROVIDER = 'bitbucket';
    process.env.DCD_CI_WRAPPER_VERSION = '1.5.0';

    const auth = await resolveAuth({ apiKeyFlag: 'flag-key' });

    expect(auth.headers).to.include({
      'x-app-api-key': 'flag-key',
      'x-dcd-cli-version': cliVersion,
      'x-dcd-ci-provider': 'bitbucket',
      'x-dcd-ci-wrapper-version': '1.5.0',
    });
  });

  it('sends an inferred provider without a wrapper version', async () => {
    process.env.GITLAB_CI = 'true';

    const auth = await resolveAuth({ apiKeyFlag: 'flag-key' });

    expect(auth.headers['x-dcd-ci-provider']).to.equal('gitlab');
    expect(auth.headers).to.not.have.property('x-dcd-ci-wrapper-version');
  });
});
