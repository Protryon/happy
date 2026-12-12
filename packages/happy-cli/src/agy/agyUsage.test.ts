import { describe, expect, it } from 'vitest';

import { agyUsageWindows } from './agyUsage';

// Trimmed from real `agy usage --json` output.
const OUTPUT = JSON.stringify({
    status: 'SUCCESS',
    command: {
        name: 'usage',
        data: {
            groups: [
                {
                    name: 'Gemini Models',
                    buckets: [
                        { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.004584875889122486, reset_time: '2026-12-12T23:51:32Z' },
                        { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '2026-12-12T12:06:00Z' },
                    ],
                },
                {
                    name: 'Claude and GPT models',
                    buckets: [
                        { id: 'other-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1, reset_time: '' },
                        { id: 'other-monthly', name: 'Monthly Limit Remaining', window: 'monthly' },
                    ],
                },
            ],
        },
    },
});

describe('agyUsageWindows', () => {
    it('turns each bucket into a used-percent window labelled with its group', () => {
        expect(agyUsageWindows(OUTPUT)).toEqual([
            { id: 'gemini-weekly', label: 'Gemini Models · Weekly', utilization: 99.5, resetsAt: Date.parse('2026-12-12T23:51:32Z'), status: 'allowed_warning' },
            { id: 'gemini-5h', label: 'Gemini Models · 5-hour', utilization: 0, resetsAt: Date.parse('2026-12-12T12:06:00Z'), status: 'allowed' },
            { id: 'other-weekly', label: 'Claude and GPT models · Weekly', utilization: 0, resetsAt: null, status: 'allowed' },
            { id: 'other-monthly', label: 'Claude and GPT models · Monthly Limit', utilization: null, resetsAt: null, status: undefined },
        ]);
    });

    it('is empty for output it cannot read', () => {
        expect(agyUsageWindows('not json')).toEqual([]);
        expect(agyUsageWindows('{"status":"ERROR"}')).toEqual([]);
    });
});
