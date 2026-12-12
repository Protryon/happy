/**
 * `/usage` from the app: a plan-usage reply the CLI writes itself.
 *
 * Each agent finds its own windows (Claude's SDK rate-limit data, Codex's
 * `account/rateLimits/read`, `agy usage --json`) in the backend-neutral
 * `UsageLimitWindow` shape; this module turns them into the chat reply and the
 * envelope that carries it. Reset times are relative ("resets in 2h 14m") so
 * they read right whatever time zone the phone is in.
 */

import { createId } from '@paralleldrive/cuid2';
import { createEnvelope, type SessionEnvelope } from '@slopus/happy-wire';

import type { UsageLimitWindow } from '@/api/types';

/** The slash command name, as session metadata lists commands. */
export const USAGE_COMMAND = 'usage';

/** Exactly `/usage` (any case, surrounding space ignored). */
export function isUsageCommand(text: string): boolean {
    return text.trim().toLowerCase() === '/usage';
}

const WINDOW_LABELS: Record<string, string> = {
    five_hour: '5-hour',
    seven_day: 'Weekly',
    seven_day_opus: 'Weekly (Opus)',
    seven_day_sonnet: 'Weekly (Sonnet)',
    seven_day_oauth_apps: 'Weekly (apps)',
};

/** A window's label: its own, else a known id's, else the id made readable. */
export function usageWindowLabel(window: UsageLimitWindow): string {
    if (window.label) return window.label;
    const known = WINDOW_LABELS[window.id];
    if (known) return known;
    const words = window.id.replace(/[_-]+/g, ' ').trim();
    return words.charAt(0).toUpperCase() + words.slice(1);
}

/** "in 2h 14m", "in 3d 4h", "in 45m", "now" for a reset that has passed. */
export function formatResetIn(resetsAt: number, now: number): string {
    const minutes = Math.round((resetsAt - now) / 60_000);
    if (minutes <= 0) return 'now';
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor((minutes % 1440) / 60);
    const mins = minutes % 60;
    if (days > 0) return hours > 0 ? `in ${days}d ${hours}h` : `in ${days}d`;
    if (hours > 0) return mins > 0 ? `in ${hours}h ${mins}m` : `in ${hours}h`;
    return `in ${mins}m`;
}

function windowLine(window: UsageLimitWindow, now: number): string {
    const used = typeof window.utilization === 'number' && Number.isFinite(window.utilization)
        ? `${Math.round(window.utilization)}% used`
        : window.status === 'rejected' ? 'limit reached' : 'no data yet';
    const resets = typeof window.resetsAt === 'number' && Number.isFinite(window.resetsAt)
        ? ` · resets ${formatResetIn(window.resetsAt, now)}`
        : '';
    return `- **${usageWindowLabel(window)}:** ${used}${resets}`;
}

/**
 * The reply's markdown: a heading naming the agent (and plan, when known),
 * one line per window, and `note` (why there is nothing) when there are none.
 * `details` (an agent's extras, such as Codex's reset credits) follows as
 * its own block.
 */
export function formatUsageReply(opts: {
    agent: string;
    windows: UsageLimitWindow[];
    plan?: string | null;
    note?: string;
    details?: string[];
    now?: number;
}): string {
    const now = opts.now ?? Date.now();
    const heading = `**${opts.agent} usage**${opts.plan ? ` (${opts.plan})` : ''}`;
    const body = opts.windows.length === 0
        ? opts.note ?? 'No usage limits reported.'
        : opts.windows.map((window) => windowLine(window, now)).join('\n');
    const blocks = [heading, body];
    if (opts.details?.length) blocks.push(opts.details.join('\n'));
    return blocks.join('\n\n');
}

/**
 * The reply as an agent text message in a turn of its own: the apps drop
 * agent text without a turn, and sharing the running turn would splice the
 * reply into the agent's answer.
 */
export function usageReplyEnvelope(text: string): SessionEnvelope {
    return createEnvelope('agent', { t: 'text', text }, { turn: createId() });
}

/** `slashCommands` with `usage` added, for the apps' command suggestions. */
export function withUsageCommand(commands: string[] | undefined): string[] {
    const list = commands ?? [];
    return list.includes(USAGE_COMMAND) || list.includes(`/${USAGE_COMMAND}`) ? list : [...list, USAGE_COMMAND];
}

/** Epoch ms from seconds or ms (Codex sends seconds), null when unusable. */
export function epochMs(value: number | null | undefined): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
}
