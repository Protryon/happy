import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createPortalServer } from './serve.mjs';

test('serves nested routes, injected relay config and assets independently', async t => {
    const root = await mkdtemp(join(tmpdir(), 'happy-web-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'index.html'), '<html><head></head></html>');
    await writeFile(join(root, 'bundle.js'), 'let test = 1;');
    await assert.rejects(createPortalServer({ root, relay: 'https://example.test/path' }), /origin/);
    const server = await createPortalServer({ root, relay: 'https://relay.example.test/' });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const origin = 'http://127.0.0.1:' + server.address().port;
    const page = await fetch(origin + '/session/abc', { headers: { Accept: 'text/html' } });
    assert.match(await page.text(), /name="happy-server-url" content="https:\/\/relay.example.test"/);
    assert.equal(page.headers.get('Cache-Control'), 'no-store');
    const script = await fetch(origin + '/bundle.js', { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(script.headers.get('Content-Encoding'), 'gzip');
    assert.equal(await script.text(), 'let test = 1;');
    assert.equal((await fetch(origin + '/_expo/static/gone.js')).status, 404);
    assert.equal((await fetch(origin + '/session/abc', { method: 'POST' })).status, 405);
});
