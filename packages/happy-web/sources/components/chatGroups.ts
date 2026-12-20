import type { AgentWorkGroupItem, DisplayItem, TextItem } from '@/hooks/useGroupedMessages';
import type { Message } from '@/sync/typesMessage';
import { isInteractiveQuestionToolName } from '@/utils/toolDisplay';

export type ToolRun = {
    type: 'tool-run';
    id: string;
    messages: Extract<Message, { kind: 'tool-call' }>[];
};
export type Group = AgentWorkGroupItem | ToolRun;
export type ChatItem = TextItem | {
    type: 'work-header';
    id: string;
    group: Group;
    placement: 'leading' | 'trailing';
};

export const emptyChoices = {
    work: new Map<string, boolean>() as ReadonlyMap<string, boolean>,
    tools: new Set<string>() as ReadonlySet<string>,
};
type Choices = typeof emptyChoices;

// The answer ID and the first tool of a run can both change. A choice
// follows the messages the reader saw, even across pagination and merges.
export function isOpen(group: Group, choices: Choices, watched: ReadonlySet<string>) {
    const toolsOpen = group.messages.some(m => choices.tools.has(m.id));
    if (group.type === 'tool-run') return toolsOpen;
    if (group.messages.some(m => choices.work.get(m.id))) return true;
    if (group.messages.some(m => choices.work.has(m.id))) return false;
    return toolsOpen || group.hasPendingPermission || group.hasRunning
        || (group.turnUserMessageId !== null && watched.has(group.turnUserMessageId))
        || group.messages.some(m => watched.has(m.id));
}

export function toggle(group: Group, choices: Choices, watched: ReadonlySet<string>): Choices {
    const open = !isOpen(group, choices, watched);
    const work = new Map(choices.work);
    if (group.type === 'agent-work-group') {
        for (const message of group.messages) work.set(message.id, open);
        return { work, tools: choices.tools };
    }
    const tools = new Set(choices.tools);
    for (const message of group.messages) {
        if (open) {
            tools.add(message.id);
            work.set(message.id, true);
        } else {
            tools.delete(message.id);
        }
    }
    return { work, tools };
}

// Build in reading order. A trailing Hide row stays at the tapped position
// when the inverted chat grows upward. Keep all messages as virtualized rows.
export function chatItems(items: DisplayItem[], enabled: boolean, expanded: (group: Group) => boolean): ChatItem[] {
    const rows: ChatItem[] = [];
    let tools: ToolRun['messages'] = [];
    const messageRow = (message: Message) => rows.push({ type: 'message', id: message.id, message });
    function append(group: Group) {
        rows.push({ type: 'work-header', id: group.id, group, placement: 'leading' });
        if (!expanded(group)) return;
        if (group.type === 'tool-run') group.messages.forEach(messageRow);
        else {
            group.messages.forEach(visit);
            flush();
        }
        rows.push({ type: 'work-header', id: group.id + ':collapse', group, placement: 'trailing' });
    }
    function flush() {
        if (tools.length === 0) return;
        if (tools.length === 1) messageRow(tools[0]);
        else append({ type: 'tool-run', id: 'toolrun-' + tools[0].id, messages: tools });
        tools = [];
    }
    function visit(message: Message) {
        if (enabled && message.kind === 'tool-call' && message.tool.name !== 'file'
            && message.tool.permission?.status !== 'pending' && !isInteractiveQuestionToolName(message.tool.name)) {
            tools.push(message);
        } else {
            flush();
            messageRow(message);
        }
    }
    for (const item of items) {
        if (item.type === 'message') visit(item.message);
        else {
            flush();
            append(item);
        }
    }
    flush();
    return rows.reverse();
}
