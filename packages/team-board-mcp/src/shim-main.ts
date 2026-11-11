/** Entry point the agent CLI runs: the Team Board MCP server on stdio. */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { BoardConnection, parseShimArgs, startShim, takeToken } from './shim.js';

try {
  const args = parseShimArgs(process.argv.slice(2));
  const connection = await BoardConnection.connect(args.endpoint, takeToken(args.tokenFile));
  await startShim({ connection, planner: args.planner }, new StdioServerTransport());
} catch (err) {
  process.stderr.write(`team-board: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
