const HTTP_URL_PATTERN = /^https?:\/\//i;

export function isHttpMarkdownLink(url: string): boolean {
    return HTTP_URL_PATTERN.test(url.trim());
}

// Messages can navigate only to settings the portal actually exposes.
// Instance links and Cloud settings belong to their own connection.
export function settingsRoute(url: string) {
    switch (url) {
        case 'happy://settings/general':
        case 'happy://settings/servers':
            return '/settings';
        case 'happy://settings/account':
            return '/settings/account';
        default:
            return null;
    }
}
