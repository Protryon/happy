/**
 * Signing Claude Code in again from the app.
 *
 * `claude auth login` needs no terminal: it prints a link, then reads the code
 * the sign-in page shows from its input. When a session's Claude login fails
 * (or the user sends `/login`), this runs it on the host, posts the link in the
 * chat and feeds it the code the user sends back. The login is written by
 * Claude Code itself, to the same place this session reads it from.
 *
 * Neither the code nor the command's output is ever logged.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { logger } from '@/ui/logger';

/** With any of these set, Claude does not use the login `claude auth login` writes. */
const OTHER_CREDENTIALS = [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
] as const;

const LINK_TIMEOUT_MS = 30_000;
/** Long enough to be answered the next morning. */
const SIGN_IN_TIMEOUT_MS = 12 * 60 * 60_000;

/** What the sign-in page gives to copy: `<code>#<state>`, and nothing else in the message. */
const SIGN_IN_CODE = /^[\w-]{20,}#[\w-]{20,}$/;

export function isLoginCommand(text: string): boolean {
    return text.trim().toLowerCase() === '/login';
}

export function isSignInCode(text: string): boolean {
    return SIGN_IN_CODE.test(text.trim());
}

interface SignIn {
    child: ChildProcess;
    link: string | null;
    submitted: boolean;
}

export interface ClaudeRelogin {
    /** Posts a sign-in link. `fallback` is said instead when there can be none. */
    start: (fallback: string) => void;
    /** Hands a pasted code to the sign-in that is waiting for one. */
    submit: (code: string) => void;
}

export function createClaudeRelogin(opts: {
    /** The Claude Code executable; `claude` from PATH when unknown. */
    executable: string | undefined;
    env: NodeJS.ProcessEnv;
    /** The `happy account` this session runs under, when not the machine's own. */
    accountLabel?: string;
    /** A markdown reply in the chat. */
    reply: (markdown: string) => void;
    /** A plain notice, for when no link can be offered. */
    notice: (message: string) => void;
    /** A link has just been posted. */
    onLink?: () => void;
}): ClaudeRelogin {
    const name = opts.accountLabel ? `Claude (${opts.accountLabel})` : 'Claude';
    let current: SignIn | null = null;

    const postLink = (link: string): void => opts.reply([
        `**[Sign in to ${name}](${link})**`,
        'Open the link, sign in, then copy the code it shows and send it here as a message.',
    ].join('\n\n'));

    const start = (fallback: string): void => {
        if (current) {
            // The same sign-in is still open, so its link is still good.
            if (current.link && !current.submitted) postLink(current.link);
            return;
        }
        if (OTHER_CREDENTIALS.some((name) => opts.env[name])) {
            opts.notice(fallback);
            return;
        }

        const command = opts.executable ?? 'claude';
        const args = ['auth', 'login', '--claudeai'];
        const isScript = /\.[cm]?js$/.test(command);
        // BROWSER: the user is on their phone, so open nothing on the host.
        const child = spawn(isScript ? process.execPath : command, isScript ? [command, ...args] : args, {
            env: { ...opts.env, BROWSER: 'true' },
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        });
        const login: SignIn = { child, link: null, submitted: false };
        current = login;
        logger.debug('[relogin] Started claude auth login');

        const kill = (): void => { child.kill(); };
        const linkTimer = setTimeout(kill, LINK_TIMEOUT_MS);
        const signInTimer = setTimeout(kill, SIGN_IN_TIMEOUT_MS);
        signInTimer.unref();
        process.once('exit', kill);

        let output = '';
        const read = (chunk: string): void => {
            if (login.link) return;
            output += chunk;
            // Up to the whitespace after it, so half a link is never posted.
            const link = output.match(/https:\/\/[^\s]+(?=\s)/)?.[0];
            if (!link) return;
            login.link = link;
            clearTimeout(linkTimer);
            postLink(link);
            opts.onLink?.();
        };
        child.stdout.setEncoding('utf8').on('data', read);
        child.stderr.setEncoding('utf8').on('data', read);
        // It may exit before reading the code; `close` reports that.
        child.stdin.on('error', () => { });

        let ended = false;
        const end = (status: number | null): void => {
            if (ended) return;
            ended = true;
            clearTimeout(linkTimer);
            clearTimeout(signInTimer);
            process.off('exit', kill);
            current = null;
            logger.debug(`[relogin] claude auth login ended with ${status}`);
            if (status === 0) {
                opts.reply(`${name} is signed in again. If your last message went unanswered, send it again.`);
            } else if (login.submitted) {
                opts.reply('Claude did not accept that code. Here is a new link, since each one works only once.');
                start(fallback);
            } else if (!login.link) {
                opts.notice(fallback);
            }
        };
        child.on('error', (error) => {
            logger.debug('[relogin] Could not run claude auth login', error);
            end(null);
        });
        child.on('close', end);
    };

    return {
        start,
        submit: (code) => {
            if (current?.submitted) return;
            if (!current?.link) {
                opts.reply('That sign-in code is not for a sign-in this session has open. Send `/login` for a new link.');
                return;
            }
            current.submitted = true;
            current.child.stdin?.write(`${code.trim()}\n`);
        },
    };
}
