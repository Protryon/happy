import { describe, expect, it } from 'vitest';
import { parseMarkdown } from './parseMarkdown';

const item = (spans: { styles: string[]; text: string; url: string | null }[]) => ({
    depth: 0,
    spans,
});

describe('parseMarkdown', () => {
    it('moves titled settings links below the paragraph without losing their order', () => {
        const blocks = parseMarkdown('Before [Profile](happy://settings/account "button") after [Preferences](happy://settings/general \'button\')');
        expect(blocks).toHaveLength(2);
        if (blocks[0].type !== 'text') throw new Error('Expected text');
        expect(blocks[0].content.map(span => span.text).join('')).toBe('Before after');
        expect(blocks[1]).toEqual({ type: 'settings-buttons', items: [
            { text: 'Profile', url: 'happy://settings/account' },
            { text: 'Preferences', url: 'happy://settings/general' },
        ] });
    });

    it.each(['', '## ', '- ', '1. '])('does not leave an empty block for %s buttons', prefix => {
        expect(parseMarkdown(prefix + '[Profile](<happy://settings/account> "button")')).toEqual([
            { type: 'settings-buttons', items: [{ text: 'Profile', url: 'happy://settings/account' }] },
        ]);
    });

    it('keeps unavailable settings inert, ordinary links inline and code literal', () => {
        const blocks = parseMarkdown([
            '[Voice](happy://settings/voice "button")',
            '[Malformed](happy://settings/general "button\')',
            '[Profile](happy://settings/account)',
            '[Docs](https://example.com "button")',
            '`[Title](happy://settings/general "button")`',
        ].join(' '));
        expect(blocks).toHaveLength(1);
        if (blocks[0].type !== 'text') throw new Error('Expected text');
        expect(blocks[0].content.filter(span => span.text.trim())).toEqual([
            { styles: [], text: 'Voice', url: null },
            { styles: [], text: 'Malformed', url: null },
            { styles: [], text: 'Profile', url: 'happy://settings/account' },
            { styles: [], text: 'Docs', url: 'https://example.com' },
            { styles: ['code'], text: '[Title](happy://settings/general "button")', url: null },
        ]);
    });

    it.each(['1.', '-'])('measures a %s list from the least indented line', marker => {
        const [list] = parseMarkdown(`    ${marker} inner\n  ${marker} outer\n      ${marker} deeper`);
        if (list.type !== 'list' && list.type !== 'numbered-list') throw new Error('Expected a list');
        expect(list.items.map(item => item.depth)).toEqual([1, 0, 2]);
    });

    it('parses unordered lists across common markdown bullet markers and preserves clickable links', () => {
        const blocks = parseMarkdown([
            '* first item',
            '+ second item with [docs](https://example.com/docs)',
            '- third item with https://example.com/raw.',
        ].join('\n'));

        expect(blocks).toHaveLength(1);
        expect(blocks[0]?.type).toBe('list');

        if (blocks[0]?.type !== 'list') {
            throw new Error('Expected markdown list block');
        }

        expect(blocks[0].items).toHaveLength(3);
        expect(blocks[0].items[1]).toEqual(item([
            { styles: [], text: 'second item with ', url: null },
            { styles: [], text: 'docs', url: 'https://example.com/docs' },
        ]));
        expect(blocks[0].items[2]).toEqual(item([
            { styles: [], text: 'third item with ', url: null },
            { styles: [], text: 'https://example.com/raw', url: 'https://example.com/raw' },
            { styles: [], text: '.', url: null },
        ]));
    });

    it('parses standalone markdown image blocks', () => {
        const blocks = parseMarkdown('![Markdown renderable image](data:image/png;base64,abc123)');

        expect(blocks).toEqual([
            {
                type: 'image',
                alt: 'Markdown renderable image',
                url: 'data:image/png;base64,abc123',
            },
        ]);
    });

    it('auto-linkifies bare URLs in text blocks', () => {
        const blocks = parseMarkdown('Visit https://example.com/docs for more.');

        expect(blocks).toHaveLength(1);
        expect(blocks[0]?.type).toBe('text');

        if (blocks[0]?.type !== 'text') {
            throw new Error('Expected markdown text block');
        }

        expect(blocks[0].content).toEqual([
            { styles: [], text: 'Visit ', url: null },
            { styles: [], text: 'https://example.com/docs', url: 'https://example.com/docs' },
            { styles: [], text: ' for more.', url: null },
        ]);
    });
});

describe('document frontmatter', () => {
    it('keeps YAML literal before a Markdown body, including CRLF, a BOM and a dots terminator', () => {
        const blocks = parseMarkdown('\uFEFF---\r\ntitle: **Title**\r\n...\r\n# Body', true);
        expect(blocks[0]).toEqual({ type: 'code-block', language: 'yaml', content: 'title: **Title**' });
        expect(blocks[1].type).toBe('header');
        expect(parseMarkdown('---\n---\nBody', true)).toEqual(parseMarkdown('Body'));
    });
    it('leaves chat, late fences, and unclosed blocks alone', () => {
        const input = '---\nkey: value\n---';
        expect(parseMarkdown(input)[0].type).not.toBe('code-block');
        expect(parseMarkdown(input, true)[0].type).toBe('code-block');
        for (const md of ['---\nkey: value', '\n' + input, '--- \nkey: value\n---']) {
            expect(parseMarkdown(md, true)).toEqual(parseMarkdown(md));
        }
    });
});
