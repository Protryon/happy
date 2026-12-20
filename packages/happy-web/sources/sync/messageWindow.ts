import type { ApiMessage } from './apiTypes';

// before_seq pages arrive newest first. Bound AES/JSON work before opening
// any envelopes. Advance the cursor only over the prefix we consumed, even
// when the relay said this was its final page. Always consume at least one.
export function messageWindow(page: ApiMessage[], initial: boolean) {
    const budget = (initial ? 4 : 2) * 1024 * 1024;
    let used = 0;
    for (let i = 0; i < page.length; i++) {
        const encoded = page[i].content?.c;
        used += encoded ? Math.ceil(encoded.length * 3 / 4) : 0;
        if (i > 0 && used > budget) return page.slice(0, i);
    }
    return page;
}
