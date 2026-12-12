/**
 * agy plan quota in Happy's usage shape.
 *
 * agy has no quota call over ACP; `agy usage --json` prints it. Models share
 * quota by group ("Gemini Models", "Claude and GPT models"), each with a
 * weekly and a 5-hour bucket given as the fraction *remaining*. Each bucket
 * becomes a `UsageLimitWindow` (percent *used*) labelled with its group.
 */

import { execFile } from 'node:child_process';

import type { UsageLimitWindow } from '@/api/types';
import { synthesizeStatus } from '@/claude/utils/usageLimits';
import { logger } from '@/ui/logger';

import { resolveAgyBin } from './constants';

const WINDOW_LABELS: Record<string, string> = { weekly: 'Weekly', '5h': '5-hour' };

function bucketWindow(group: string, bucket: Record<string, unknown>): UsageLimitWindow | null {
    const id = typeof bucket.id === 'string' && bucket.id ? bucket.id : null;
    if (!id) return null;
    const windowName = typeof bucket.window === 'string' ? bucket.window : '';
    const label = WINDOW_LABELS[windowName]
        ?? (typeof bucket.name === 'string' ? bucket.name.replace(/\s+Remaining$/i, '') : windowName);
    const remaining = typeof bucket.remaining_fraction === 'number' && Number.isFinite(bucket.remaining_fraction)
        ? Math.min(1, Math.max(0, bucket.remaining_fraction))
        : null;
    const utilization = remaining === null ? null : Math.round((1 - remaining) * 1000) / 10;
    const resetsAt = typeof bucket.reset_time === 'string' && bucket.reset_time
        ? Date.parse(bucket.reset_time)
        : NaN;
    return {
        id,
        label: `${group} · ${label}`,
        utilization,
        resetsAt: Number.isFinite(resetsAt) ? resetsAt : null,
        status: synthesizeStatus(utilization),
    };
}

/** The windows in `agy usage --json` output; empty when it has none or does not parse. */
export function agyUsageWindows(output: string): UsageLimitWindow[] {
    let parsed: unknown;
    try {
        parsed = JSON.parse(output);
    } catch {
        return [];
    }
    const groups = (parsed as { command?: { data?: { groups?: unknown } } })?.command?.data?.groups;
    if (!Array.isArray(groups)) return [];
    const windows: UsageLimitWindow[] = [];
    for (const group of groups) {
        if (!group || typeof group !== 'object') continue;
        const name = typeof group.name === 'string' && group.name ? group.name : 'Models';
        const buckets = Array.isArray(group.buckets) ? group.buckets : [];
        for (const bucket of buckets) {
            if (!bucket || typeof bucket !== 'object') continue;
            const window = bucketWindow(name, bucket as Record<string, unknown>);
            if (window) windows.push(window);
        }
    }
    return windows;
}

/**
 * Runs `agy usage --json` under the session's login (`env`, the account's
 * overrides). Null when agy fails, times out, or prints nothing usable.
 */
export function readAgyUsage(env: Record<string, string> | undefined): Promise<UsageLimitWindow[] | null> {
    return new Promise((resolve) => {
        try {
            const child = execFile(resolveAgyBin(), ['usage', '--json'], {
                encoding: 'utf8',
                timeout: 20_000,
                windowsHide: true,
                env: { ...process.env, ...env },
            }, (error, stdout) => {
                if (error) logger.debug('[agy usage] agy usage --json failed:', error);
                const windows = agyUsageWindows(stdout ?? '');
                resolve(windows.length > 0 ? windows : null);
            });
            child.stdin?.end();
        } catch (error) {
            logger.debug('[agy usage] Could not run agy usage:', error);
            resolve(null);
        }
    });
}
