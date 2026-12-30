import { request } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { startHappyServer } from '@/claude/utils/startHappyServer';
import { startHookServer } from '@/claude/utils/startHookServer';
import type { ApiSessionClient } from '@/api/apiSession';

const stops: Array<() => void> = [];
afterEach(() => { stops.splice(0).forEach((stop) => stop()); });

function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<number> {
    return new Promise((resolve, reject) => {
        const req = request(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
        }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
        req.on('error', reject);
        req.end(JSON.stringify(body));
    });
}

const PAGES: Array<Record<string, string>> = [{ Host: 'site.example:80' }, { Origin: 'https://site.example' }];

describe('servers on 127.0.0.1', () => {
    it('session hooks are taken from programs, not from web pages', async () => {
        const onSessionHook = vi.fn();
        const server = await startHookServer({ onSessionHook });
        stops.push(server.stop);
        const url = `http://127.0.0.1:${server.port}/hook/session-start`;
        for (const headers of PAGES) expect(await post(url, { session_id: 'other' }, headers)).toBe(403);
        expect(onSessionHook).not.toHaveBeenCalled();
        expect(await post(url, { session_id: 'mine' })).toBe(200);
        expect(onSessionHook).toHaveBeenCalledWith('mine', { session_id: 'mine' });
    });

    it('so are MCP calls', async () => {
        const sendClaudeSessionMessage = vi.fn();
        const server = await startHappyServer({ sessionId: 's', sendClaudeSessionMessage } as unknown as ApiSessionClient);
        stops.push(server.stop);
        const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'change_title', arguments: { title: 'New' } } };
        for (const headers of PAGES) expect(await post(server.url, call, headers)).toBe(403);
        expect(sendClaudeSessionMessage).not.toHaveBeenCalled();
        expect(await post(server.url, call)).toBe(200);
        await vi.waitFor(() => expect(sendClaudeSessionMessage).toHaveBeenCalledTimes(1));
    });
});
