/**
 * The "Options" rows `dcd cloud` prints before it submits a run.
 *
 * That output lands in terminal scrollback, CI logs and agent transcripts, so
 * it must never carry a secret. Flags whose value is a credential are left
 * out, and `--env` shows each variable's name with its value masked: `-e` is
 * how passwords and tokens reach flows, and the upload encrypts them.
 */

/** Flags left out of the summary: their value is a credential. */
const SENSITIVE_FLAGS = new Set([
  'api-key',
  'apiKey',
  'moropo-v1-api-key',
  // A signed (bearer-style) download URL.
  'app-url',
  'appUrl',
]);

const MASK = '***';

/**
 * `KEY=VALUE` pairs with each value replaced by `***`, for output. The key is
 * everything before the first `=`, as the submission parses it. An entry with
 * no `=` is sent as an empty variable of that name, so it is shown as is.
 */
export function maskEnvValues(pairs: string[]): string[] {
  return pairs.map((pair) => {
    const eq = pair.indexOf('=');
    return eq === -1 ? pair : `${pair.slice(0, eq)}=${MASK}`;
  });
}

export interface OptionsSummaryInput {
  /** The parsed flags, as citty gives them. */
  args: Record<string, unknown>;
  /** The flag names the command defines (citty adds alias duplicates to `args`). */
  canonicalKeys: ReadonlySet<string>;
  /**
   * Repeatable flags, with every occurrence collected from argv (`args` only
   * holds the last one). Shown from here instead of from `args`.
   */
  repeatable: Record<string, string[]>;
}

/** The summary's `[flag, value]` rows: set flags only, secrets left out or masked. */
export function optionsSummaryFields({
  args,
  canonicalKeys,
  repeatable,
}: OptionsSummaryInput): Array<[string, string]> {
  const rows: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(args)) {
    if (!canonicalKeys.has(key)) continue;
    if (key in repeatable) continue;
    if (SENSITIVE_FLAGS.has(key)) continue;
    if (value === undefined || value === null || value === false) continue;
    const asString = String(value);
    if (asString.length > 0) rows.push([key, asString]);
  }
  for (const [key, values] of Object.entries(repeatable)) {
    if (values.length === 0) continue;
    const shown = key === 'env' ? maskEnvValues(values) : values;
    rows.push([key, shown.join(', ')]);
  }
  return rows;
}
