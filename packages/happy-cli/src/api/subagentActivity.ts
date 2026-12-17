/**
 * The subagents a session has running, as the apps show them (a live
 * "2 agents" bar and its list). Derived from the session-protocol envelopes
 * every harness mapper already sends: `start` and `stop` carrying a
 * `subagent` id open and close one, and a turn boundary closes whatever is
 * left (a cancelled turn emits no per-subagent stops).
 */

import type { SessionEnvelope } from '@slopus/happy-wire';

export type RunningSubagent = {
    /** The envelope `subagent` id: the Task/Agent tool call carries it as `sessionSubagent`. */
    id: string,
    title?: string,
    /** Epoch milliseconds. */
    startedAt: number,
};

/**
 * The running list after `envelope`, or null when it doesn't change it,
 * so callers only publish real changes.
 */
export function nextRunningSubagents(
    running: readonly RunningSubagent[],
    envelope: SessionEnvelope,
): RunningSubagent[] | null {
    if (envelope.role !== 'agent') return null;
    const { ev, subagent } = envelope;
    if (ev.t === 'turn-start' || ev.t === 'turn-end') {
        return running.length > 0 ? [] : null;
    }
    if (!subagent) return null;
    if (ev.t === 'start') {
        if (running.some((s) => s.id === subagent)) return null;
        return [...running, { id: subagent, ...(ev.title ? { title: ev.title } : {}), startedAt: envelope.time }];
    }
    if (ev.t === 'stop') {
        const rest = running.filter((s) => s.id !== subagent);
        return rest.length === running.length ? null : rest;
    }
    return null;
}
