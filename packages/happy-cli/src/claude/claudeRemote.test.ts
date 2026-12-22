import { beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeRemote, type SteerClaude } from './claudeRemote';
import { query } from '@/claude/sdk';
import type { EnhancedMode } from './loop';

// No provider process, credentials, transcript watcher, or real log files.
vi.mock('@/lib', () => ({ logger: { debug: vi.fn(), debugLargeJson: vi.fn() } }));
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), debugLargeJson: vi.fn() } }));
vi.mock('./utils/claudeCheckSession', () => ({ claudeCheckSession: () => true }));
vi.mock('./utils/path', () => ({ getProjectPath: () => '/fixture/claude-project' }));
vi.mock('@/modules/watcher/awaitFileExist', () => ({ awaitFileExist: async () => true }));

vi.mock('@/claude/sdk', () => ({
    query: vi.fn(),
    AbortError: class AbortError extends Error {},
}));

const mode: EnhancedMode = {
    permissionMode: 'default',
};

describe('claudeRemote', () => {
    beforeEach(() => {
        vi.mocked(query).mockReset();
    });

    const expired = 'Failed to authenticate: OAuth session expired and could not be refreshed';
    const authAssistant = {
        type: 'assistant',
        error: 'authentication_failed',
        parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'text', text: expired }] },
    };

    async function runMessages(sdkMessages: unknown[]) {
        vi.mocked(query).mockReturnValue({
            async *[Symbol.asyncIterator]() { yield* sdkMessages; },
        } as any);
        const onReady = vi.fn();
        const onCompletionEvent = vi.fn();
        const onMessage = vi.fn();
        const nextMessage = vi.fn()
            .mockResolvedValueOnce({ message: 'Original prompt', mode })
            .mockResolvedValue(null);
        await claudeRemote({
            sessionId: null,
            path: '/fixture/project',
            allowedTools: [],
            hookSettingsPath: '/fixture/settings.json',
            nextMessage, onReady, onCompletionEvent, onMessage,
            canCallTool: async () => ({ behavior: 'allow', updatedInput: {} }),
            isAborted: () => false,
            onSessionFound: vi.fn(),
        });
        return { onReady, onCompletionEvent, onMessage, nextMessage };
    }

    it('explains host OAuth expiry once and closes the turn as failed', async () => {
        const callbacks = await runMessages([
            authAssistant,
            { type: 'result', subtype: 'success', is_error: true, result: expired },
        ]);
        expect(callbacks.onCompletionEvent).toHaveBeenCalledOnce();
        expect(callbacks.onCompletionEvent).toHaveBeenCalledWith(expect.stringContaining('claude auth login'));
        expect(callbacks.onCompletionEvent).toHaveBeenCalledWith(expect.stringContaining('host'));
        expect(callbacks.onReady).toHaveBeenCalledWith('failed');
        expect(query).toHaveBeenCalledOnce();
    });

    it('recognizes the result-only SDK error surface', async () => {
        const callbacks = await runMessages([
            { type: 'result', subtype: 'error_during_execution', is_error: true, errors: [expired] },
        ]);
        expect(callbacks.onCompletionEvent).toHaveBeenCalledWith(expect.stringContaining('claude auth login'));
        expect(callbacks.onReady).toHaveBeenCalledWith('failed');
    });

    it('allows a later user retry in the same session without replaying the failed prompt', async () => {
        const received: unknown[] = [];
        vi.mocked(query).mockImplementation(({ prompt }) => ({
            async *[Symbol.asyncIterator]() {
                const input = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]();
                received.push((await input.next()).value);
                yield authAssistant;
                yield { type: 'result', subtype: 'success', is_error: true, result: expired };
                // Models the host login being fixed before the user sends a new prompt.
                received.push((await input.next()).value);
                yield { ...authAssistant, error: undefined, message: { role: 'assistant', content: [{ type: 'text', text: 'Recovered' }] } };
                yield { type: 'result', subtype: 'success', is_error: false, result: 'Recovered' };
                expect((await input.next()).done).toBe(true);
            },
        } as any));
        const onReady = vi.fn();
        const onCompletionEvent = vi.fn();
        const nextMessage = vi.fn()
            .mockResolvedValueOnce({ message: 'Original prompt', mode })
            .mockResolvedValueOnce({ message: 'User retry after login', mode })
            .mockResolvedValue(null);
        await claudeRemote({
            sessionId: 'fixture-session', path: '/fixture/project', allowedTools: [], hookSettingsPath: '/fixture/settings.json',
            nextMessage, onReady, onCompletionEvent,
            canCallTool: async () => ({ behavior: 'allow', updatedInput: {} }),
            isAborted: () => false, onSessionFound: vi.fn(), onMessage: vi.fn(),
        });
        expect(received).toEqual([
            expect.objectContaining({ message: { role: 'user', content: 'Original prompt' } }),
            expect.objectContaining({ message: { role: 'user', content: 'User retry after login' } }),
        ]);
        expect(onReady.mock.calls).toEqual([['failed'], []]);
        expect(onCompletionEvent).toHaveBeenCalledOnce();
        expect(query).toHaveBeenCalledOnce();
        expect(query).toHaveBeenCalledWith(expect.objectContaining({ options: expect.objectContaining({ resume: 'fixture-session' }) }));
    });

    it('does not interpret ordinary assistant text or a successful result as an auth failure', async () => {
        const callbacks = await runMessages([
            { ...authAssistant, error: undefined },
            { type: 'result', subtype: 'success', is_error: false, result: expired },
        ]);
        expect(callbacks.onCompletionEvent).not.toHaveBeenCalled();
        expect(callbacks.onReady).toHaveBeenCalledWith();
    });

    it.each(['/clear', 'Ordinary prompt'])('awaits the async ready callback for %s', async prompt => {
        vi.mocked(query).mockReturnValue({
            async *[Symbol.asyncIterator]() { yield { type: 'result', subtype: 'success', is_error: false, result: 'Done' }; },
        } as any);
        const failure = new Error('Fixture ready callback failed');
        const nextMessage = vi.fn().mockResolvedValueOnce({ message: prompt, mode }).mockResolvedValue(null);
        await expect(claudeRemote({
            sessionId: null, path: '/fixture/project', allowedTools: [], hookSettingsPath: '/fixture/settings.json',
            nextMessage,
            onReady: async () => { throw failure; },
            canCallTool: async () => ({ behavior: 'allow', updatedInput: {} }),
            isAborted: () => false, onSessionFound: vi.fn(), onMessage: vi.fn(),
        })).rejects.toBe(failure);
        expect(nextMessage).toHaveBeenCalledOnce();
    });

    it('does not report successful compaction after a provider auth failure', async () => {
        vi.mocked(query).mockReturnValue({
            async *[Symbol.asyncIterator]() {
                yield authAssistant;
                yield { type: 'result', subtype: 'success', is_error: true, result: expired };
            },
        } as any);
        const onCompletionEvent = vi.fn();
        await claudeRemote({
            sessionId: null, path: '/fixture/project', allowedTools: [], hookSettingsPath: '/fixture/settings.json',
            nextMessage: vi.fn().mockResolvedValueOnce({ message: '/compact', mode }).mockResolvedValue(null),
            onReady: vi.fn(), onCompletionEvent,
            canCallTool: async () => ({ behavior: 'allow', updatedInput: {} }),
            isAborted: () => false, onSessionFound: vi.fn(), onMessage: vi.fn(),
        });
        expect(onCompletionEvent).not.toHaveBeenCalledWith('Compaction completed');
        expect(onCompletionEvent).toHaveBeenCalledWith(expect.stringContaining('claude auth login'));
    });

    it('marks /clear as a completed reset turn', async () => {
        const callbackOrder: string[] = [];
        const onCompletionEvent = vi.fn((message: string) => {
            callbackOrder.push(`event:${message}`);
        });
        const onSessionReset = vi.fn(() => {
            callbackOrder.push('reset');
        });
        const onReady = vi.fn(() => {
            callbackOrder.push('ready');
        });

        await claudeRemote({
            sessionId: null,
            path: process.cwd(),
            allowedTools: [],
            hookSettingsPath: '/tmp/happy-test-settings.json',
            nextMessage: async () => ({
                message: '/clear',
                mode,
            }),
            onReady,
            canCallTool: async () => ({ behavior: 'allow' }) as any,
            isAborted: () => false,
            onSessionFound: vi.fn(),
            onThinkingChange: vi.fn(),
            onMessage: vi.fn(),
            onCompletionEvent,
            onSessionReset,
        });

        expect(onCompletionEvent).toHaveBeenCalledWith('Context was reset');
        expect(onSessionReset).toHaveBeenCalledOnce();
        expect(onReady).toHaveBeenCalledOnce();
        expect(callbackOrder).toEqual(['event:Context was reset', 'reset', 'ready']);
    });

    it('marks assistant messages from /compact as compact summaries', async () => {
        const setPermissionMode = vi.fn();
        vi.mocked(query).mockReturnValue({
            setPermissionMode,
            async *[Symbol.asyncIterator]() {
                yield {
                    type: 'assistant',
                    message: {
                        role: 'assistant',
                        content: [{ type: 'text', text: 'Long compaction summary' }],
                    },
                };
                yield {
                    type: 'result',
                    subtype: 'success',
                };
            },
        } as any);

        const onMessage = vi.fn();
        let messageCount = 0;

        await claudeRemote({
            sessionId: null,
            path: process.cwd(),
            allowedTools: [],
            hookSettingsPath: '/tmp/happy-test-settings.json',
            nextMessage: async () => {
                messageCount += 1;
                return messageCount === 1
                    ? {
                        message: '/compact',
                        mode,
                    }
                    : null;
            },
            onReady: vi.fn(),
            canCallTool: async () => ({ behavior: 'allow' }) as any,
            isAborted: () => false,
            onSessionFound: vi.fn(),
            onThinkingChange: vi.fn(),
            onMessage,
            onCompletionEvent: vi.fn(),
            onSessionReset: vi.fn(),
        });

        expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'assistant',
            isCompactSummary: true,
        }));
    });

    describe('messages sent mid-turn', () => {
        type Sent = { uuid: string; priority?: string; message: { content: unknown } };
        const life = (message: Sent, state: string) => ({ type: 'command_lifecycle', command_uuid: message.uuid, state });
        const result = { type: 'result', subtype: 'success', is_error: false, result: 'Done' };

        /** Runs `script` as Claude Code: it reads what Happy sends and yields what Claude reports. */
        async function run(script: (read: () => Promise<Sent>, steer: (text: string) => void) => AsyncGenerator<unknown>) {
            let steerFn: SteerClaude | null = null;
            const restored: string[] = [];
            vi.mocked(query).mockImplementation(({ prompt }) => {
                const input = (prompt as AsyncIterable<Sent>)[Symbol.asyncIterator]();
                return {
                    [Symbol.asyncIterator]: () => script(
                        async () => (await input.next()).value,
                        (text) => steerFn!(text, () => restored.push(text)),
                    ),
                } as any;
            });
            const onReady = vi.fn();
            const onMessage = vi.fn();
            const thinking: boolean[] = [];
            const nextMessage = vi.fn().mockResolvedValueOnce({ message: 'Go', mode }).mockResolvedValue(null);
            await claudeRemote({
                sessionId: null, path: '/fixture/project', allowedTools: [], hookSettingsPath: '/fixture/settings.json',
                nextMessage, onReady, onMessage,
                onSteerChange: (next) => { steerFn = next; },
                onThinkingChange: (value) => thinking.push(value),
                canCallTool: async () => ({ behavior: 'allow', updatedInput: {} }),
                isAborted: () => false, onSessionFound: vi.fn(),
            });
            return { onReady, onMessage, thinking, nextMessage, restored, steerable: () => steerFn !== null };
        }

        it('goes into the running turn, which stays one turn', async () => {
            const run1 = await run(async function* (read, steer) {
                const first = await read();
                yield life(first, 'queued');
                yield life(first, 'started');
                steer('Also this');
                const second = await read();
                expect(second).toMatchObject({ priority: 'next', message: { content: 'Also this' } });
                yield life(second, 'queued');
                yield life(second, 'started');
                yield life(second, 'completed');
                yield result;
                yield life(first, 'completed');
            });
            expect(run1.onReady.mock.calls).toEqual([[]]);
            expect(run1.thinking).toEqual([true, false]);
            expect(run1.nextMessage).toHaveBeenCalledTimes(2);
            expect(run1.onMessage.mock.calls.map(([m]) => m.type)).toEqual(['result']);
            expect(run1.restored).toEqual([]);
            expect(run1.steerable()).toBe(false);
        });

        it('stays busy when the turn ends first and Claude runs the message next', async () => {
            const run1 = await run(async function* (read, steer) {
                const first = await read();
                yield life(first, 'queued');
                yield life(first, 'started');
                steer('Too late');
                const second = await read();
                yield result;
                yield life(first, 'completed');
                yield life(second, 'started');
                yield result;
                yield life(second, 'completed');
            });
            expect(run1.onReady.mock.calls).toEqual([['continuing'], []]);
            expect(run1.thinking).toEqual([true, false]);
            expect(run1.nextMessage).toHaveBeenCalledTimes(2);
        });

        it('goes idle when Claude drops the message it was expected to run', async () => {
            const run1 = await run(async function* (read, steer) {
                const first = await read();
                yield life(first, 'started');
                steer('Dropped');
                const second = await read();
                yield result;
                yield life(second, 'cancelled');
            });
            expect(run1.onReady.mock.calls).toEqual([['continuing'], []]);
            expect(run1.thinking).toEqual([true, false]);
            expect(run1.nextMessage).toHaveBeenCalledTimes(2);
        });

        it('hands unread messages back when Claude stops', async () => {
            const run1 = await run(async function* (read, steer) {
                const first = await read();
                yield life(first, 'started');
                steer('One');
                steer('Two');
                yield life(await read(), 'queued');
            });
            // Last first, each to the head of the queue.
            expect(run1.restored).toEqual(['Two', 'One']);
        });

        it('offers no mid-turn sending with a Claude Code that does not report on messages', async () => {
            const onSteer = vi.fn();
            vi.mocked(query).mockReturnValue({ async *[Symbol.asyncIterator]() { yield authAssistant; yield result; } } as any);
            await claudeRemote({
                sessionId: null, path: '/fixture/project', allowedTools: [], hookSettingsPath: '/fixture/settings.json',
                nextMessage: vi.fn().mockResolvedValueOnce({ message: 'Go', mode }).mockResolvedValue(null),
                onReady: vi.fn(), onMessage: vi.fn(), onSteerChange: onSteer,
                canCallTool: async () => ({ behavior: 'allow', updatedInput: {} }),
                isAborted: () => false, onSessionFound: vi.fn(),
            });
            expect(onSteer).not.toHaveBeenCalled();
        });
    });
});
