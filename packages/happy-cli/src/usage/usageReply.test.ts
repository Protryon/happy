import { isCuid } from '@paralleldrive/cuid2';
import { describe, expect, it } from 'vitest';

import { epochMs, formatResetIn, formatUsageReply, isUsageCommand, usageReplyEnvelope, usageWindowLabel, withUsageCommand } from './usageReply';

const NOW = Date.parse('2026-12-12T12:00:00Z');
const MINUTE = 60_000;

describe('isUsageCommand', () => {
    it('matches /usage alone, any case', () => {
        expect(isUsageCommand('/usage')).toBe(true);
        expect(isUsageCommand('  /USAGE \n')).toBe(true);
        expect(isUsageCommand('/usage please')).toBe(false);
        expect(isUsageCommand('what is my /usage')).toBe(false);
    });
});

describe('formatResetIn', () => {
    it('reads as a relative time', () => {
        expect(formatResetIn(NOW + 45 * MINUTE, NOW)).toBe('in 45m');
        expect(formatResetIn(NOW + 134 * MINUTE, NOW)).toBe('in 2h 14m');
        expect(formatResetIn(NOW + 120 * MINUTE, NOW)).toBe('in 2h');
        expect(formatResetIn(NOW + (3 * 1440 + 4 * 60) * MINUTE, NOW)).toBe('in 3d 4h');
        expect(formatResetIn(NOW - MINUTE, NOW)).toBe('now');
    });
});

describe('usageWindowLabel', () => {
    it('prefers the window label, then known ids, then the id', () => {
        expect(usageWindowLabel({ id: 'five_hour', label: 'Gemini · 5-hour' })).toBe('Gemini · 5-hour');
        expect(usageWindowLabel({ id: 'seven_day_opus' })).toBe('Weekly (Opus)');
        expect(usageWindowLabel({ id: 'monthly_cap' })).toBe('Monthly cap');
    });
});

describe('formatUsageReply', () => {
    it('lists each window with use and reset', () => {
        expect(formatUsageReply({
            agent: 'Codex',
            plan: 'Plus',
            now: NOW,
            windows: [
                { id: 'five_hour', utilization: 40.4, resetsAt: NOW + 134 * MINUTE },
                { id: 'seven_day', utilization: null, status: 'rejected' },
                { id: 'seven_day_opus' },
            ],
        })).toBe([
            '**Codex usage** (Plus)',
            '',
            '- **5-hour:** 40% used · resets in 2h 14m',
            '- **Weekly:** limit reached',
            '- **Weekly (Opus):** no data yet',
        ].join('\n'));
    });

    it('adds agent details as their own block', () => {
        expect(formatUsageReply({
            agent: 'Codex',
            now: NOW,
            windows: [{ id: 'five_hour', utilization: 10 }],
            details: ['**Reset credits:** 1 available'],
        })).toBe('**Codex usage**\n\n- **5-hour:** 10% used\n\n**Reset credits:** 1 available');
    });

    it('explains an empty report', () => {
        expect(formatUsageReply({ agent: 'Claude', windows: [], note: 'Send a message first.' }))
            .toBe('**Claude usage**\n\nSend a message first.');
    });
});

describe('usageReplyEnvelope', () => {
    it('is agent text in a turn of its own', () => {
        const first = usageReplyEnvelope('hi');
        expect(first).toMatchObject({ role: 'agent', ev: { t: 'text', text: 'hi' } });
        expect(isCuid(first.turn ?? '')).toBe(true);
        expect(usageReplyEnvelope('hi').turn).not.toBe(first.turn);
    });
});

describe('withUsageCommand', () => {
    it('adds usage once', () => {
        expect(withUsageCommand(['clear'])).toEqual(['clear', 'usage']);
        expect(withUsageCommand(['usage'])).toEqual(['usage']);
        expect(withUsageCommand(['/usage'])).toEqual(['/usage']);
        expect(withUsageCommand(undefined)).toEqual(['usage']);
    });
});

describe('epochMs', () => {
    it('takes seconds or milliseconds', () => {
        expect(epochMs(1_765_540_000)).toBe(1_765_540_000_000);
        expect(epochMs(1_765_540_000_000)).toBe(1_765_540_000_000);
        expect(epochMs(null)).toBeNull();
        expect(epochMs(0)).toBeNull();
    });
});
