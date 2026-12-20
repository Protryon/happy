import { t } from '@/text';
import * as React from 'react';
import { useRouter } from 'expo-router';
import { useUnistyles } from 'react-native-unistyles';
import type { Session } from '@/sync/storageTypes';
import type { Message } from '@/sync/typesMessage';

export function SubagentActivity({ session, messages }: { session: Session; messages: Message[] }) {
    const agents = session.agentState?.subagents;
    const { theme: { colors } } = useUnistyles();
    const router = useRouter();
    const [now, setNow] = React.useState(Date.now);
    const active = !!agents?.length;
    React.useEffect(() => {
        if (!active) return;
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [active]);
    const calls = React.useMemo(() => {
        const map = new Map<string, Extract<Message, { kind: 'tool-call' }>>();
        if (active) for (const message of messages) {
            if (message.kind !== 'tool-call') continue;
            for (const id of [message.tool.callId, message.tool.input?.sessionSubagent]) {
                if (typeof id === 'string' && !map.has(id)) map.set(id, message);
            }
        }
        return map;
    }, [messages, active]);
    if (!agents?.length) return null;
    return (
        <details style={{ font: '14px system-ui', color: colors.text, margin: '4px 12px' }}>
            <summary style={{ cursor: 'pointer', padding: 6 }}>
                {t('portal.running', { count: agents.length })}
            </summary>
            <div style={{ maxHeight: '25vh', overflow: 'auto' }}>
                {agents.map(agent => {
                    const call = calls.get(agent.id);
                    const seconds = Math.max(0, Math.floor((now - agent.startedAt) / 1000));
                    const type = call?.tool.input?.subagent_type;
                    return (
                        <button key={agent.id} disabled={!call}
                            onClick={() => call && router.push(`/session/${session.id}/message/${call.id}`)}
                            style={{ display: 'flex', gap: 12, width: '100%', textAlign: 'left', color: 'inherit',
                                cursor: call ? 'pointer' : 'default', background: 'transparent', border: 0, padding: 8 }}>
                            <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {agent.title || call?.tool.description || t('portal.subagent')}
                            </span>
                            <span style={{ color: colors.textSecondary }}>
                                {typeof type === 'string' && type + ' · '}{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
                            </span>
                        </button>
                    );
                })}
            </div>
        </details>
    );
}
