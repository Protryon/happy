import { afterEach, expect, it, vi } from 'vitest';
import { sessionPages } from './sessionPages';

afterEach(() => vi.unstubAllGlobals());
it('uses the same inclusive watermark on every page, including the last', async () => {
    const fetch = vi.fn()
        .mockResolvedValueOnce(Response.json({ sessions: [{ id: 'a' }], hasNext: true, nextCursor: 'cursor_v1_a' }))
        .mockResolvedValueOnce(Response.json({ sessions: [{ id: 'b' }], hasNext: false }));
    vi.stubGlobal('fetch', fetch);
    const rows = await sessionPages('https://example.invalid', {}, 246);
    expect(rows.map(row => row.id)).toEqual(['a', 'b']);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        'https://example.invalid/v2/sessions?limit=200&changedSince=245',
        'https://example.invalid/v2/sessions?limit=200&changedSince=245&cursor=cursor_v1_a',
    ]);
});
it('stops on repeated cursors instead of looping or returning a partial list', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ sessions: [], hasNext: true, nextCursor: 'again' })));
    await expect(sessionPages('https://example.invalid', {}, 0)).rejects.toThrow('cursor');
});
