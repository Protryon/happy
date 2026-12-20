import { describe, expect, it } from 'vitest';
import { messageWindow } from './messageWindow';
import type { ApiMessage } from './apiTypes';

describe('backward history budgets', () => {
    const oneMiB = 'a'.repeat(1398100);
    const rows = Array.from({ length: 8 }, (_, i) => ({ seq: 8 - i, content: { c: oneMiB, t: 'encrypted' } } as ApiMessage));
    it('opens with four MiB and pages by two without skipping a sequence', () => {
        const first = messageWindow(rows, true);
        const older = messageWindow(rows.filter(row => row.seq < first.at(-1)!.seq), false);
        expect(first.map(m => m.seq)).toEqual([8, 7, 6, 5]);
        expect(older.map(m => m.seq)).toEqual([4, 3]);
    });
    it('can advance past a single oversized message', () => {
        expect(messageWindow([{ ...rows[0], content: { t: 'encrypted', c: oneMiB.repeat(5) } }, ...rows], true)).toHaveLength(1);
    });
});
