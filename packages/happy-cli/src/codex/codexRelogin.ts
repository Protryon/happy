/**
 * Signing Codex in again from the app.
 *
 * The session's own app server does the sign-in (`account/login/start`, device
 * code): it gives a link and a short code to type on that page, then says when
 * it is done. So the login lands where this session reads it from, whichever
 * `happy account` it runs under, and Codex uses it without a restart.
 *
 * Unlike Claude's (`claudeRelogin.ts`), nothing is sent back through the chat.
 */

import { logger } from '@/ui/logger';
import type { AccountLoginCompleted, CodexAccountStatus, CodexDeviceLogin } from './codexAppServerTypes';

/** Codex gives its codes 15 minutes; one older than this is not worth repeating. */
const CODE_REUSE_MS = 10 * 60_000;

/** Whether a failed turn's `error` says the login was refused. */
export function isCodexAuthError(error: unknown): boolean {
    const info = (error as { codexErrorInfo?: unknown } | null | undefined)?.codexErrorInfo;
    if (info === 'unauthorized') return true;
    // `{ httpConnectionFailed: { httpStatusCode: 401 } }` and its siblings.
    return typeof info === 'object' && info !== null && Object.values(info).some(
        (detail: { httpStatusCode?: unknown } | null) => detail?.httpStatusCode === 401,
    );
}

export interface CodexRelogin {
    /**
     * Posts a link and code. `fallback` is said instead when signing in would
     * not help. `fresh` asks for a new code even if one is still open.
     */
    start: (fallback: string, opts?: { fresh?: boolean }) => Promise<void>;
    /** Takes Codex's `account/login/completed`. */
    completed: (result: AccountLoginCompleted) => void;
}

export function createCodexRelogin(opts: {
    client: {
        readAccount: () => Promise<CodexAccountStatus>;
        startDeviceLogin: () => Promise<CodexDeviceLogin>;
    };
    /** The `happy account` this session runs under, when not the machine's own. */
    accountLabel: string | undefined;
    /** A markdown reply in the chat. */
    reply: (markdown: string) => void;
    /** A plain notice, for when no link can be offered. */
    notice: (message: string) => void;
    /** A link has just been posted. */
    onLink?: () => void;
}): CodexRelogin {
    const name = opts.accountLabel ? `Codex (${opts.accountLabel})` : 'Codex';
    let current: { login: CodexDeviceLogin; startedAt: number } | null = null;
    let starting = false;

    const postLink = (login: CodexDeviceLogin): void => opts.reply([
        `**[Sign in to ${name}](${login.verificationUrl})**`,
        `Open the link, sign in, and enter this code there (it lasts 15 minutes):`,
        `\`\`\`\n${login.userCode}\n\`\`\``,
    ].join('\n\n'));

    return {
        start: async (fallback, { fresh = false } = {}) => {
            if (starting) return;
            if (current && !fresh && Date.now() - current.startedAt < CODE_REUSE_MS) {
                postLink(current.login);
                return;
            }
            starting = true;
            try {
                const { account, requiresOpenaiAuth } = await opts.client.readAccount();
                // An API key or another provider: a ChatGPT sign-in would
                // replace the user's setup, or change nothing.
                if (!requiresOpenaiAuth || (account && account.type !== 'chatgpt')) {
                    opts.notice(fallback);
                    return;
                }
                // Codex drops the sign-in before this one, if any.
                const login = await opts.client.startDeviceLogin();
                current = { login, startedAt: Date.now() };
                postLink(login);
                opts.onLink?.();
            } catch (error) {
                logger.debug('[Codex] Could not start a sign-in:', error);
                opts.notice(fallback);
            } finally {
                starting = false;
            }
        },
        completed: ({ loginId, success, error }) => {
            if (!current || loginId !== current.login.loginId) return;
            current = null;
            logger.debug(`[Codex] Sign-in ended: success=${success}`);
            opts.reply(success
                ? `${name} is signed in again. If your last message went unanswered, send it again.`
                : `The ${name} sign-in was not completed${error ? ` (${error})` : ''}. Send \`/login\` for a new code.`);
        },
    };
}
