import { t } from '@/text';
import * as React from 'react';
import { useUnistyles } from 'react-native-unistyles';
import { useNewSessionDraft } from '@/hooks/useNewSessionDraft';
import { machineLogins, sessionLogins, spawnLogin } from '@/sync/agentAccounts';
import { machineSwitchSessionAccount } from '@/sync/ops';
import { sync } from '@/sync/sync';
import type { Machine, Session } from '@/sync/storageTypes';
import { Modal } from '@/modal';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';

type Login = { id: string; label: string };

function LoginPicker({ rows, value, disabled, onChange }: {
    rows: Login[];
    value: string;
    disabled?: boolean;
    onChange: (id: string) => void;
}) {
    const { theme } = useUnistyles();
    return (
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', color: theme.colors.textSecondary,
            font: '13px system-ui', padding: '6px 12px', maxWidth: '100%' }}>
            {t('portal.login')}
            <select value={value} disabled={disabled} onChange={e => onChange(e.target.value)}
                style={{ background: theme.colors.surface, color: theme.colors.text, border: '1px solid ' + theme.colors.divider,
                    font: 'inherit', borderRadius: 8, padding: '5px 8px', maxWidth: 240 }}>
                {rows.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
            </select>
        </label>
    );
}

export function DraftLogin({ machine, agent }: { machine?: Machine | null; agent: string }) {
    const choice = useNewSessionDraft(state => state.login);
    const rows = machineLogins(machine, agent);
    if (!machine || !rows.length) return null;
    return <LoginPicker rows={rows} value={spawnLogin(machine, agent, choice) ?? 'default'}
        onChange={id => useNewSessionDraft.setState({ login: { machineId: machine.id, agent, id } })} />;
}

export function SessionLogin({ machine, session, enabled, switching, setSwitching }: {
    machine: Machine | null;
    session: Session;
    enabled: boolean;
    switching: boolean;
    setSwitching: (value: boolean) => void;
}) {
    const navigate = useNavigateToSession();
    const metadata = session.metadata;
    const logins = metadata && sessionLogins(machine, metadata);
    if (!logins) return null;
    const { current, options, canSwitch } = logins;
    const disabled = !canSwitch || !enabled || switching || metadata.startedBy === 'terminal';
    async function change(account: string) {
        if (!machine || disabled || account === current) return;
        setSwitching(true);
        try {
            const result = await machineSwitchSessionAccount(machine.id, session.id, account);
            if (result.type !== 'success') throw new Error(result.type === 'error' ? result.errorMessage : t('portal.switchFailed'));
            await sync.refreshSessions();
            if (result.sessionId !== session.id) navigate(result.sessionId);
        } catch (error) {
            Modal.alert(t('portal.switchFailed'), error instanceof Error ? error.message : t('errors.tryAgain'));
        } finally {
            setSwitching(false);
        }
    }
    return <LoginPicker rows={options} value={current} onChange={change}
        disabled={disabled} />;
}
