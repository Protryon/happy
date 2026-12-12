import { describe, expect, it } from 'vitest';

import { codexPlanLabel, codexUsageWindows, mergeUsageWindows } from './codexUsage';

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
        expect(codexPlanLabel(null)).toBeNull();
    });
});
