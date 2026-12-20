import { afterEach, expect, it, vi } from 'vitest';
import { createSyntaxWorker } from './worker';
import { SyntaxWorkerUnavailableError } from './protocol';

const input = { language: 'typescript', lines: [{ text: 'const x = 1', type: 'ctx' as const }] };
const highlighted = { status: 'highlighted', runs: [], computeMs: 1 };

function setup() {
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:syntax');
    const worker = {
        onmessage: (_: unknown) => {},
        onerror: () => {},
        terminate: vi.fn(),
        postMessage: vi.fn(),
    };
    vi.stubGlobal('Worker', class { constructor() { return worker; } });
    return { worker, revoke };
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

it('keeps the worker URL alive through startup and releases it once on reply', async () => {
    const { worker, revoke } = setup();
    const syntax = createSyntaxWorker();
    const first = syntax.run(input);
    const second = syntax.run(input);
    expect(revoke).not.toHaveBeenCalled();
    worker.onmessage({ data: { id: 1, result: highlighted } });
    await expect(first).resolves.toEqual(highlighted);
    expect(revoke).toHaveBeenCalledWith('blob:syntax');
    worker.onmessage({ data: { id: 2, result: highlighted } });
    await expect(second).resolves.toEqual(highlighted);
    expect(revoke).toHaveBeenCalledTimes(1);
});

it('cleans up queued requests if the worker cannot load', async () => {
    const { worker, revoke } = setup();
    const pending = createSyntaxWorker().run(input);
    worker.onerror();
    await expect(pending).rejects.toBeInstanceOf(SyntaxWorkerUnavailableError);
    expect(worker.terminate).toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledWith('blob:syntax');
});

it('also releases the URL when Worker construction fails', async () => {
    const { revoke } = setup();
    vi.stubGlobal('Worker', class { constructor() { throw new Error('Unavailable'); } });
    await expect(createSyntaxWorker().run(input)).rejects.toBeInstanceOf(SyntaxWorkerUnavailableError);
    expect(revoke).toHaveBeenCalledWith('blob:syntax');
});
