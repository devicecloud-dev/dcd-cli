import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { getCliVersion } from '../utils/cli.js';

import { isReadOnly } from './context.js';
import { registerDownloadArtifacts } from './tools/download-artifacts.js';
import { registerGetStatus } from './tools/get-status.js';
import { registerGetTeamSettings } from './tools/get-team-settings.js';
import { registerListDevices } from './tools/list-devices.js';
import { registerListRuns } from './tools/list-runs.js';
import { registerRetryTest } from './tools/retry-test.js';
import { registerRunCloudTest } from './tools/run-cloud-test.js';

/**
 * Build the devicecloud.dev MCP server with its tool set registered. Read-only
 * tools are always present; the tools that start tests on devices, the
 * billable `dcd_run_cloud_test` and the free `dcd_retry_test`, are omitted in
 * read-only mode (`DCD_MCP_READONLY=1` or `--read-only`).
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: 'devicecloud',
    version: getCliVersion(),
  });

  registerListDevices(server);
  registerListRuns(server);
  registerGetStatus(server);
  registerDownloadArtifacts(server);
  registerGetTeamSettings(server);

  if (!isReadOnly()) {
    registerRunCloudTest(server);
    registerRetryTest(server);
  }

  return server;
}
