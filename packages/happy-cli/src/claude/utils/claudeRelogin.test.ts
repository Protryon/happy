import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClaudeRelogin, isLoginCommand, isSignInCode } from './claudeRelogin';

const GOOD = `${'a'.repeat(30)}#${'b'.repeat(30)}`;
const BAD = `${'x'.repeat(30)}#${'y'.repeat(30)}`;

describe('sign-in messages', () => {
    it('takes only a message that is nothing but a code', () => {
        expect(isSignInCode(` ${GOOD}\n`)).toBe(true);
        expect(isSignInCode(`my code is ${GOOD}`)).toBe(false);
        expect(isSignInCode('fix issue#12')).toBe(false);
        expect(isSignInCode('https://example.com/a-long-enough-path-here#and-a-long-enough-anchor')).toBe(false);
    });

    it('knows /login', () => {
        expect(isLoginCommand(' /login ')).toBe(true);
        expect(isLoginCommand('/login please')).toBe(false);
    });
});

// A stand-in for `claude auth login` with its real prompts and exit codes.
describe('createClaudeRelogin', () => {
    let dir: string;
    let executable: string;
    const replies: string[] = [];
    const notices: string[] = [];
    const onLink = vi.fn();
    const relogin = (env: NodeJS.ProcessEnv = {}, command = executable) => createClaudeRelogin({
        executable: command,
        env: { PATH: process.env.PATH, RUNS: join(dir, 'runs'), ...env },
        reply: (text) => replies.push(text),
        notice: (text) => notices.push(text),
        onLink,
    });
    const runs = () => readFileSync(join(dir, 'runs'), 'utf8').trim().split('\n');

    beforeEach(() => {
        replies.length = 0;
        notices.length = 0;
        onLink.mockClear();
        dir = mkdtempSync(join(tmpdir(), 'claude-relogin-'));
        executable = join(dir, 'claude.cjs');
        writeFileSync(executable, `
            const fs = require('fs');
            fs.appendFileSync(process.env.RUNS, process.argv.slice(2).join(' ') + ' BROWSER=' + process.env.BROWSER + '\\n');
            const run = fs.readFileSync(process.env.RUNS, 'utf8').trim().split('\\n').length;
            process.stdout.write("Opening browser to sign in…\\nIf the browser didn't open, visit:\\nhttps://claude.ai/oauth/auth");
            setTimeout(() => process.stdout.write('orize?run-' + run + '\\nPaste code here if prompted > '), 50);
            process.stdin.once('data', (d) => process.exit(d.toString() === '${GOOD}\\n' ? 0 : 1));
        `);
        chmodSync(executable, 0o755);
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it('posts the whole link, takes the code and says it worked', async () => {
        const login = relogin();
        login.start('fallback');
        await vi.waitFor(() => expect(replies).toHaveLength(1), 5000);
        expect(replies[0]).toContain('(https://claude.ai/oauth/authorize?run-1)');
        expect(onLink).toHaveBeenCalledTimes(1);
        expect(runs()).toEqual(['auth login --claudeai BROWSER=true']);

        // A second failure while it waits repeats the link, and starts nothing.
        login.start('fallback');
        expect(replies[1]).toBe(replies[0]);
        expect(runs()).toHaveLength(1);

        login.submit(GOOD);
        await vi.waitFor(() => expect(replies).toHaveLength(3), 5000);
        expect(replies[2]).toContain('signed in again');
        expect(notices).toEqual([]);
    });

    it('names the account the session runs under', async () => {
        const login = createClaudeRelogin({
            executable,
            env: { PATH: process.env.PATH, RUNS: join(dir, 'runs') },
            accountLabel: 'Work',
            reply: (text) => replies.push(text),
            notice: (text) => notices.push(text),
        });
        login.start('fallback');
        await vi.waitFor(() => expect(replies[0]).toContain('[Sign in to Claude (Work)]'), 5000);
        login.submit(GOOD);
        await vi.waitFor(() => expect(replies[1]).toContain('Claude (Work) is signed in again'), 5000);
    });

    it('gives a new link when the code is refused', async () => {
        const login = relogin();
        login.start('fallback');
        await vi.waitFor(() => expect(replies).toHaveLength(1), 5000);
        login.submit(BAD);
        await vi.waitFor(() => expect(replies).toHaveLength(3), 5000);
        expect(replies[1]).toContain('did not accept');
        expect(replies[2]).toContain('?run-2)');
        login.submit(GOOD);
        await vi.waitFor(() => expect(replies.at(-1)).toContain('signed in again'), 5000);
    });

    it('offers no link where signing in would not help or cannot run', async () => {
        relogin({ ANTHROPIC_API_KEY: 'key' }).start('check the key');
        expect(notices).toEqual(['check the key']);
        relogin({}, join(dir, 'missing')).start('run it on the host');
        await vi.waitFor(() => expect(notices).toEqual(['check the key', 'run it on the host']), 5000);
        expect(replies).toEqual([]);
    });

    it('answers a code no sign-in is waiting for', () => {
        relogin().submit(GOOD);
        expect(replies[0]).toContain('/login');
    });
});
