import { expect, it } from 'vitest';
import { mergeMessages } from './mergeMessages';
import { newestFirst, type Message } from './typesMessage';

const row = (id: string, createdAt: number, seq?: number, sortAt?: number): Extract<Message, { kind: 'user-text' }> =>
    ({ kind: 'user-text', id, localId: null, text: id, createdAt, seq, sortAt });

it('preserves unchanged array and row references when streaming', () => {
    const start = mergeMessages({ messages: [], messagesMap: {} }, [row('a', 1), row('b', 2)]);
    const unchanged = mergeMessages(start, []);
    expect(unchanged.messages).toBe(start.messages);
    expect(unchanged.messagesMap).toBe(start.messagesMap);
    const next = mergeMessages(unchanged, [row('c', 3), { ...row('b', 2), text: 'new' }]);
    expect(next.messages.map(m => m.id)).toEqual(['c', 'b', 'a']);
    expect(next.messages[2]).toBe(start.messages[1]);
    expect(next.messagesMap.b).not.toBe(start.messagesMap.b);
});

it('matches stable receipt and sequence ordering for new, old, mixed and replaced batches', () => {
    let previous = mergeMessages({ messages: [], messagesMap: {} }, []);
    for (const changed of [
        [row('answer', 3, 6), row('prompt', 3, 2), row('tool', 3, 4)],
        [row('older', 1), row('older2', 2)],
        [row('newest', 6), row('pending', 4, 7, 9999)],
        [row('middle', 3, 5), row('another', 2), row('tool', 3, 4)],
        [row('pending', 4, 7, 5)],
        [row('tied', 1), row('tied', 1), row('older', 1)],
    ]) {
        const map = { ...previous.messagesMap };
        changed.forEach(m => { map[m.id] = m; });
        previous = mergeMessages(previous, changed);
        expect(previous.messages).toEqual(Object.values(map).sort(newestFirst));
        expect(previous.messagesMap).toEqual(map);
    }
});
