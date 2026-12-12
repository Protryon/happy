import { describe, expect, it } from 'vitest';

import { codexPlanLabel, codexResetCreditLines, codexUsageWindows, mergeUsageWindows } from './codexUsage';

describe('codexUsageWindows', () => {
    it('maps the 5-hour and weekly windows onto the ids the apps read', () => {
        expect(codexUsageWindows({
            limitId: 'codex',
            limitName: null,
            planType: 'plus',
            primary: { usedPercent: 42.5, windowDurationMins: 300, resetsAt: 1_765_540_000 },
            secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: null },
        })).toEqual([
            { id: 'five_hour', utilization: 42.5, resetsAt: 1_765_540_000_000, status: 'allowed' },
            { id: 'seven_day', utilization: 100, resetsAt: null, status: 'rejected' },
        ]);
    });

    it('labels other lengths and skips missing windows', () => {
        expect(codexUsageWindows({
            limitId: null,
            limitName: null,
            planType: null,
            primary: { usedPercent: 5, windowDurationMins: 1440, resetsAt: null },
            secondary: null,
        })).toEqual([{ id: '1440m', label: '1-day', utilization: 5, resetsAt: null, status: 'allowed' }]);
        expect(codexUsageWindows({
            limitId: null,
            limitName: null,
            planType: null,
            primary: { usedPercent: 95, windowDurationMins: null, resetsAt: null },
            secondary: null,
        })[0]).toMatchObject({ id: 'primary', label: 'Short-term', status: 'allowed_warning' });
    });
});

describe('mergeUsageWindows', () => {
    it('keeps windows an update leaves out', () => {
        const merged = mergeUsageWindows(
            [{ id: 'five_hour', utilization: 10 }, { id: 'seven_day', utilization: 20 }],
            [{ id: 'five_hour', utilization: 30 }],
        );
        expect(merged).toEqual([{ id: 'five_hour', utilization: 30 }, { id: 'seven_day', utilization: 20 }]);
    });
});

describe('codexPlanLabel', () => {
    it('capitalizes the plan', () => {
        expect(codexPlanLabel('pro')).toBe('Pro');
        expect(codexPlanLabel('prolite')).toBe('Pro Lite');
        expect(codexPlanLabel('ultra')).toBe('Ultra');
        expect(codexPlanLabel(null)).toBeNull();
    });
});

describe('codexResetCreditLines', () => {
    const now = Date.parse('2026-12-12T12:00:00Z');
    const credit = {
        id: 'c1',
        resetType: 'codexRateLimits',
        status: 'available' as const,
        grantedAt: now / 1000 - 86_400,
        expiresAt: now / 1000 + 5 * 86_400,
        title: 'Holiday reset',
        description: null,
    };

    it('counts available credits and lists each with its expiry', () => {
        expect(codexResetCreditLines({
            availableCount: 2,
            credits: [credit, { ...credit, id: 'c2', title: null, expiresAt: null }, { ...credit, id: 'c3', status: 'redeemed' }],
        }, now)).toEqual([
            '**Reset credits:** 2 available (a credit resets your Codex limits when you use it)',
            '- Holiday reset · expires in 5d',
            '- Reset credit · no expiry',
        ]);
    });

    it('says when there are none, and nothing when Codex did not say', () => {
        expect(codexResetCreditLines({ availableCount: 0, credits: [] }, now)).toEqual(['**Reset credits:** none available']);
        expect(codexResetCreditLines(null, now)).toEqual([]);
    });
});
