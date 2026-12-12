/**
 * Codex plan limits in Happy's usage shape.
 *
 * Codex reports a login's limits as a snapshot with a `primary` and a
 * `secondary` window (`account/rateLimits/read`, then sparse
 * `account/rateLimits/updated` notifications). Each becomes a
 * `UsageLimitWindow` keyed by its length, so the 5-hour and weekly windows
 * land on the ids the apps' composer already reads (`five_hour`, `seven_day`).
 */

import type { UsageLimitWindow } from '@/api/types';
import { synthesizeStatus } from '@/claude/utils/usageLimits';
import { epochMs, formatResetIn } from '@/usage/usageReply';

import type { RateLimitResetCreditsSummary, RateLimitSnapshot, RateLimitWindow } from './codexAppServerTypes';

/** The id and label for a window `minutes` long. */
function windowIdentity(minutes: number | null, slot: 'primary' | 'secondary'): { id: string; label?: string } {
    if (minutes === 300) return { id: 'five_hour' };
    if (minutes === 10_080) return { id: 'seven_day' };
    if (minutes === null || !Number.isFinite(minutes) || minutes <= 0) {
        return { id: slot, label: slot === 'primary' ? 'Short-term' : 'Long-term' };
    }
    if (minutes % 1440 === 0) return { id: `${minutes}m`, label: `${minutes / 1440}-day` };
    if (minutes % 60 === 0) return { id: `${minutes}m`, label: `${minutes / 60}-hour` };
    return { id: `${minutes}m`, label: `${minutes}-minute` };
}

function toWindow(window: RateLimitWindow, slot: 'primary' | 'secondary'): UsageLimitWindow {
    const utilization = Number.isFinite(window.usedPercent)
        ? Math.min(100, Math.max(0, window.usedPercent))
        : null;
    return {
        ...windowIdentity(window.windowDurationMins, slot),
        utilization,
        resetsAt: epochMs(window.resetsAt),
        status: synthesizeStatus(utilization),
    };
}

/** The snapshot's windows, shortest first; a null window is left out. */
export function codexUsageWindows(snapshot: RateLimitSnapshot): UsageLimitWindow[] {
    const windows: UsageLimitWindow[] = [];
    if (snapshot.primary) windows.push(toWindow(snapshot.primary, 'primary'));
    if (snapshot.secondary) windows.push(toWindow(snapshot.secondary, 'secondary'));
    return windows;
}

/**
 * `next`'s windows over `current`'s: an update names only what changed, so a
 * window it leaves out keeps its last value.
 */
export function mergeUsageWindows(current: UsageLimitWindow[], next: UsageLimitWindow[]): UsageLimitWindow[] {
    const byId = new Map(current.map((window) => [window.id, window]));
    for (const window of next) byId.set(window.id, window);
    return [...byId.values()];
}

const PLAN_LABELS: Record<string, string> = {
    free: 'Free',
    go: 'Go',
    plus: 'Plus',
    pro: 'Pro',
    prolite: 'Pro Lite',
    team: 'Team',
    business: 'Business',
    enterprise: 'Enterprise',
    edu: 'Edu',
};

/** "Pro Lite" for `prolite`; an unknown plan capitalized; null when Codex does not say. */
export function codexPlanLabel(planType: string | null | undefined): string | null {
    if (!planType) return null;
    return PLAN_LABELS[planType] ?? planType.charAt(0).toUpperCase() + planType.slice(1);
}

/**
 * Codex's reset credits (each refills the plan limits early) as reply lines:
 * how many are available, then each available one with its name and expiry.
 * Empty when Codex did not say.
 */
export function codexResetCreditLines(summary: RateLimitResetCreditsSummary | null | undefined, now: number): string[] {
    if (!summary) return [];
    const count = Number(summary.availableCount);
    if (!Number.isFinite(count) || count <= 0) return ['**Reset credits:** none available'];
    const lines = [`**Reset credits:** ${count} available (a credit resets your Codex limits when you use it)`];
    for (const credit of summary.credits ?? []) {
        if (credit.status !== 'available') continue;
        const name = credit.title || 'Reset credit';
        const expiresAt = epochMs(credit.expiresAt);
        const expiry = expiresAt === null
            ? 'no expiry'
            : expiresAt <= now ? 'expired' : `expires ${formatResetIn(expiresAt, now)}`;
        lines.push(`- ${name} · ${expiry}`);
    }
    return lines;
}
