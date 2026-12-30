import { expect, it } from 'vitest';

import { redactSpawnOptions } from './redactSpawnOptions';

it('keeps what identifies a spawn and none of its secrets', () => {
    const logged = redactSpawnOptions({
        directory: '/repo', agent: 'codex', token: 'secret-1', environmentVariables: { API_KEY: 'secret-2' },
    });
    expect(logged).toEqual({ directory: '/repo', agent: 'codex', token: '[redacted]', environmentVariables: ['API_KEY'] });
    expect(redactSpawnOptions({ directory: '/repo' })).toEqual({ directory: '/repo' });
    expect(redactSpawnOptions(undefined)).toBeUndefined();
});
