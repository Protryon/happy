import { newestFirst, type Message } from './typesMessage';

type Transcript = { messages: Message[]; messagesMap: Record<string, Message> };

// The reducer publishes only touched rows. A streaming delta with no
// display change must leave the transcript reference alone. For a normal
// arrival or a page of history, sort only the new IDs and merge in order.
export function mergeMessages(previous: Transcript, changed: readonly Message[]): Transcript {
    const old = previous.messages;
    if (!changed.length) return { messages: old, messagesMap: previous.messagesMap };

    const messagesMap = { ...previous.messagesMap };
    const added = new Set<string>();
    let replaced = false;
    let moved = false;
    for (const row of changed) {
        const existing = previous.messagesMap[row.id];
        if (!existing) added.add(row.id);
        else {
            replaced = true;
            if (newestFirst(existing, row) !== 0) moved = true;
        }
        messagesMap[row.id] = row;
    }

    // A pending prompt receiving its settled timestamp can cross several
    // rows. Preserve the original stable tie order for that uncommon case.
    if (moved || !old.length) return { messages: Object.values(messagesMap).sort(newestFirst), messagesMap };
    const kept = replaced ? old.map(row => messagesMap[row.id]) : old;
    if (!added.size) return { messages: kept, messagesMap };
    const fresh = Array.from(added, id => messagesMap[id]).sort(newestFirst);
    if (newestFirst(fresh[fresh.length - 1], kept[0]) < 0) return { messages: fresh.concat(kept), messagesMap };
    if (newestFirst(kept[kept.length - 1], fresh[0]) <= 0) return { messages: kept.concat(fresh), messagesMap };

    const messages: Message[] = [];
    let i = 0;
    for (const row of kept) {
        while (i < fresh.length && newestFirst(fresh[i], row) < 0) messages.push(fresh[i++]);
        messages.push(row);
    }
    return { messages: messages.concat(fresh.slice(i)), messagesMap };
}
