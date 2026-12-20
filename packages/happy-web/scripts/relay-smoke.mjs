// Only for a disposable local relay. Creates a fresh synthetic account,
// computer and encrypted chat. No CLI, installed browser or Happy home.
import assert from 'node:assert/strict';
import { randomBytes, createHmac, createCipheriv, createDecipheriv, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { createPortalServer } from './serve.mjs';
import { chromium, firefox, webkit } from 'playwright';
import { io } from 'socket.io-client';
import { once } from 'node:events';
import sodium from 'libsodium-wrappers';

await sodium.ready;
const port = Number(process.env.HAPPY_WEB_TEST_PORT);
assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, 'Run pnpm --filter happy-web test:relay');
const browserName = process.env.HAPPY_TEST_BROWSER || 'chromium';
assert.ok(['chromium', 'firefox', 'webkit'].includes(browserName), 'Expected chromium, firefox or webkit');
const relay = 'http://127.0.0.1:' + port;
const server = await createPortalServer({ relay });
async function until(predicate) {
    const end = Date.now() + 8000;
    for (;;) {
        const result = await predicate();
        if (result) return result;
        if (Date.now() >= end) throw new Error('Timed out waiting for ' + predicate);
        await wait(100);
    }
}
const b64 = bytes => Buffer.from(bytes).toString('base64');
const secret = randomBytes(32);
const keys = sodium.crypto_sign_seed_keypair(secret);
const challenge = randomBytes(32);
const signature = sodium.crypto_sign_detached(challenge, keys.privateKey);
let token;
async function api(path, body) {
    const res = await fetch(relay + path, {
        method: body ? 'POST' : 'GET', redirect: 'error',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: JSON.stringify(body),
    });
    assert.ok(res.ok, path + ' failed: ' + res.status);
    return res.json();
}
({ token } = await api('/v1/auth', { publicKey: b64(keys.publicKey), signature: b64(signature), challenge: b64(challenge) }));
function box(data, recipient) {
    const pair = sodium.crypto_box_keypair();
    const nonce = randomBytes(24);
    return Buffer.concat([pair.publicKey, nonce, sodium.crypto_box_easy(data, nonce, recipient, pair.privateKey)]);
}
const seed = createHmac('sha512', 'Happy EnCoder Master Seed').update(secret).digest();
const content = createHmac('sha512', seed.subarray(32)).update('\0content').digest().subarray(0, 32);
const recipient = sodium.crypto_box_seed_keypair(content).publicKey;
function fixture() {
    const key = randomBytes(32);
    return {
        dataEncryptionKey: b64(Buffer.concat([Buffer.from([0]), box(key, recipient)])),
        encrypt(data) {
            const nonce = randomBytes(12);
            const cipher = createCipheriv('aes-256-gcm', key, nonce);
            return b64(Buffer.concat([Buffer.from([0]), nonce, cipher.update(JSON.stringify(data)), cipher.final(), cipher.getAuthTag()]));
        },
        decrypt(data) {
            const bytes = Buffer.from(data, 'base64');
            const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(1, 13));
            cipher.setAuthTag(bytes.subarray(-16));
            return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(13, -16)), cipher.final()]).toString());
        },
    };
}
const nonce = randomBytes(24);
const settings = sodium.crypto_secretbox_easy(Buffer.from(JSON.stringify({ groupToolCalls: true })), nonce, secret);
await api('/v1/account/settings', { settings: b64(Buffer.concat([nonce, settings])), expectedVersion: 0 });
const machine = fixture();
const chat = fixture();
const machineId = randomUUID();
const host = 'local-fixture';
const version = '1.2.7-beta.0';
const codexModels = [{ id: 'gpt-6.3-astra', name: 'Fixture Astra', efforts: ['high', 'persistent'] }];
await api('/v1/machines', { id: machineId, dataEncryptionKey: machine.dataEncryptionKey, metadata: machine.encrypt({
    resumeSupport: { rpcAvailable: true },
    host, platform: 'linux', happyCliVersion: version, homeDir: '/home/test', happyHomeDir: '/home/test/.happy',
    agentAccounts: { codex: [{ id: 'default', label: 'Personal' }, { id: 'work', label: 'Work' }] }, codexModels,
}) });
const title = 'Portal integration check';
const metadata = { codexThreadId: randomUUID(), host, path: '/home/test/project', version, machineId, flavor: 'codex', name: title,
        summary: { text: title, updatedAt: Date.now() }, startedBy: 'daemon', modelMode: 'gpt-6.3-astra', effortLevel: 'persistent', codexModels };
const { session } = await api('/v1/sessions', { tag: randomUUID(), dataEncryptionKey: chat.dataEncryptionKey,
    metadata: chat.encrypt(metadata),
});
const history = '/v3/sessions/' + session.id + '/messages';
const agent = data => ({ role: 'agent', content: { type: 'codex', data } });
const write = records => api(history, { messages: records.map(record => ({ localId: randomUUID(), content: chat.encrypt(record) })) });
await write([
    { role: 'user', content: { type: 'text', text: 'Read the project' } },
    ...['one','two'].flatMap(callId => [
        agent({ type: 'tool-call', name: 'Bash', callId, input: { command: 'echo ' + callId }, id: randomUUID() }),
        agent({ type: 'tool-call-result', callId, output: callId, id: randomUUID() }),
    ]),
    agent({ type: 'message', message: 'Encrypted reply received' }),
]);
// Only this test account has these two sockets. They implement fixed
// responses to the portal's requests and cannot execute commands.
const socket = auth => io(relay, { path: '/v1/updates', transports: ['websocket'], auth: { token, ...auth }, reconnection: false });
const computer = socket({ clientType: 'machine-scoped', machineId });
const worker = socket({ clientType: 'session-scoped', sessionId: session.id });
const alive = thinking => worker.emit('session-alive', { sid: session.id, time: Date.now(), thinking, mode: 'remote' });
const calls = [];
let spawned;
computer.on('rpc-request', async ({ method, params }, reply) => {
    const request = machine.decrypt(params);
    calls.push({ method, id: request.sessionId, login: request.agentAccount });
    if (method === machineId + ':spawn-happy-session') {
        const next = fixture();
        const payload = { ...metadata, name: 'Second chat', summary: { text: 'Second chat', updatedAt: Date.now() }, modelMode: request.modelMode,
            agentAccountId: request.agentAccount, effortLevel: request.effortLevel };
        const result = await api('/v1/sessions', { tag: randomUUID(), dataEncryptionKey: next.dataEncryptionKey,
            metadata: next.encrypt(payload) });
        spawned = { next, request, id: result.session.id };
        return reply(machine.encrypt({ type: 'success', sessionId: result.session.id }));
    }
    if (method === machineId + ':switch-session-account') {
        await worker.timeout(3000).emitWithAck('update-metadata', { sid: session.id, expectedVersion: 0,
            metadata: chat.encrypt({ ...metadata, agentAccountId: request.agentAccount }) });
    }
    if (method === machineId + ':resume-happy-session') {
        // A resumed CLI opens a new session socket. The relay ignores late
        // heartbeats from the stopped process until that new connection.
        worker.disconnect();
        worker.connect();
        await once(worker, 'connect', { signal: AbortSignal.timeout(5000) });
        worker.emit('rpc-register', { method: session.id + ':abort' });
        alive(false);
    }
    reply(machine.encrypt({ type: 'success', sessionId: session.id }));
});
worker.on('rpc-request', ({ method }, reply) => {
    calls.push({ method });
    reply(chat.encrypt({ success: true }));
});
const browser = await ({ chromium, firefox, webkit })[browserName].launch();
await new Promise(ok => server.listen(0, '127.0.0.1', ok));
const site = 'http://127.0.0.1:' + server.address().port;
const context = await browser.newContext({ viewport: { width: 1340, height: 870 }, locale: 'en-US' });
context.setDefaultTimeout(9000);
const page = await context.newPage();
const errors = [];
context.on('weberror', event => errors.push(event.error().message));
context.on('response', response => {
    if (response.status() >= 400) errors.push(response.status() + ' ' + new URL(response.url()).pathname);
});
await context.route('**/*', route => {
    const origin = new URL(route.request().url()).origin;
    if ([site, relay].includes(origin)) return route.continue();
    errors.push('Unexpected external request to ' + origin);
    return route.abort();
});
await context.routeWebSocket('**/*', ws => {
    if (ws.url().startsWith(relay.replace('http:', 'ws:') + '/')) ws.connectToServer();
    else ws.close();
});
const capture = async name => {
    if (process.env.HAPPY_TEST_SCREENSHOTS) await page.screenshot({ path: process.env.HAPPY_TEST_SCREENSHOTS + '/' + name + '.png' });
};
try {
    for (const socket of [computer, worker]) {
        if (!socket.connected) await once(socket, 'connect', { signal: AbortSignal.timeout(5000) });
    }
    for (const method of ['switch-session-account', 'resume-happy-session', 'spawn-happy-session']) {
        computer.emit('rpc-register', { method: machineId + ':' + method });
    }
    worker.emit('rpc-register', { method: session.id + ':abort' });
    computer.emit('machine-alive', { machineId, time: Date.now() });
    await page.goto(site);
    await page.getByText(new URL(relay).host, { exact: true }).first().waitFor();
    await capture('login');
    const request = page.waitForResponse(r => r.url() === relay + '/v1/auth/account/request' && r.request().method() === 'POST');
    await page.getByText('Login with mobile app', { exact: true }).click();
    const { publicKey } = (await request).request().postDataJSON();
    await page.getByText('Use a secret key instead').last().waitFor();
    await capture('qr');
    await api('/v1/auth/account/response', { publicKey, response: b64(box(secret, Buffer.from(publicKey, 'base64'))) });
    await page.getByText(title, { exact: true }).first().click();
    await page.getByText('Encrypted reply received', { exact: true }).first().waitFor();
    await page.getByText('Fixture Astra', { exact: true }).filter({ visible: true }).first().waitFor();
    await page.getByText('Persistent', { exact: true }).first().waitFor();
    assert.equal(await page.getByRole('combobox', { name: 'Login' }).inputValue(), 'default');
    await page.getByText(/^Worked /).first().click();
    await page.getByText(/^2 tool calls/).first().click();
    await page.getByText('echo one', { exact: true }).first().waitFor();
    await write([agent({ type: 'message', message: 'Live update received' })]);
    await page.getByText('Live update received', { exact: true }).first().waitFor();
    await page.getByText('echo one', { exact: true }).first().waitFor();
    await capture('expanded');
    await page.getByRole('combobox', { name: 'Login' }).selectOption('work');
    await page.waitForFunction(() => document.querySelector('select')?.value === 'work');
    assert.equal(calls.find(c => c.method === machineId + ':switch-session-account').login, 'work');
    await worker.timeout(3000).emitWithAck('update-state', { sid: session.id, expectedVersion: 0,
        agentState: chat.encrypt({ subagents: [{ id: 'one', title: 'Check changes', startedAt: Date.now() }] }) });
    computer.emit('machine-alive', { machineId, time: Date.now() });
    alive(true);
    await page.getByText('1 agent running').click();
    await page.getByText('Check changes').first().waitFor();
    assert.ok(await page.getByRole('combobox', { name: 'Login' }).isDisabled());
    await capture('busy');
    await page.getByLabel('Stop', { exact: true }).first().click();
    await until(() => calls.find(c => c.method === session.id + ':abort'));
    const stop = page.getByLabel('Stop', { exact: true }).first();
    await stop.waitFor({ state: 'hidden' });
    const heartbeat = setInterval(() => alive(true), 2000);
    try {
        await stop.waitFor({ timeout: 13000 });
        assert.ok(await stop.isEnabled());
    } finally {
        clearInterval(heartbeat);
    }
    worker.emit('session-end', { sid: session.id, time: Date.now() });
    await page.getByText('Resume session', { exact: false }).first().waitFor();
    const input = page.locator('textarea:visible').last();
    await input.fill('From the browser');
    await input.press('Enter');
    const sent = await until(async () => {
        const { messages } = await api(history + '?after_seq=0');
        return messages.map(m => chat.decrypt(m.content.c)).find(m => m.content?.text === 'From the browser');
    });
    assert.ok(calls.some(c => c.method === machineId + ':resume-happy-session'));
    assert.equal(sent.meta.model, 'gpt-6.3-astra');
    assert.equal(sent.meta.effort, 'persistent');
    await page.getByText('From the browser', { exact: true }).first().waitFor();
    await page.getByText('Resume session', { exact: false }).first().waitFor({ state: 'hidden' });
    await page.getByText('online', { exact: true }).first().waitFor();
    await input.fill('After reconnect');
    await input.press('Enter');
    await until(async () => {
        const { messages } = await api(history + '?after_seq=0');
        return messages.some(m => chat.decrypt(m.content.c)?.content?.text === 'After reconnect');
    });
    assert.equal(calls.filter(c => c.method === machineId + ':resume-happy-session').length, 1);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByText('Encrypted reply received', { exact: true }).first().waitFor();
    await capture('mobile');
    computer.emit('machine-alive', { machineId, time: Date.now() });
    await page.reload();
    await page.getByText('From the browser', { exact: true }).first().waitFor();
    await page.getByText(/^Worked /).first().click();
    await page.getByText('Encrypted reply received', { exact: true }).first().waitFor();
    await capture('restored');
    await page.setViewportSize({ width: 1340, height: 870 });
    computer.emit('machine-alive', { machineId, time: Date.now() });
    await page.getByText('New session', { exact: true }).first().click();
    await page.locator('textarea:visible').last().waitFor();
    await page.getByText('claude code', { exact: true }).first().click();
    await page.getByText('codex', { exact: true }).last().click();
    const login = page.getByRole('combobox', { name: 'Login' }).last();
    await login.selectOption('work');
    assert.equal(await login.inputValue(), 'work');
    await page.getByText('Fixture Astra', { exact: true }).filter({ visible: true }).first().waitFor();
    await page.getByText('High', { exact: true }).first().click();
    await page.getByText('Persistent', { exact: true }).filter({ visible: true }).last().click();
    await capture('new');
    const prompt = page.locator('textarea:visible').last();
    await prompt.fill('Run a fresh task');
    await prompt.press('Enter');
    const { next, request: spawn, id } = await until(() => spawned);
    assert.equal(spawn.agentAccount, 'work');
    assert.equal(spawn.agent, 'codex');
    assert.equal(spawn.modelMode, 'gpt-6.3-astra');
    assert.equal(spawn.effortLevel, 'persistent');
    const first = await until(async () => {
        const { messages } = await api('/v3/sessions/' + id + '/messages?after_seq=0');
        return messages.map(m => next.decrypt(m.content.c)).find(m => m.content?.text === 'Run a fresh task');
    });
    assert.equal(first.meta.model, spawn.modelMode);
    assert.equal(first.meta.effort, spawn.effortLevel);
    await page.getByText('Run a fresh task', { exact: true }).first().waitFor();
    await capture('spawned');
    const other = await context.newPage();
    await other.goto(site + '/session/' + session.id);
    await other.getByText('From the browser', { exact: true }).first().waitFor();
    await page.goto(site + '/settings/account');
    await page.getByText('Logout', { exact: true }).first().click();
    await page.getByText(/Make sure you have backed up your secret key/).waitFor();
    await page.getByText('Logout', { exact: true }).last().click();
    await page.getByText('Login with mobile app', { exact: true }).first().waitFor();
    await other.getByText('Login with mobile app', { exact: true }).first().waitFor();
    assert.equal(await other.getByText('From the browser', { exact: true }).count(), 0);
    await other.close();
    // A damaged saved login on a deep link must return to sign-in.
    await page.evaluate(serverUrl => {
        localStorage.setItem('auth_credentials', JSON.stringify({ serverUrl, token: 'test-only', secret: 'truncated' }));
    }, relay);
    await page.goto(site + '/session/' + session.id);
    await page.getByText('Use a secret key instead', { exact: true }).first().click();
    await page.getByPlaceholder('XXXXX-XXXXX-XXXXX...').fill(secret.toString('base64url'));
    await page.getByText('Restore', { exact: true }).first().click();
    await page.getByText('New session', { exact: true }).first().waitFor();
    const restoredChat = page.getByText(title, { exact: true }).first();
    const archive = page.getByText('Show archived', { exact: true }).first();
    await restoredChat.or(archive).first().waitFor();
    if (!await restoredChat.isVisible()) await archive.click();
    await restoredChat.click();
    await page.waitForURL(site + '/session/' + session.id);
    await page.getByText('From the browser', { exact: true }).first().waitFor();
    const snippet = 'const selected: number = 42;';
    await write([agent({ type: 'message', message: ['```ts', snippet, '```'].join('\n') })]);
    const code = page.getByTestId('terminal-syntax-ready').filter({ hasText: snippet }).first();
    await code.waitFor();
    assert.equal(await code.textContent(), snippet);
    assert.ok(await code.evaluate(node => node.children.length > 0), 'The syntax worker colored the snippet');
    assert.equal(await code.evaluate(node => {
        if (getComputedStyle(node).userSelect === 'none') return '';
        const selection = window.getSelection();
        selection.selectAllChildren(node);
        return selection.toString();
    }), snippet);
    await capture('code');
    await write([agent({ type: 'message', message: '[Open preferences](happy://settings/general "button")' })]);
    await page.getByText('Open preferences', { exact: true }).first().click();
    await page.waitForURL(site + '/settings');
    await checkLongHistory();
    assert.deepEqual(errors, []);
    console.log('Passed QR and key sign-in, cross-tab logout, damaged login recovery, login switch, new session, Stop retry, subagents, encrypted sends, resume, reload, code selection, settings links and long-chat paging.');
} catch (error) {
    console.log(errors, (await page.locator('body').innerText()).slice(0,1200));
    await capture('failed');
    throw error;
} finally {
    worker.close();
    computer.close();
    await browser.close();
    server.close();
}

// Delay the older page until the reader has opened both headers. When
// the first 13 calls arrive they change the oldest call of the run.
async function checkLongHistory() {
    await page.goto('about:blank');
    const large = fixture();
    const { session: long } = await api('/v1/sessions', { tag: randomUUID(), dataEncryptionKey: large.dataEncryptionKey,
        metadata: large.encrypt({ ...metadata, name: 'Large session' }) });
    const records = [
        { role: 'user', content: { type: 'text', text: 'Long task' } },
        ...Array.from({ length: 112 }, (_, index) => [
            agent({ type: 'tool-call', name: 'Bash', callId: String(index), input: { command: 'echo call-' + index }, id: randomUUID() }),
            agent({ type: 'tool-call-result', callId: String(index), output: String(index), id: randomUUID() }),
        ]).flat(),
        agent({ type: 'message', message: 'Almost there' }),
        agent({ type: 'message', message: 'Finished the long task' }),
    ];
    const path = '/v3/sessions/' + long.id + '/messages';
    for (let start = 0; start < records.length; start += 100) {
        await api(path, { messages: records.slice(start, start + 100).map(row => ({
            localId: randomUUID(), content: large.encrypt(row),
        })) });
    }
    const gate = Promise.withResolvers();
    let loaded = false;
    const cursors = [];
    await page.route(relay + path + '**', async route => {
        const params = new URL(route.request().url()).searchParams;
        if (params.has('before_seq')) {
            cursors.push([Number(params.get('before_seq')), Number(params.get('limit'))]);
            if (params.get('limit') === '100') {
                await gate.promise;
                await route.fulfill({ response: await route.fetch() });
                loaded = true;
                return;
            }
        }
        await route.continue();
    });
    try {
        await page.goto(site + '/session/' + long.id);
        await page.getByText('Finished the long task', { exact: true }).first().waitFor();
        await page.getByText(/^Worked /).first().click();
        await page.getByText(/^99 tool calls/).first().click();
        await page.getByText('echo call-111', { exact: true }).first().waitFor();
        await until(() => cursors.length >= 2);
    } finally {
        gate.resolve();
    }
    await until(() => loaded);
    assert.equal(cursors[0][1], 200);
    assert.deepEqual(cursors[1], [28, 100]);
    await page.getByText('echo call-111', { exact: true }).first().waitFor();
    // The list is virtualized. Scroll to the newly extended end to
    // verify that old and new members are still drawn under one header.
    await page.mouse.move(790, 370);
    await page.mouse.wheel(0, -10000);
    await page.getByText(/^112 tool calls/).first().waitFor();
    await page.getByText('echo call-0', { exact: true }).first().waitFor();
    const reading = page.getByText('echo call-3', { exact: true }).first();
    const before = await reading.boundingBox();
    await api(path, { messages: [{ localId: randomUUID(), content: large.encrypt(
        agent({ type: 'message', message: 'Another answer while reading history' }),
    ) }] });
    await page.getByText(/^112 tool calls/).first().waitFor();
    await wait(400);
    const after = await reading.boundingBox();
    assert.ok(before && after && Math.abs(before.y - after.y) < 2, 'a live message moved the reader');
    await capture('paged');
    await page.mouse.wheel(0, 10000);
    await page.getByText('Another answer while reading history', { exact: true }).first().waitFor();
}
