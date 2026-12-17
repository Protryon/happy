import { createId } from '@paralleldrive/cuid2';
import { createEnvelope } from '@slopus/happy-wire';
import { describe, expect, it } from 'vitest';
import { nextRunningSubagents } from './subagentActivity';

describe('nextRunningSubagents', () => {
    const turn = createId();
    const a = createId();
    const b = createId();

    it('opens on start, closes on stop, and ignores repeats', () => {
        const started = nextRunningSubagents([], createEnvelope('agent', { t: 'start', title: 'Explore auth' }, { turn, subagent: a, time: 10 }));
        expect(started).toEqual([{ id: a, title: 'Explore auth', startedAt: 10 }]);
        expect(nextRunningSubagents(started!, createEnvelope('agent', { t: 'start' }, { turn, subagent: a }))).toBeNull();
        const both = nextRunningSubagents(started!, createEnvelope('agent', { t: 'start' }, { turn, subagent: b, time: 20 }));
        expect(both).toEqual([{ id: a, title: 'Explore auth', startedAt: 10 }, { id: b, startedAt: 20 }]);
        expect(nextRunningSubagents(both!, createEnvelope('agent', { t: 'stop' }, { turn, subagent: a }))).toEqual([{ id: b, startedAt: 20 }]);
        expect(nextRunningSubagents(both!, createEnvelope('agent', { t: 'stop' }, { turn, subagent: createId() }))).toBeNull();
    });

    it('clears at a turn boundary, and leaves other envelopes alone', () => {
        const running = [{ id: a, startedAt: 1 }];
        expect(nextRunningSubagents(running, createEnvelope('agent', { t: 'turn-end', status: 'cancelled' }, { turn }))).toEqual([]);
        expect(nextRunningSubagents([], createEnvelope('agent', { t: 'turn-end', status: 'completed' }, { turn }))).toBeNull();
        expect(nextRunningSubagents(running, createEnvelope('agent', { t: 'text', text: 'hi' }, { turn, subagent: a }))).toBeNull();
        expect(nextRunningSubagents(running, createEnvelope('user', { t: 'text', text: 'hi' }))).toBeNull();
    });
});
