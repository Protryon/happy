import type { ApiMessage } from './apiTypes';

type SessionRecord = {
    id: string;
    seq: number;
    metadata: string;
    metadataVersion: number;
    agentState: string | null;
    agentStateVersion: number;
    dataEncryptionKey: string | null;
    projectId?: string | null;
    avatar?: unknown;
    avatarVersion?: unknown;
    active: boolean;
    activeAt: number;
    createdAt: number;
    updatedAt: number;
    lastMessage?: ApiMessage | null;
};

// v1 silently stops at 150. v2 is ordered by id, so keep the same
// changedSince for every page and advance it only after the whole read.
export async function sessionPages(server: string, headers: HeadersInit, watermark: number) {
    const sessions: SessionRecord[] = [];
    const query = new URLSearchParams({ limit: '200' });
    // Server uses strict greater-than with millisecond resolution.
    if (watermark > 1) query.set('changedSince', String(watermark - 1));
    const seen = new Set<string>();
    for (;;) {
        const response = await fetch(`${server}/v2/sessions?${query}`, { headers });
        if (!response.ok) throw new Error(`Failed to fetch sessions: ${response.status}`);
        const page = await response.json();
        sessions.push(...page.sessions);
        if (!page.hasNext) return sessions;
        if (!page.nextCursor || seen.has(page.nextCursor)) throw new Error('Session cursor did not advance');
        seen.add(page.nextCursor);
        query.set('cursor', page.nextCursor);
    }
}
