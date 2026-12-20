#!/usr/bin/env bash
# Check the actual entry point and exported files without contacting a relay.
set -euo pipefail
image=${1:?Pass a locally built Happy web image}
container=$(docker run --detach --pull=never --network none \
    --env HAPPY_SERVER_URL=https://relay.invalid "$image")
cleanup() {
    if [[ $? != 0 ]]; then docker logs "$container" >&2 || true; fi
    docker rm --force "$container" >/dev/null
}
trap cleanup EXIT

docker exec -i "$container" node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const origin = 'http://127.0.0.1:8080';
const signal = AbortSignal.timeout(10000);
let page;
while (!page) {
    try {
        page = await fetch(origin + '/session/smoke-test', { headers: { Accept: 'text/html' }, signal });
    } catch (error) {
        if (error.cause?.code !== 'ECONNREFUSED') throw error;
        await delay(100, undefined, { signal });
    }
}
assert.equal(page.status, 200);
const html = await page.text();
assert.ok(html.includes('<meta name="happy-server-url" content="https://relay.invalid">'));
const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="(\/[^"]+)"/g)];
assert.ok(scripts.length, 'Missing browser bundle');
for (const [, path] of scripts) {
    const asset = await fetch(origin + path, { signal });
    assert.equal(asset.status, 200, path);
    assert.match(asset.headers.get('content-type'), /javascript/);
    assert.ok((await asset.arrayBuffer()).byteLength, path);
}
console.log('Portal served the chat route, relay configuration and ' + scripts.length + ' scripts.');
JS
