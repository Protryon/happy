/**
 * Spawn options as they may be logged: a vendor token and the values of the
 * session's environment variables are secrets, and the logs are kept.
 */
export function redactSpawnOptions(options: unknown): unknown {
    if (!options || typeof options !== 'object') return options;
    const { token, environmentVariables, ...rest } = options as Record<string, unknown>;
    return {
        ...rest,
        ...(token ? { token: '[redacted]' } : {}),
        ...(environmentVariables && typeof environmentVariables === 'object'
            ? { environmentVariables: Object.keys(environmentVariables) }
            : {}),
    };
}
