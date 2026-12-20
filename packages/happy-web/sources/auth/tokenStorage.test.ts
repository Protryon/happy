import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getServerUrl } from '@/sync/serverConfig';
import { clearPersistence } from '@/sync/persistence';
import { TokenStorage } from './tokenStorage';

vi.mock('@/sync/serverConfig', () => ({ getServerUrl: vi.fn() }));
vi.mock('@/sync/persistence', () => ({ clearPersistence: vi.fn() }));

beforeEach(() => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => data.set(key, value),
        removeItem: (key: string) => data.delete(key),
    });
    vi.mocked(getServerUrl).mockReturnValue('https://one.example.test');
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

it('only restores the login on the relay that issued it', async () => {
    const credentials = { token: 'test-only', secret: Buffer.alloc(32, 255).toString('base64url') };
    await TokenStorage.setCredentials(credentials);
    expect(await TokenStorage.getCredentials()).toEqual(credentials);
    vi.mocked(getServerUrl).mockReturnValue('https://two.example.test');
    expect(await TokenStorage.getCredentials()).toBeNull();
    expect(clearPersistence).toHaveBeenCalledOnce();
    vi.mocked(getServerUrl).mockReturnValue('https://one.example.test');
    expect(await TokenStorage.getCredentials()).toBeNull();
});

it('discards malformed saved sessions without breaking startup', async () => {
    localStorage.setItem('auth_credentials', '{');
    expect(await TokenStorage.getCredentials()).toBeNull();
    expect(localStorage.getItem('auth_credentials')).toBeNull();
});

it('recovers from a partial write before sync starts and refuses to save it again', async () => {
    const damaged = { token: 'test-only', secret: 'short' };
    localStorage.setItem('auth_credentials', JSON.stringify({ ...damaged, serverUrl: getServerUrl() }));
    expect(await TokenStorage.getCredentials()).toBeNull();
    expect(await TokenStorage.setCredentials(damaged)).toBe(false);
    expect(localStorage.getItem('auth_credentials')).toBeNull();
});
