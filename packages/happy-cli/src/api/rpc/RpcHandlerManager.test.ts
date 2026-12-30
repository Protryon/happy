import { expect, it, vi } from 'vitest';
import type { Socket } from 'socket.io-client';
import { decodeBase64, decrypt, encodeBase64, encrypt, getRandomBytes } from '../encryption';
import { RpcHandlerManager } from './RpcHandlerManager';

it.each(['legacy', 'dataKey'] as const)('%s only dispatches authenticated RPC params', async variant => {
    const key = getRandomBytes(32);
    const manager = new RpcHandlerManager({ scopePrefix: 'test', encryptionKey: key, encryptionVariant: variant, logger: vi.fn() });
    const handler = vi.fn(() => 'ok');
    manager.registerHandler('check', handler);
    const call = async (params: string) => decrypt(key, variant, decodeBase64(await manager.handleRequest({ method: 'test:check', params })));

    for (const input of ['', encodeBase64(encrypt(getRandomBytes(32), variant, {}))]) {
        expect(await call(input)).toHaveProperty('error');
        expect(handler).not.toHaveBeenCalled();
    }
    for (const params of [{}, { value: 'hello' }]) {
        expect(await call(encodeBase64(encrypt(key, variant, params)))).toBe('ok');
        expect(handler).toHaveBeenLastCalledWith(params);
    }
});

it('hands a raw handler its params as they came, and registers it with the server', async () => {
    const manager = new RpcHandlerManager({ scopePrefix: 'test', encryptionKey: getRandomBytes(32), encryptionVariant: 'dataKey', logger: vi.fn() });
    manager.registerRawHandler('agent-link', async (params) => `got ${params}`);
    const emit = vi.fn();
    manager.onSocketConnect({ emit } as unknown as Socket);
    expect(emit).toHaveBeenCalledWith('rpc-register', { method: 'test:agent-link' });
    expect(await manager.handleRequest({ method: 'test:agent-link', params: 'x.y' })).toBe('got x.y');
});
