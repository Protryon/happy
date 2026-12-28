import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCodexRelogin, isCodexAuthError } from './codexRelogin';
import type { CodexAccountStatus } from './codexAppServerTypes';

describe('isCodexAuthError', () => {
    it('takes the errors Codex ends a signed-out turn with', () => {
        expect(isCodexAuthError({ message: 'x', codexErrorInfo: 'unauthorized' })).toBe(true);
        expect(isCodexAuthError({ message: 'x', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } })).toBe(true);
    });

    it.each([
        null, undefined, 'unexpected status 401 Unauthorized',
        { message: '401', codexErrorInfo: null },
        { message: 'x', codexErrorInfo: 'usageLimitExceeded' },
        { message: 'x', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 500 } } },
        { message: 'x', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: null } } },
        { message: 'x', codexErrorInfo: { activeTurnNotSteerable: { turnKind: 'review' } } },
    ])('leaves other errors alone %#', (error) => {
        expect(isCodexAuthError(error)).toBe(false);
    });
});

describe('createCodexRelogin', () => {
    const replies: string[] = [];
    const notices: string[] = [];
    const onLink = vi.fn();
    let account: CodexAccountStatus;
    let logins: number;
    const relogin = (accountLabel?: string) => createCodexRelogin({
        client: {
            readAccount: async () => account,
            startDeviceLogin: async () => {
                logins += 1;
                return { loginId: `login-${logins}`, verificationUrl: 'https://auth.openai.com/codex/device', userCode: `CODE-${logins}` };
            },
        },
        accountLabel,
        reply: (text) => replies.push(text),
        notice: (text) => notices.push(text),
        onLink,
    });

    beforeEach(() => {
        replies.length = 0;
        notices.length = 0;
        onLink.mockClear();
        logins = 0;
        account = { account: { type: 'chatgpt' }, requiresOpenaiAuth: true };
    });

    it('posts the link and code for the session\'s account and says when it is done', async () => {
        const login = relogin('Work');
        await login.start('fallback');
        expect(replies[0]).toContain('[Sign in to Codex (Work)](https://auth.openai.com/codex/device)');
        expect(replies[0]).toContain('CODE-1');
        expect(onLink).toHaveBeenCalledTimes(1);

        // Another failed turn repeats the code instead of cancelling it.
        await login.start('fallback');
        expect(replies[1]).toBe(replies[0]);
        expect(logins).toBe(1);

        login.completed({ loginId: 'login-1', success: true, error: null });
        expect(replies[2]).toContain('Codex (Work) is signed in again');
        expect(notices).toEqual([]);
    });

    it('gives a new code on request and ignores the end of the one it replaced', async () => {
        const login = relogin();
        await login.start('fallback');
        await login.start('fallback', { fresh: true });
        expect(replies[1]).toContain('CODE-2');
        login.completed({ loginId: 'login-1', success: false, error: 'Login was not completed' });
        expect(replies).toHaveLength(2);
        login.completed({ loginId: 'login-2', success: false, error: 'expired' });
        expect(replies[2]).toContain('/login');
    });

    it.each([
        { account: { type: 'apiKey' }, requiresOpenaiAuth: true },
        { account: null, requiresOpenaiAuth: false },
    ])('never replaces an API key or another provider %#', async (status) => {
        account = status;
        await relogin().start('Codex error: 401');
        expect(notices).toEqual(['Codex error: 401']);
        expect(logins).toBe(0);
    });
});
