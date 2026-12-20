import { expect, it } from 'vitest';
import { formatSecretKeyForBackup, isValidSecretKey, normalizeSecretKey } from './secretKeyBackup';

it('restores both printed and raw keys, including hyphens in a base64url value', () => {
    const raw = Buffer.alloc(32, 251).toString('base64url');
    expect(raw).toContain('-');
    expect(normalizeSecretKey(raw)).toBe(raw);
    expect(normalizeSecretKey(formatSecretKeyForBackup(raw))).toBe(raw);
    expect(isValidSecretKey(raw)).toBe(true);
    expect(isValidSecretKey('short-key')).toBe(false);
});
