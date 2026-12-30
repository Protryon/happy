/**
 * Happy MCP STDIO Bridge
 *
 * STDIO MCP server offering whatever tools the session's Happy HTTP MCP server
 * has: it lists them there and forwards each call, using
 * StreamableHTTPClientTransport.
 *
 * Configure the target HTTP MCP URL via env var `HAPPY_HTTP_MCP_URL` or
 * via CLI flag `--url <http://127.0.0.1:PORT>`.
 *
 * Note: This process must not print to stdout as it would break MCP STDIO.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

/** Sending a linked agent files can take a few tries of 45 s each. */
const CALL_TIMEOUT_MS = 5 * 60_000;

function parseArgs(argv: string[]): { url: string | null } {
  let url: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--url' && i + 1 < argv.length) {
      url = argv[i + 1];
      i++;
    }
  }
  return { url };
}

async function main() {
  // Resolve target HTTP MCP URL
  const { url: urlFromArgs } = parseArgs(process.argv.slice(2));
  const baseUrl = urlFromArgs || process.env.HAPPY_HTTP_MCP_URL || '';

  if (!baseUrl) {
    // Write to stderr; never stdout.
    process.stderr.write(
      '[happy-mcp] Missing target URL. Set HAPPY_HTTP_MCP_URL or pass --url <http://127.0.0.1:PORT>\n'
    );
    process.exit(2);
  }

  let connecting: Promise<Client> | null = null;

  function httpClient(): Promise<Client> {
    connecting ??= (async () => {
      const client = new Client(
        { name: 'happy-stdio-bridge', version: '1.0.0' },
        { capabilities: {} }
      );
      await client.connect(new StreamableHTTPClientTransport(new URL(baseUrl)));
      return client;
    })().catch((error) => {
      connecting = null;
      throw error;
    });
    return connecting;
  }

  const server = new Server(
    { name: 'Happy MCP Bridge', version: '1.0.0' },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const { tools } = await (await httpClient()).listTools();
    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      const client = await httpClient();
      return await client.callTool(request.params, undefined, { timeout: CALL_TIMEOUT_MS });
    } catch (error) {
      return {
        content: [
          { type: 'text', text: `${request.params.name} failed: ${error instanceof Error ? error.message : String(error)}` },
        ],
        isError: true,
      };
    }
  });

  // Start STDIO transport
  await server.connect(new StdioServerTransport());
}

// Start and surface fatal errors to stderr only
main().catch((err) => {
  try {
    process.stderr.write(`[happy-mcp] Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  } finally {
    process.exit(1);
  }
});
