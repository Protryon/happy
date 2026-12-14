import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getProjectPath } from '@/claude/utils/path';
import { TranscriptMoveError, agentConversationId, agyDataDir, copyTranscriptBetweenLogins, findCodexRollouts } from './moveTranscript';

describe('copyTranscriptBetweenLogins', () => {
    let root: string;
    const directory = '/work/app';
    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'happy-move-'));
    });
    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    const write = (path: string, text: string) => {
        mkdirSync(join(path, '..'), { recursive: true });
        writeFileSync(path, text);
    };

    it('copies a Claude conversation and its sidecar into the other config dir', async () => {
        const from = { CLAUDE_CONFIG_DIR: join(root, 'personal') };
        const to = { CLAUDE_CONFIG_DIR: join(root, 'work') };
        const id = '0b7f1d8e-1111-4222-8333-444455556666';
        write(join(getProjectPath(directory, from), `${id}.jsonl`), '{"line":1}\n');
        write(join(getProjectPath(directory, from), id, 'subagents', 'a.jsonl'), 'sub');

        await copyTranscriptBetweenLogins('claude', { directory, claudeSessionId: id }, from, to);

        expect(readFileSync(join(getProjectPath(directory, to), `${id}.jsonl`), 'utf8')).toBe('{"line":1}\n');
        expect(readFileSync(join(getProjectPath(directory, to), id, 'subagents', 'a.jsonl'), 'utf8')).toBe('sub');
    });

    it('overwrites an older copy when switching back', async () => {
        const from = { CLAUDE_CONFIG_DIR: join(root, 'personal') };
        const to = { CLAUDE_CONFIG_DIR: join(root, 'work') };
        const id = '0b7f1d8e-1111-4222-8333-444455556666';
        write(join(getProjectPath(directory, from), `${id}.jsonl`), 'newer');
        write(join(getProjectPath(directory, to), `${id}.jsonl`), 'older');

        await copyTranscriptBetweenLogins('claude', { directory, claudeSessionId: id }, from, to);

        expect(readFileSync(join(getProjectPath(directory, to), `${id}.jsonl`), 'utf8')).toBe('newer');
    });

    it('refuses when the Claude conversation is missing or not started', async () => {
        const from = { CLAUDE_CONFIG_DIR: join(root, 'personal') };
        const to = { CLAUDE_CONFIG_DIR: join(root, 'work') };
        await expect(copyTranscriptBetweenLogins('claude', { directory, claudeSessionId: 'abc' }, from, to)).rejects.toBeInstanceOf(TranscriptMoveError);
        await expect(copyTranscriptBetweenLogins('claude', { directory }, from, to)).rejects.toThrow(/send it a message first/);
    });

    it('copies every Codex rollout piece of the thread, keeping its path and name', async () => {
        const from = { CODEX_HOME: join(root, 'codex-a') };
        const to = { CODEX_HOME: join(root, 'codex-b') };
        const thread = '019a0000-aaaa-7bbb-8ccc-dddddddddddd';
        const own = join('sessions', '2026', '12', '01', `rollout-2026-12-01T10-00-00-${thread}.jsonl`);
        const reverted = join('sessions', '2026', '12', '02', `rollout-2026-12-02T09-00-00-${thread}_r2.jsonl`);
        const other = join('sessions', '2026', '12', '01', 'rollout-2026-12-01T10-00-00-019a0000-ffff-7bbb-8ccc-dddddddddddd.jsonl');
        write(join(from.CODEX_HOME, own), 'own');
        write(join(from.CODEX_HOME, reverted), 'reverted');
        write(join(from.CODEX_HOME, other), 'other');

        expect((await findCodexRollouts(from.CODEX_HOME, thread)).length).toBe(2);
        await copyTranscriptBetweenLogins('codex', { directory, codexThreadId: thread }, from, to);

        expect(readFileSync(join(to.CODEX_HOME, own), 'utf8')).toBe('own');
        expect(readFileSync(join(to.CODEX_HOME, reverted), 'utf8')).toBe('reverted');
        expect(existsSync(join(to.CODEX_HOME, other))).toBe(false);
    });

    it('refuses a Codex thread that is not under the current login', async () => {
        await expect(copyTranscriptBetweenLogins('codex', { directory, codexThreadId: 'nope' }, { CODEX_HOME: join(root, 'a') }, { CODEX_HOME: join(root, 'b') }))
            .rejects.toThrow(/not found under the current login/);
    });

    it('copies an agy conversation database, its brain and annotations to the other HOME', async () => {
        const from = { HOME: join(root, 'home-a') };
        const to = { HOME: join(root, 'home-b') };
        const id = 'c0ffee00-1234';
        const src = agyDataDir(from);
        write(join(src, 'conversations', `${id}.db`), 'db');
        write(join(src, 'conversations', `${id}.db-wal`), 'wal');
        write(join(src, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'), 'log');
        write(join(src, 'annotations', `${id}.pbtxt`), 'note');
        write(join(src, 'conversations', 'someone-else.db'), 'x');

        await copyTranscriptBetweenLogins('agy', { directory, acpSessionId: id }, from, to);

        const dst = agyDataDir(to);
        expect(readFileSync(join(dst, 'conversations', `${id}.db`), 'utf8')).toBe('db');
        expect(readFileSync(join(dst, 'conversations', `${id}.db-wal`), 'utf8')).toBe('wal');
        expect(readFileSync(join(dst, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'), 'utf8')).toBe('log');
        expect(readFileSync(join(dst, 'annotations', `${id}.pbtxt`), 'utf8')).toBe('note');
        expect(existsSync(join(dst, 'conversations', 'someone-else.db'))).toBe(false);
    });

    it('copies nothing for an agy id it has no conversation for', async () => {
        const from = { HOME: join(root, 'home-a') };
        const to = { HOME: join(root, 'home-b') };
        write(join(agyDataDir(from), 'brain', 'ghost', 'x'), 'x');
        await expect(copyTranscriptBetweenLogins('agy', { directory, acpSessionId: 'ghost' }, from, to)).rejects.toThrow(/not found/);
        expect(existsSync(agyDataDir(to))).toBe(false);
        await expect(copyTranscriptBetweenLogins('agy', { directory, acpSessionId: '../etc' }, from, to)).rejects.toBeInstanceOf(TranscriptMoveError);
    });
});

describe('agentConversationId', () => {
    it("reads the harness's own conversation id, undefined before anything was sent", () => {
        expect(agentConversationId({ claudeSessionId: 'c1' })).toBe('c1');
        expect(agentConversationId({ flavor: 'claude' })).toBeUndefined();
        expect(agentConversationId({ flavor: 'codex', codexThreadId: 't1', claudeSessionId: 'c1' })).toBe('t1');
        expect(agentConversationId({ flavor: 'agy', acpSessionId: 'a1' })).toBe('a1');
    });
});
