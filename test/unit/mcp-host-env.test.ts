import { expect } from 'chai';

import { allowedHostEnv, hostEnvPairs } from '../../src/mcp/host-env.js';

/**
 * `envFromHost` on `dcd_run_cloud_test`: variables the MCP server passes to a
 * run from its own environment, so a secret is never in a tool call. An agent
 * picks the code a run executes, so it may only name variables the person who
 * configured the server listed.
 */
describe('variables the MCP server passes on to a run', () => {
  const env = {
    AWS_SECRET_ACCESS_KEY: 'not-for-a-run',
    DCD_MCP_ENV_ALLOW: 'MODEL_KEY, OTHER_KEY',
    EMPTY: '',
    MODEL_KEY: 'a=b=c',
  };

  const refused = (names: string[], from: Record<string, string> = env) => {
    try {
      hostEnvPairs(names, from);
    } catch (error) {
      return (error as Error).message;
    }

    throw new Error('expected it to throw');
  };

  it('are none unless asked for', () => {
    expect(hostEnvPairs(undefined, env)).to.deep.equal([]);
    expect(hostEnvPairs([], env)).to.deep.equal([]);
  });

  it('are the named ones, as the run takes them', () => {
    expect(hostEnvPairs(['MODEL_KEY'], env)).to.deep.equal([
      'MODEL_KEY=a=b=c',
    ]);
  });

  it('are only ones the server was set up to pass on', () => {
    expect(allowedHostEnv(env)).to.deep.equal(['MODEL_KEY', 'OTHER_KEY']);

    const said = refused(['AWS_SECRET_ACCESS_KEY']);
    expect(said).to.match(
      /AWS_SECRET_ACCESS_KEY may not be passed on.*DCD_MCP_ENV_ALLOW.*: MODEL_KEY, OTHER_KEY\./,
    );
    expect(said).to.not.include('not-for-a-run');
  });

  it('are none at all without the setting', () => {
    expect(refused(['MODEL_KEY'], { MODEL_KEY: 'sk-test' })).to.match(
      /MODEL_KEY may not be passed on.*DCD_MCP_ENV_ALLOW setting \(comma-separated\), which is not set\./,
    );
  });

  it('must be set: a run without its key would fail later and less clearly', () => {
    expect(refused(['OTHER_KEY'])).to.include(
      "OTHER_KEY is not set in the MCP server's environment",
    );
    expect(
      refused(['EMPTY'], { ...env, DCD_MCP_ENV_ALLOW: 'EMPTY' }),
    ).to.include('EMPTY is not set');
  });

  it('must be names', () => {
    expect(refused(['MODEL_KEY=x'])).to.include('is not one');
    expect(refused(['$(id)'])).to.include('is not one');
  });
});
