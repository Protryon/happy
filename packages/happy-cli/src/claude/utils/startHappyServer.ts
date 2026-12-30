/**
 * Happy MCP server
 * Provides Happy CLI specific tools: chat session title management and, while
 * the session is linked to other agents, messaging them
 *
 * Uses stateless StreamableHTTP: each request gets a fresh McpServer + transport.
 * This is required by MCP SDK >=1.27 which rejects reuse of an already-connected transport.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createServer } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { AddressInfo } from "node:net";
import { z } from "zod";
import { logger } from "@/ui/logger";
import { ApiSessionClient } from "@/api/apiSession";
import { randomUUID } from "node:crypto";
import { isLocalClient } from "@/utils/localClient";
import { describeLinkedAgents, type AgentLinks } from "@/agentLinks/agentLinks";

const LINK_TOOL_NAMES = ['list_linked_agents', 'message_linked_agent'];

function registerLinkTools(mcp: McpServer, links: AgentLinks) {
    // Claude otherwise hides tools behind a search; these are only here because they are wanted.
    const _meta = { 'anthropic/alwaysLoad': true };
    const answer = async (run: () => Promise<string>) => {
        try {
            return { content: [{ type: 'text' as const, text: await run() }], isError: false };
        } catch (error) {
            return { content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
        }
    };

    mcp.registerTool('list_linked_agents', {
        description: 'List the agents the user linked to this session through Happy: their names, where they run, and whether each is idle or working. They may be other kinds of agent, on other computers.',
        title: 'List Linked Agents',
        inputSchema: {},
        annotations: { readOnlyHint: true },
        _meta,
    }, () => answer(async () => describeLinkedAgents(await links.list())));

    mcp.registerTool('message_linked_agent', {
        description: 'Send a message, and files if needed, to an agent the user linked to this session through Happy. It has its own conversation and sees only what you send, so give it the context it needs. A reply arrives later as a new message in this session: do not wait or poll for it.',
        title: 'Message Linked Agent',
        inputSchema: {
            to: z.string().describe('The linked agent: its name, or its session id from list_linked_agents or from the message being answered'),
            message: z.string().describe('What to tell it'),
            files: z.array(z.string()).optional().describe('Paths of files on this computer to send with the message, up to 10 MB each. The other agent gets copies on its own computer.'),
        },
        _meta,
    }, (args) => answer(() => links.send(args.to, args.message, args.files)));
}

function createMcpServer(handler: (title: string) => Promise<{ success: boolean; error?: string }>, links?: AgentLinks): McpServer {
    const mcp = new McpServer({
        name: "Happy MCP",
        version: "1.0.0",
    });

    mcp.registerTool('change_title', {
        description: 'Change the title of the current chat session',
        title: 'Change Chat Title',
        inputSchema: {
            title: z.string().describe('The new title for the chat session'),
        },
    }, async (args) => {
        const response = await handler(args.title);
        logger.debug('[happyMCP] Response:', response);

        if (response.success) {
            return {
                content: [
                    {
                        type: 'text',
                        text: `Successfully changed chat title to: "${args.title}"`,
                    },
                ],
                isError: false,
            };
        } else {
            return {
                content: [
                    {
                        type: 'text',
                        text: `Failed to change chat title: ${response.error || 'Unknown error'}`,
                    },
                ],
                isError: true,
            };
        }
    });

    if (links?.hasLinks()) registerLinkTools(mcp, links);

    return mcp;
}

export async function startHappyServer(client: ApiSessionClient, links?: AgentLinks) {
    logger.debug(`[happyMCP] server:start sessionId=${client.sessionId}`);

    const handler = async (title: string) => {
        logger.debug('[happyMCP] Changing title to:', title);
        try {
            client.sendClaudeSessionMessage({
                type: 'summary',
                summary: title,
                leafUuid: randomUUID()
            });
            return { success: true };
        } catch (error) {
            return { success: false, error: String(error) };
        }
    };

    // Clients listening for notifications (their open GET), told when linking
    // the session changes its tools.
    const listening = new Set<McpServer>();
    links?.onAvailabilityChange(() => {
        for (const mcp of listening) mcp.sendToolListChanged();
    });

    const server = createServer(async (req, res) => {
        if (!isLocalClient(req)) {
            res.writeHead(403).end();
            return;
        }
        const mcp = createMcpServer(handler, links);
        if (req.method === 'GET') {
            listening.add(mcp);
            res.on('close', () => listening.delete(mcp));
        }
        try {
            const transport = new StreamableHTTPServerTransport({
                sessionIdGenerator: undefined
            });
            await mcp.connect(transport);
            await transport.handleRequest(req, res);
            res.on('close', () => {
                transport.close();
                mcp.close();
            });
        } catch (error) {
            logger.debug("Error handling request:", error);
            if (!res.headersSent) {
                res.writeHead(500).end();
            }
            mcp.close();
        }
    });

    const baseUrl = await new Promise<URL>((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            const addr = server.address() as AddressInfo;
            resolve(new URL(`http://127.0.0.1:${addr.port}`));
        });
    });

    logger.debug(`[happyMCP] server:ready sessionId=${client.sessionId} url=${baseUrl.toString()}`);

    return {
        url: baseUrl.toString(),
        toolNames: ['change_title', ...(links ? LINK_TOOL_NAMES : [])],
        stop: () => {
            logger.debug(`[happyMCP] server:stop sessionId=${client.sessionId}`);
            server.close();
        }
    }
}
