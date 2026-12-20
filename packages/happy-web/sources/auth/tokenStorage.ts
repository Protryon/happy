import { getServerUrl } from '@/sync/serverConfig';
import { clearPersistence } from '@/sync/persistence';

const AUTH_KEY = 'auth_credentials';

export interface AuthCredentials {
    token: string;
    secret: string;
}

// syncRestore expects the raw base64url encoding of 32 bytes. A torn
// browser write should fall back to sign-in before sync is initialized.
function validCredentials(value: AuthCredentials | null): value is AuthCredentials {
    return !!value && typeof value.token === 'string' && value.token.trim().length > 0 &&
        typeof value.secret === 'string' && /^[a-zA-Z0-9_-]{43}=?$/.test(value.secret);
}

// Keep a single signed-in account per portal. A changed relay (including
// a different default after a redeploy) requires a fresh sign-in.
export const TokenStorage = {
    async getCredentials(): Promise<AuthCredentials | null> {
        const raw = localStorage.getItem(AUTH_KEY);
        if (!raw) return null;
        try {
            const saved = JSON.parse(raw);
            if (saved?.serverUrl === getServerUrl() && validCredentials(saved)) {
                return { token: saved.token, secret: saved.secret };
            }
        } catch {
            // Invalid or incomplete browser storage. Start at sign-in.
        }
        clearPersistence();
        localStorage.removeItem(AUTH_KEY);
        return null;
    },
    async setCredentials(credentials: AuthCredentials): Promise<boolean> {
        if (!validCredentials(credentials)) return false;
        localStorage.setItem(AUTH_KEY, JSON.stringify({ ...credentials, serverUrl: getServerUrl() }));
        return true;
    },
    async removeCredentials(): Promise<boolean> {
        localStorage.removeItem(AUTH_KEY);
        return true;
    },
    onChange(refresh: () => void) {
        function changed(event: StorageEvent) {
            if (event.key === AUTH_KEY || event.key === null) refresh();
        }
        window.addEventListener('storage', changed);
        return () => window.removeEventListener('storage', changed);
    },
};
