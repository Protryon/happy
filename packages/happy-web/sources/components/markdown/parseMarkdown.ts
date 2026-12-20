import { parseMarkdownBlock } from "./parseMarkdownBlock"

export type MarkdownBlock = {
    type: 'text'
    content: MarkdownSpan[]
} | {
    type: 'header'
    level: 1 | 2 | 3 | 4 | 5 | 6
    content: MarkdownSpan[]
} | {
    type: 'list',
    items: { depth: number, spans: MarkdownSpan[] }[]
} | {
    type: 'numbered-list',
    items: { number: number, depth: number, spans: MarkdownSpan[] }[]
} | {
    type: 'code-block',
    language: string | null,
    content: string
} | {
    type: 'mermaid',
    content: string
} | {
    type: 'horizontal-rule'
} | {
    type: 'settings-buttons',
    items: { text: string; url: string }[]
} | {
    type: 'options',
    items: string[]
} | {
    type: 'table',
    headers: MarkdownSpan[][],
    rows: MarkdownSpan[][][]
} | {
    type: 'image',
    alt: string,
    url: string
}

export type MarkdownSpan = {
    styles: ('italic' | 'bold' | 'semibold' | 'code')[],
    text: string,
    url: string | null
    button?: boolean
}

// Settings buttons go below their paragraph in reading order. A title in
// code, a table, or an external link never becomes an action.
function settingsButtons(block: MarkdownBlock): MarkdownBlock[] {
    const buttons: { text: string; url: string }[] = [];
    function keep(spans: MarkdownSpan[]) {
        if (!spans.some(span => span.button)) return spans;
        const result: MarkdownSpan[] = [];
        let lifted = false;
        for (const span of spans) {
            if (span.button && span.url) {
                buttons.push({ text: span.text, url: span.url });
                lifted = true;
                continue;
            }
            const previous = result.at(-1);
            const trim = lifted && (!previous || /\s$/.test(previous.text));
            const text = trim ? span.text.trimStart() : span.text;
            if (text) {
                result.push({ ...span, text });
                lifted = false;
            }
        }
        const last = result.at(-1);
        if (last) {
            result[0].text = result[0].text.trimStart();
            last.text = last.text.trimEnd();
        }
        return result.filter(span => span.text.length);
    }
    const body: MarkdownBlock[] = [block];
    if (block.type === 'text' || block.type === 'header') {
        block.content = keep(block.content);
        if (!block.content.length) body.pop();
    } else if (block.type === 'list' || block.type === 'numbered-list') {
        for (const item of block.items) item.spans = keep(item.spans);
        block.items = block.items.filter(item => item.spans.length);
        if (!block.items.length) body.pop();
    }
    if (buttons.length) body.push({ type: 'settings-buttons', items: buttons });
    return body;
}

function parseBody(markdown: string) {
    const blocks = parseMarkdownBlock(markdown);
    return markdown.includes('happy://settings/') && markdown.includes('button') ? blocks.flatMap(settingsButtons) : blocks;
}

// Files can begin with YAML. Keep chat separators and ordinary setext
// headings as markdown, including an opening fence that never closes.
export function parseMarkdown(markdown: string, document = false): MarkdownBlock[] {
    if (document && /^\uFEFF?---\r?\n/.test(markdown)) {
        const lines = markdown.split(/\r?\n/);
        const end = lines.findIndex((line, index) => index > 0 && (line === '---' || line === '...'));
        if (end > 0) {
            const content = lines.slice(1, end).join('\n');
            const blocks = parseBody(lines.slice(end + 1).join('\n'));
            if (content.trim()) blocks.unshift({ type: 'code-block', language: 'yaml', content });
            return blocks;
        }
    }
    return parseBody(markdown);
}
