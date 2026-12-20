import { describe, expect, it } from 'vitest';
import { AgentStateSchema } from './storageTypes';
import { sessionLogins, spawnLogin } from './agentAccounts';

const logins = [{ id: 'default', label: 'Personal' }, { id: 'work', label: 'Work' }];
const machine = { id: 'desktop', metadata: { agentAccounts: { claude: logins, codex: logins } } };
const choice = { machineId: 'desktop', agent: 'codex', id: 'work' };

describe('CLI login selection', () => {
    it('uses only the explicit login for this computer and agent while it is still offered', () => {
        expect(spawnLogin(machine, 'codex', choice)).toBe('work');
        expect(spawnLogin(machine, 'claude', choice)).toBeUndefined();
        expect(spawnLogin({ ...machine, id: 'laptop' }, 'codex', choice)).toBeUndefined();
        expect(spawnLogin(machine, 'codex', { ...choice, id: 'default' })).toBeUndefined();
        expect(spawnLogin(machine, 'codex', { ...choice, id: 'retired' })).toBeUndefined();
        expect(spawnLogin({ ...machine, metadata: null }, 'codex', choice)).toBeUndefined();
    });

    it('shows a missing login by its session label, even when there is no longer a picker', () => {
        const source = { flavor: 'codex', agentAccountId: 'other', agentAccountLabel: 'Other' };
        const current = { id: 'other', label: 'Other' };
        expect(sessionLogins(null, source)).toEqual({ current: 'other', options: [current], canSwitch: false });
        expect(sessionLogins(machine, source)).toEqual({ current: 'other', options: [current, ...logins], canSwitch: true });
        expect(sessionLogins(null, { flavor: 'codex' })).toBeNull();
        expect(sessionLogins(machine, {})).toEqual({ current: 'default', options: logins, canSwitch: true });
    });
});

it('keeps valid running agents beside an incomplete agent state entry', () => {
    const agent = { id: 'run', title: 'Find references', startedAt: 123 };
    expect(AgentStateSchema.parse({ subagents: [null, { id: 'missing-time' }, agent] }).subagents).toEqual([agent]);
});
