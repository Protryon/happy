import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockConfiguration = vi.hoisted(() => ({ happyHomeDir: '' }));
vi.mock('@/configuration', () => ({ configuration: mockConfiguration }));
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn() } }));

import { safeFileName, saveFileAttachments, sessionAttachmentsDir } from './fileAttachments';

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const file = (name: string, body: string) => ({ name, mimeType: 'application/octet-stream', data: new TextEncoder().encode(body) });

describe('saveFileAttachments', () => {
    let home: string;
    beforeEach(() => {
        home = mkdtempSync(join(tmpdir(), 'happy-files-'));
        mockConfiguration.happyHomeDir = home;
    });
    afterEach(() => { rmSync(home, { recursive: true, force: true }); });

    it('saves files, names them in the text, and leaves pictures in the prompt', async () => {
        const image = { name: 'a.png', mimeType: 'image/png', data: png };
        const result = await saveFileAttachments('look', [image, file('report.pdf', 'one'), file('report.pdf', 'two')], 's1');
        const dir = sessionAttachmentsDir('s1');
        expect(result.images).toEqual([image]);
        expect(result.failed).toEqual([]);
        expect(result.text).toBe(
            `look\n\n[Attached file, saved on this computer: ${join(dir, 'report.pdf')} (3 bytes)]\n`
            + `[Attached file, saved on this computer: ${join(dir, 'report-2.pdf')} (3 bytes)]`,
        );
        expect(readFileSync(join(dir, 'report.pdf'), 'utf8')).toBe('one');
        expect(readFileSync(join(dir, 'report-2.pdf'), 'utf8')).toBe('two');
        expect(statSync(join(dir, 'report.pdf')).mode & 0o777).toBe(0o600);
    });

    it('makes a message of a file sent alone, and changes nothing without files', async () => {
        expect((await saveFileAttachments('', [file('a.txt', 'x')], 's1')).text).toMatch(/^\[Attached file/);
        expect(await saveFileAttachments('hi', [], 's1')).toEqual({ text: 'hi', images: [], failed: [] });
    });

    it('reports a file it cannot save', async () => {
        // A file where the directory would go.
        writeFileSync(join(home, 'attachments'), '');
        expect(await saveFileAttachments('hi', [file('a.txt', 'x')], 's1')).toEqual({ text: 'hi', images: [], failed: ['a.txt'] });
    });
});

describe('safeFileName', () => {
    it.each([
        ['../../.ssh/authorized_keys', 'authorized_keys'],
        ['C:\\Users\\x\\notes.txt', 'notes.txt'],
        ['.bashrc', 'bashrc'],
        ['a\nb]ignore.txt', 'ab]ignore.txt'],
        ['..', 'attachment'],
        ['', 'attachment'],
        ['отчёт 1.pdf', 'отчёт 1.pdf'],
    ])('%j → %j', (name, safe) => expect(safeFileName(name)).toBe(safe));

    it('keeps the extension of a long name', () => {
        const name = safeFileName(`${'я'.repeat(300)}.pdf`);
        expect(name.endsWith('.pdf')).toBe(true);
        expect(Buffer.byteLength(name)).toBeLessThanOrEqual(120);
    });
});
