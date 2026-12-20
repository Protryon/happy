import { describe, expect, it } from 'vitest';
import { isHttpMarkdownLink, settingsRoute } from './linkUtils';

describe('settingsRoute', () => {
    it('opens only settings pages supported on this connection', () => {
        expect(settingsRoute('happy://settings/general')).toBe('/settings');
        expect(settingsRoute('happy://settings/servers')).toBe('/settings');
        expect(settingsRoute('happy://settings/account')).toBe('/settings/account');
    });

    it.each([
        'happy://settings/voice', 'happy://settings/teams', 'happy://settings/account?token=x',
        'happy://settings/account#fragment', 'happy://abcdefghijklmnopqrstuvwx/settings/general',
        '/settings/account', 'javascript:void(0)', 'https://example.com/settings/general',
    ])('leaves %s outside internal navigation', url => {
        expect(settingsRoute(url)).toBeNull();
    });
});

describe('isHttpMarkdownLink', () => {
    it('accepts http and https links', () => {
        expect(isHttpMarkdownLink('http://example.com')).toBe(true);
        expect(isHttpMarkdownLink('https://example.com/docs')).toBe(true);
        expect(isHttpMarkdownLink(' HTTPS://example.com/docs ')).toBe(true);
    });

    it('rejects non-http schemes and path-like targets', () => {
        expect(isHttpMarkdownLink('mailto:test@example.com')).toBe(false);
        expect(isHttpMarkdownLink('data:text/plain,hello')).toBe(false);
        expect(isHttpMarkdownLink('/Users/me/project/file.ts')).toBe(false);
        expect(isHttpMarkdownLink('packages/happy-app/index.tsx')).toBe(false);
    });
});
