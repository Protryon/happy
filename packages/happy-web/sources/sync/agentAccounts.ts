import type { MachineMetadata, Metadata } from './storageTypes';

// The CLI publishes only labels and IDs. A login belongs to one machine
// and one harness. The daemon owns the account and its environment.
export type LoginChoice = { machineId: string; agent: string; id: string };
type LoginMachine = { id: string; metadata: Pick<MachineMetadata, 'agentAccounts'> | null };

export function machineLogins(machine: LoginMachine | null | undefined, agent: string) {
    const rows = machine?.metadata?.agentAccounts?.[agent];
    return agent !== 'rig' && Array.isArray(rows) && rows.length > 1 ? rows : [];
}

export function spawnLogin(machine: LoginMachine, agent: string, choice?: LoginChoice) {
    if (choice?.machineId !== machine.id || choice.agent !== agent || choice.id === 'default') return undefined;
    return machineLogins(machine, agent).some(row => row.id === choice.id) ? choice.id : undefined;
}

export function sessionLogins(machine: LoginMachine | null, metadata: Pick<Metadata, 'flavor' | 'agentAccountId' | 'agentAccountLabel'>) {
    const rows = machineLogins(machine, metadata.flavor ?? 'claude');
    if (!rows.length && !metadata.agentAccountId) return null;
    const current = metadata.agentAccountId ?? 'default';
    const options = rows.some(row => row.id === current) ? rows
        : [{ id: current, label: metadata.agentAccountLabel || current }, ...rows];
    return { current, options, canSwitch: rows.length > 1 };
}
