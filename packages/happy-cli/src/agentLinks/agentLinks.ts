/**
 * This session's side of its agent links: who it is linked to, sending them
 * messages and files, and taking theirs.
 *
 * A message received is written to this session's own log as a user message
 * and only then acknowledged. The log brings it back like one from the app,
 * so it is shown, queued and, if the process dies, still there.
 */

import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';

import { decryptBlob, encryptBlob } from '@/api/encryption';
import type { ApiSessionClient } from '@/api/apiSession';
import type { UserMessage } from '@/api/types';
import { detectSupportedImageType } from '@/codex/utils/imageInput';
import { logger } from '@/ui/logger';
import {
    AGENT_LINK_METHOD,
    agentLabel,
    linkFileKey,
    linkedPrompt,
    MAX_FILE_BYTES,
    MAX_FILES,
    MAX_HOPS,
    MAX_TEXT_BYTES,
    NOT_LINKED,
    openRequest,
    openResponse,
    readLinks,
    sealRequest,
    sealResponse,
    type AgentIdentity,
    type AgentLink,
    type AgentStatus,
    type LinkFile,
    type LinkMessage,
    type LinkResponse,
} from './protocol';

const SEND_ATTEMPTS = 3;
/** However the chain is counted, one session takes no more than this in [RATE_WINDOW_MS]. */
const MAX_RECEIVED = 40;
const RATE_WINDOW_MS = 10 * 60 * 1000;

export type LinkedAgent = AgentIdentity & {
    sessionId: string;
    /** Null when it could not be reached. */
    status: AgentStatus | null;
};

export interface AgentLinks {
    hasLinks(): boolean;
    list(): Promise<LinkedAgent[]>;
    /** Returns what to tell the agent; throws with a reason it can act on. */
    send(to: string, text: string, files?: string[]): Promise<string>;
    /** Called when this session gets its first link or loses its last. */
    onAvailabilityChange(listener: () => void): void;
}

export function createAgentLinks(session: ApiSessionClient): AgentLinks {
    const listeners: Array<() => void> = [];
    const known = new Map<string, AgentIdentity>();
    const receiving = new Map<string, Promise<LinkResponse>>();
    let receivedAt: number[] = [];
    // Agent messages behind what this agent is doing now, back to the user's last.
    let chain = 0;

    const links = () => readLinks(session.getMetadata(), session.sessionId);
    let available = links().length > 0;

    const pausedReason = `Linked agents have exchanged ${MAX_HOPS} messages without one from the user, so they are paused. Do not retry. Tell the user where things stand and ask whether to go on; their next message lets you continue.`;

    function identity(): AgentIdentity {
        const metadata = session.getMetadata();
        return {
            name: metadata?.summary?.text || metadata?.name || basename(metadata?.path ?? '') || 'Agent',
            ...(metadata?.flavor ? { flavor: metadata.flavor } : {}),
            ...(metadata?.host ? { host: metadata.host } : {}),
            ...(metadata?.path ? { path: metadata.path } : {}),
        };
    }

    function identityOf(link: AgentLink): AgentIdentity {
        return known.get(link.sessionId) ?? { name: link.name || link.sessionId, flavor: link.flavor, host: link.host };
    }

    /** One call; `retry` when it may have arrived without an answer. */
    async function call(link: AgentLink, params: string): Promise<{ response: LinkResponse } | { error: string; retry: boolean }> {
        const answer = await session.callRpc(`${link.sessionId}:${AGENT_LINK_METHOD}`, params);
        if (!answer.ok) {
            return answer.error === 'RPC method not available'
                ? { error: 'it is not running, or its computer is offline', retry: false }
                : { error: 'it did not answer', retry: true };
        }
        if (answer.result === NOT_LINKED) return { error: 'it is no longer linked to this session', retry: false };
        const response = openResponse(link, answer.result ?? '');
        if (!response) return { error: 'its Happy version does not support agent links', retry: false };
        if (response.ok) known.set(link.sessionId, response.agent);
        return { response };
    }

    async function ask(link: AgentLink): Promise<LinkedAgent> {
        const result = await call(link, sealRequest(link, { t: 'info', from: session.sessionId, to: link.sessionId }));
        const status = 'response' in result && result.response.ok ? result.response.status : null;
        return { sessionId: link.sessionId, ...identityOf(link), status };
    }

    async function find(to: string): Promise<AgentLink> {
        const all = links();
        if (all.length === 0) throw new Error('This session is not linked to any other agent.');
        const wanted = to.trim().toLowerCase();
        const byId = all.find((link) => link.sessionId.toLowerCase() === wanted);
        if (byId) return byId;
        const named = () => all.filter((link) => identityOf(link).name.toLowerCase() === wanted);
        let matches = named();
        if (matches.length !== 1) {
            // Titles change: ask before giving up on a name.
            await Promise.all(all.map(ask));
            matches = named();
        }
        if (matches.length === 1) return matches[0];
        const choices = all.map((link) => `${identityOf(link).name} (${link.sessionId})`).join(', ');
        throw new Error(`${matches.length > 1 ? 'More than one linked agent is' : 'No linked agent is'} called "${to}". Use the session id of one of: ${choices}`);
    }

    async function upload(link: AgentLink, paths: string[]): Promise<LinkFile[]> {
        if (paths.length > MAX_FILES) throw new Error(`Send at most ${MAX_FILES} files in one message.`);
        const cwd = session.getMetadata()?.path ?? process.cwd();
        const files: Array<{ name: string; data: Uint8Array }> = [];
        // All read before any is sent, so a wrong path sends nothing.
        for (const path of paths) {
            const full = resolve(cwd, path);
            const info = await stat(full).catch(() => null);
            if (!info?.isFile()) throw new Error(`${path} is not a file. Nothing was sent.`);
            if (info.size > MAX_FILE_BYTES) throw new Error(`${path} is larger than 10 MB, the most one file can be. Nothing was sent.`);
            files.push({ name: basename(full), data: new Uint8Array(await readFile(full)) });
        }
        const key = await linkFileKey(link);
        const sent: LinkFile[] = [];
        for (const { name, data } of files) {
            const ref = await session.uploadBlob(name, encryptBlob(data, key));
            const image = detectSupportedImageType(data);
            sent.push({ ref, name, size: data.length, mimeType: image?.mimeType ?? 'application/octet-stream' });
        }
        return sent;
    }

    async function send(to: string, text: string, paths: string[] = []): Promise<string> {
        if (!text.trim() && paths.length === 0) throw new Error('The message is empty.');
        if (Buffer.byteLength(text) > MAX_TEXT_BYTES) throw new Error('The message is too long. Put the long part in a file and send that.');
        if (chain + 1 > MAX_HOPS) throw new Error(pausedReason);
        const link = await find(to);
        const files = await upload(link, paths);
        // Sealed once: a retry is the same message, which the other side takes only once.
        const params = sealRequest(link, {
            t: 'message',
            from: session.sessionId,
            to: link.sessionId,
            id: randomUUID(),
            hop: chain + 1,
            sender: identity(),
            text,
            files,
        });
        let failure = '';
        for (let attempt = 0; attempt < SEND_ATTEMPTS; attempt++) {
            const result = await call(link, params);
            if ('response' in result) {
                if (!result.response.ok) throw new Error(result.response.error);
                const { name } = identityOf(link);
                const when = {
                    idle: 'It is starting on it now.',
                    working: 'It is busy and will read it along with its current work.',
                    terminal: 'Someone is using it in its terminal, so it will read this once that session is back in the app.',
                }[result.response.status];
                return `Delivered to ${name}. ${when} If it replies, the reply arrives here as a new message: do not wait or poll for it.`;
            }
            failure = result.error;
            if (!result.retry) throw new Error(`Not delivered to ${identityOf(link).name}: ${failure}.`);
        }
        throw new Error(`${identityOf(link).name} could not confirm the message: ${failure}. It may or may not have arrived.`);
    }

    async function receive(link: AgentLink, message: LinkMessage): Promise<LinkResponse> {
        if (message.hop > MAX_HOPS) return { ok: false, error: pausedReason };
        const now = Date.now();
        receivedAt = receivedAt.filter((time) => now - time < RATE_WINDOW_MS);
        if (receivedAt.length >= MAX_RECEIVED) {
            return { ok: false, error: `${identity().name} has had too many messages from linked agents in the last few minutes. Nothing was delivered. Carry on without it, or tell the user.` };
        }
        receivedAt.push(now);

        const key = await linkFileKey(link);
        const envelopes = [];
        for (const file of message.files) {
            const data = decryptBlob(await session.downloadAttachment(file.ref, link.sessionId), key);
            if (!data) throw new Error('A file could not be opened');
            envelopes.push(await session.uploadLocalImageAttachmentEnvelope({
                data,
                name: file.name,
                mimeType: file.mimeType ?? 'application/octet-stream',
            }));
        }
        const text = message.text.trim() ? message.text : `Sent ${message.files.length === 1 ? 'a file' : `${message.files.length} files`}.`;
        const { name, flavor, host } = message.sender;
        // The server keeps the first message of each local id: one delivered twice is stored once.
        await session.storeMessages([
            ...envelopes.map((envelope, index) => ({
                localId: `link:${message.id}:${index}`,
                content: { role: 'session', content: { type: 'session', data: envelope }, meta: { sentFrom: 'linked-agent' } },
            })),
            {
                localId: `link:${message.id}`,
                content: {
                    role: 'user',
                    content: { type: 'text', text: linkedPrompt(link.sessionId, message.sender, text) },
                    meta: {
                        sentFrom: 'linked-agent',
                        displayText: text,
                        linkedAgent: { sessionId: link.sessionId, name, flavor, host, hop: message.hop },
                    },
                },
            },
        ]);
        logger.debug('[agentLinks] Message received', { from: link.sessionId, hop: message.hop, files: message.files.length });
        return { ok: true, status: session.activity(), agent: identity() };
    }

    session.rpcHandlerManager.registerRawHandler(AGENT_LINK_METHOD, async (params) => {
        const opened = openRequest(links(), session.sessionId, params);
        if (!opened) return NOT_LINKED;
        const { link, request } = opened;
        if (request.t === 'info') return sealResponse(link, { ok: true, status: session.activity(), agent: identity() });
        // The sender's next try, after a slow answer, joins the first.
        let pending = receiving.get(request.id);
        if (!pending) {
            pending = receive(link, request).catch((error): LinkResponse => {
                logger.debug('[agentLinks] Could not take a message', { error });
                receiving.delete(request.id);
                return { ok: false, error: `${identity().name} could not take the message. Nothing was delivered; you can try again.` };
            });
            receiving.set(request.id, pending);
            if (receiving.size > 200) receiving.delete(receiving.keys().next().value!);
        }
        return sealResponse(link, await pending);
    });

    session.on('user-message', (message: UserMessage) => {
        // The latest message decides: one the user has just set off, even by way
        // of another agent, starts this one over too.
        chain = message.meta?.linkedAgent?.hop ?? 0;
    });

    session.on('metadata', () => {
        const now = links().length > 0;
        if (now === available) return;
        available = now;
        logger.debug(`[agentLinks] ${now ? 'Linked to another agent' : 'No longer linked'}`);
        for (const listener of listeners) listener();
    });

    // The app offers to link sessions that say they can be.
    session.updateMetadata((metadata) => ({ ...metadata, acceptsAgentLinks: true }));

    return {
        hasLinks: () => links().length > 0,
        list: () => Promise.all(links().map(ask)),
        send,
        onAvailabilityChange: (listener) => { listeners.push(listener); },
    };
}

/** The list as the agent reads it. */
export function describeLinkedAgents(agents: LinkedAgent[]): string {
    if (agents.length === 0) return 'This session is not linked to any other agent.';
    return agents.map((agent) => {
        const status = agent.status === null
            ? 'unreachable: not running, or its computer is offline'
            : agent.status === 'terminal' ? 'in use in its terminal' : agent.status;
        const place = [agent.host, agent.path].filter(Boolean).join(':');
        return `- ${agent.name} (${agentLabel(agent.flavor)}${place ? `, ${place}` : ''}), ${status}. Session id: ${agent.sessionId}`;
    }).join('\n');
}
