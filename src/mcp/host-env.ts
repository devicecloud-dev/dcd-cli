/**
 * Variables of the MCP server's own environment that a tool call may pass on
 * to a run, by name (`envFromHost`). A secret such as a model key then reaches
 * the run without being in a tool call's arguments, where the agent and its
 * transcript would see it.
 *
 * Only the names listed in `DCD_MCP_ENV_ALLOW` (comma-separated), set by
 * whoever configured the server, can be passed on. Without it none can. An
 * agent picks the project a run executes, so an unrestricted `envFromHost`
 * would let it send any variable of this machine to code of its choosing.
 *
 * The same code runs on this machine first, when the project's tests are
 * listed, and for the same reason gets none of the server's environment there
 * (`services/e2e/child-env.ts`): the two have to hold together.
 */

export const ENV_ALLOW_VAR = 'DCD_MCP_ENV_ALLOW';

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The names the server's configuration lets a tool call pass on. */
export function allowedHostEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  return (env[ENV_ALLOW_VAR] ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
}

/**
 * The named variables as `NAME=value` pairs, as a run's environment takes
 * them. Throws, naming the variable, for a name that is not allowed or not
 * set: a run that silently lacked its key would fail later and less clearly.
 */
export function hostEnvPairs(
  names: readonly string[] | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  if (!names?.length) return [];
  const allowed = new Set(allowedHostEnv(env));
  return names.map((name) => {
    if (!NAME.test(name)) {
      throw new Error(
        `envFromHost takes variable names, and "${name}" is not one.`,
      );
    }

    if (!allowed.has(name)) {
      throw new Error(
        `envFromHost: ${name} may not be passed on. The MCP server only passes on the variables named in its ${ENV_ALLOW_VAR} setting (comma-separated)` +
          (allowed.size > 0 ? `: ${[...allowed].join(', ')}.` : ', which is not set.'),
      );
    }

    const value = env[name];
    if (value === undefined || value === '') {
      throw new Error(
        `envFromHost: ${name} is not set in the MCP server's environment.`,
      );
    }

    return `${name}=${value}`;
  });
}
