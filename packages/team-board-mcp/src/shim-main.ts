/** Entry point the agent CLI runs: the Team Board MCP server on stdio. */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { parseShimArgs, startShim } from './shim.js';

try {
  await startShim(parseShimArgs(process.argv.slice(2)), new StdioServerTransport());
} catch (err) {
  process.stderr.write(`team-board: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
