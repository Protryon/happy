// Phase 3 scenario: the remaining HTTP routes, with socket observers recording
// the updates each route emits.
import { connected, login, step } from './phase2.mjs';
import { startMock } from './mock.mjs';
import * as connect from './phase3-connect.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function dumpDb(t, sql, label, queries) {
    for (const [name, q] of queries) {
        t.note(`${label}: ${name}`, JSON.parse((await sql(`SELECT coalesce(json_agg(t), '[]') FROM (${q}) t`)) || '[]'));
    }
}

/** An HTTP request whose answer and resulting socket traffic are recorded together. */
function observed(t, clients) {
    return async (name, method, path, opts) => {
        let res;
        // After-commit work is not awaited by the response: allow it a wider quiet window.
        await step(t, name + ' (sockets)', clients, async () => {
            res = await t.req(name, method, path, opts);
        }, { quiet: 500 });
        return res;
    };
}

async function machines(t, sql, H, H2, obs) {
    const r = obs;
    await t.req('machines no auth', 'GET', '/v1/machines');
    await t.req('machine create no auth', 'POST', '/v1/machines', { body: { id: 'x', metadata: 'm' } });
    await t.req('machine create missing metadata', 'POST', '/v1/machines', { headers: H, body: { id: 'x' } });
    await t.req('machine create numeric id', 'POST', '/v1/machines', { headers: H, body: { id: 5, metadata: 'm' } });
    await t.req('machine create null daemonState', 'POST', '/v1/machines', { headers: H, body: { id: 'x', metadata: 'm', daemonState: null } });
    await r('machine create', 'POST', '/v1/machines', { headers: H, body: { id: 'mach-a', metadata: 'meta-a', daemonState: 'ds-a', dataEncryptionKey: 'AAEC' } });
    await r('machine create existing', 'POST', '/v1/machines', { headers: H, body: { id: 'mach-a', metadata: 'other', daemonState: 'other' } });
    await r('machine create empty optionals', 'POST', '/v1/machines', { headers: H, body: { id: 'mach-b', metadata: 'meta-b', daemonState: '', dataEncryptionKey: '' } });
    await r('machine create null dek', 'POST', '/v1/machines', { headers: H, body: { id: 'mach-c', metadata: 'meta-c', dataEncryptionKey: null } });
    await r('machine create lenient base64', 'POST', '/v1/machines', { headers: H, body: { id: 'mach-d', metadata: 'meta-d', dataEncryptionKey: '!!a b=c' } });
    await r('machine id of another account', 'POST', '/v1/machines', { headers: H2, body: { id: 'mach-a', metadata: 'theirs' } });
    await t.req('machines list', 'GET', '/v1/machines', { headers: H });
    await t.req('machines list user2', 'GET', '/v1/machines', { headers: H2 });
    await r('machine delete unknown', 'DELETE', '/v1/machines/nope', { headers: H });
    await r('machine delete other user', 'DELETE', '/v1/machines/mach-a', { headers: H2 });
}

/** Local storage root of the server under test (`DATA_DIR/files`, compat/rsserver.sh). */
const filesDir = (db) => path.join(process.env.WORK || fileURLToPath(new URL('../../../.context/compat', import.meta.url)), `data-${db}`, 'files');

/** Writes an avatar blob where the server's local storage keeps `ref`. */
function putFile(db, ref, bytes) {
    const full = path.join(filesDir(db), ref);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, bytes);
}

async function projects(t, sql, H, H2, sid, db, uid, r) {
    const P = '/v1/projects';
    // Projects are created by other clients: insert them directly.
    const file = '0f0e0d0c-0b0a-4908-8706-050403020100.enc';
    await sql(`INSERT INTO "Project" ("id","accountId","externalId","metadata","metadataVersion","dataEncryptionKey","avatarRef","avatarPreview","avatarVersion","seq","createdAt","updatedAt") VALUES
        ('cproj00000000000000000001a','${uid}','ext-1','meta-1',1,decode('a2V5','base64'),'projects/cproj00000000000000000001a/avatar/${file}','pv',1,1,'2025-01-02 03:04:05','2025-01-02 03:04:05'),
        ('cproj00000000000000000002b','${uid}','ext-2','meta-2',1,NULL,NULL,NULL,0,0,'2025-01-03 03:04:05','2025-01-03 03:04:05'),
        ('cproj00000000000000000003c','${uid}','ext-3','meta-3',1,NULL,'projects/cproj00000000000000000003c/avatar/${file}','pv',1,1,'2025-01-04 03:04:05','2025-01-04 03:04:05')`);
    const [id1, id2, id3] = ['cproj00000000000000000001a', 'cproj00000000000000000002b', 'cproj00000000000000000003c'];
    putFile(db, `projects/${id1}/avatar/${file}`, 'abc');
    await t.req('projects no auth', 'GET', P);
    await t.req('projects list', 'GET', P, { headers: H });
    await t.req('projects list other user', 'GET', P, { headers: H2 });
    await t.req('projects list ids', 'GET', `${P}?ids=${id2},nope,${id2}`, { headers: H });
    await t.req('projects list empty id', 'GET', `${P}?ids=${id1},`, { headers: H });
    await t.req('projects list too many ids', 'GET', `${P}?ids=${Array.from({ length: 101 }, (_, i) => 'x' + i).join(',')}`, { headers: H });
    await t.req('projects list empty ids param', 'GET', `${P}?ids=`, { headers: H });
    await t.req('projects list changedSince', 'GET', `${P}?changedSince=1`, { headers: H });
    await t.req('projects list changedSince future', 'GET', `${P}?changedSince=99999999999999`, { headers: H });
    await t.req('projects list changedSince huge', 'GET', `${P}?changedSince=9999999999999999`, { headers: H });
    await t.req('projects list changedSince 0', 'GET', `${P}?changedSince=0`, { headers: H });

    await t.req('project request download none', 'POST', `${P}/${id2}/avatar/request-download`, { headers: H });
    await t.req('project request download unknown', 'POST', `${P}/nope/avatar/request-download`, { headers: H });
    await t.req('project request download other user', 'POST', `${P}/${id1}/avatar/request-download`, { headers: H2 });
    await t.req('project request download', 'POST', `${P}/${id1}/avatar/request-download`, { headers: { ...H, 'x-forwarded-host': 'example.test', 'x-forwarded-proto': 'https' } });
    await t.req('project download', 'GET', `${P}/${id1}/avatar/${file}`, { headers: H });
    await t.req('project download other user', 'GET', `${P}/${id1}/avatar/${file}`, { headers: H2 });
    await t.req('project download missing blob', 'GET', `${P}/${id3}/avatar/${file}`, { headers: H });
    await t.req('project download other file', 'GET', `${P}/${id1}/avatar/00000000-0000-4000-8000-000000000000.enc`, { headers: H });
    await t.req('project download bad name', 'GET', `${P}/${id1}/avatar/nope`, { headers: H });

    await r('session link to project', 'POST', '/v1/sessions', { headers: H, body: { tag: 'proj-linked', metadata: 'm', projectId: id2 } });
    await r('session link to unknown project', 'POST', '/v1/sessions', { headers: H, body: { tag: 'proj-bad', metadata: 'm', projectId: 'nope' } });
    await t.req('sessions with project', 'GET', '/v1/sessions', { headers: H });
}

async function sessionFiles(t, sql, H, H2, sid, db) {
    const S = `/v1/sessions/${sid}`;
    const bin = (bytes, h = H) => ({ headers: { ...h, 'content-type': 'application/octet-stream' }, raw: bytes });
    // Session avatars (written by other clients: set in the database)
    const file = '1a2b3c4d-0000-4000-8000-00000000000a.enc';
    await t.req('session avatar request download none', 'POST', `${S}/avatar/request-download`, { headers: H });
    await sql(`UPDATE "Session" SET "avatarRef" = 'sessions/${sid}/avatar/${file}', "avatarPreview" = 'pv', "avatarVersion" = 1 WHERE "id" = '${sid}'`);
    await t.req('session avatar download missing blob', 'GET', `${S}/avatar/${file}`, { headers: H });
    putFile(db, `sessions/${sid}/avatar/${file}`, 'abc');
    await t.req('session avatar request download bad id', 'POST', '/v1/sessions/a.b/avatar/request-download', { headers: H });
    await t.req('session avatar request download other user', 'POST', `${S}/avatar/request-download`, { headers: H2 });
    await t.req('session avatar request download', 'POST', `${S}/avatar/request-download`, { headers: { ...H, host: 'h.example:9' } });
    await t.req('session avatar download', 'GET', `${S}/avatar/${file}`, { headers: H });
    await t.req('session avatar download other user', 'GET', `${S}/avatar/${file}`, { headers: H2 });
    await t.req('session avatar download other', 'GET', `${S}/avatar/00000000-0000-4000-8000-000000000000.enc`, { headers: H });
    await t.req('session avatar download bad name', 'GET', `${S}/avatar/x.enc`, { headers: H });
    await t.req('session with avatar', 'GET', '/v1/sessions', { headers: H });

    // Attachments
    const A = `${S}/attachments`;
    await t.req('attachment request missing filename', 'POST', `${A}/request-upload`, { headers: H, body: { size: 1 } });
    await t.req('attachment request too large', 'POST', `${A}/request-upload`, { headers: H, body: { filename: 'a', size: 10 * 1024 * 1024 + 1 } });
    await t.req('attachment request negative size', 'POST', `${A}/request-upload`, { headers: H, body: { filename: 'a', size: -5.5 } });
    await t.req('attachment request unknown session', 'POST', '/v1/sessions/nope/attachments/request-upload', { headers: H, body: { filename: 'a', size: 1 } });
    const at = await t.req('attachment request', 'POST', `${A}/request-upload`, { headers: H, body: { filename: 'a.png', size: 3 } });
    const afile = at.ref.slice(at.ref.lastIndexOf('/') + 1);
    await t.req('attachment upload', 'PUT', `${A}/${afile}`, bin('xyz'));
    await t.req('attachment upload text', 'PUT', `${A}/text.enc`, { headers: { ...H, 'content-type': 'text/plain' }, raw: 'héllo' });
    await t.req('attachment upload json object', 'PUT', `${A}/obj.enc`, { headers: H, body: { a: 1 } });
    await t.req('attachment upload json string', 'PUT', `${A}/str.enc`, { headers: H, body: 'abc' });
    await t.req('attachment upload no body', 'PUT', `${A}/none.enc`, { headers: H });
    await t.req('attachment upload traversal', 'PUT', `${A}/..x`, bin('x'));
    await t.req('attachment upload other user', 'PUT', `${A}/${afile}`, bin('x', H2));
    await t.req('attachment download', 'GET', `${A}/${afile}`, { headers: H });
    await t.req('attachment download text', 'GET', `${A}/text.enc`, { headers: H });
    await t.req('attachment download missing', 'GET', `${A}/missing.enc`, { headers: H });
    await t.req('attachment download traversal', 'GET', `${A}/a..b`, { headers: H });
    await t.req('attachment request download', 'POST', `${A}/request-download`, { headers: H, body: { ref: at.ref } });
    await t.req('attachment request download other session', 'POST', `${A}/request-download`, { headers: H, body: { ref: 'sessions/x/attachments/a' } });
    await t.req('attachment request download empty file', 'POST', `${A}/request-download`, { headers: H, body: { ref: `sessions/${sid}/attachments/` } });
    await t.req('attachment request download nested', 'POST', `${A}/request-download`, { headers: H, body: { ref: `sessions/${sid}/attachments/a/b` } });
    await t.req('attachment request download bad body', 'POST', `${A}/request-download`, { headers: H, body: { ref: 5 } });
    await t.req('attachment request download no auth', 'POST', `${A}/request-download`, { body: { ref: at.ref } });
}

/** Expo answers by token: `ok`, `gone` (DeviceNotRegistered), `bad`, `num`, `null`;
 * a token naming a batch mode (`http500`, `badjson`, `nodata`, `strdata`, `extra`) sets the whole answer. */
function expo(mock) {
    mock.route('/exp.host/--/api/v2/push/send', ({ body }) => {
        const tokens = body.map((m) => m.to);
        const has = (s) => tokens.some((x) => x.includes(s));
        if (has('http500')) return { status: 500, json: { errors: [] } };
        if (has('badjson')) return { raw: '{nope' };
        if (has('nodata')) return { json: {} };
        if (has('strdata')) return { json: { data: 'ab' } };
        const tickets = tokens.map((x) =>
            x.includes('gone') ? { status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } }
                : x.includes('bad') ? { status: 'error', message: 'bad token' }
                : x.includes('num') ? { status: 'error', details: { error: 7 } }
                : x.includes('null') ? null
                : { status: 'ok', id: 'ticket' });
        if (has('extra')) tickets.push({ status: 'error', details: { error: 'DeviceNotRegistered' } });
        return { json: { data: tickets } };
    });
}

async function push(t, sql, H, H2, sid, mock, ui, r) {
    expo(mock);
    const E = (s = sid) => `/v1/sessions/${s}/push-event`;
    const ev = { kind: 'done', title: 'Ready', body: 'It is ready' };
    const tokens = async (H, label) => t.req(label, 'GET', '/v1/push-tokens', { headers: H });
    const setTokens = async (list) => {
        await sql(`DELETE FROM "AccountPushToken"`);
        for (const x of list) await t.req(`register ${x}`, 'POST', '/v1/push-tokens', { headers: H, body: { token: x } });
    };

    await t.req('push tokens no auth', 'GET', '/v1/push-tokens');
    await tokens(H, 'push tokens empty');
    await t.req('push token register missing', 'POST', '/v1/push-tokens', { headers: H, body: {} });
    await t.req('push token register number', 'POST', '/v1/push-tokens', { headers: H, body: { token: 5 } });
    await t.req('push token register', 'POST', '/v1/push-tokens', { headers: H, body: { token: 'ExponentPushToken[ok-1]' } });
    await sleep(5);
    await t.req('push token register again', 'POST', '/v1/push-tokens', { headers: H, body: { token: 'ExponentPushToken[ok-1]' } });
    await t.req('push token register empty', 'POST', '/v1/push-tokens', { headers: H, body: { token: '' } });
    await t.req('push token register user2', 'POST', '/v1/push-tokens', { headers: H2, body: { token: 'ExponentPushToken[ok-1]' } });
    await tokens(H, 'push tokens list');
    t.note('push tokens updatedAt bumped', JSON.parse(await sql(`SELECT json_agg("updatedAt" > "createdAt" ORDER BY "token") FROM "AccountPushToken"`)));
    await t.req('push token delete encoded', 'DELETE', '/v1/push-tokens/' + encodeURIComponent('ExponentPushToken[ok-1]'), { headers: H2 });
    await t.req('push token delete unknown', 'DELETE', '/v1/push-tokens/nope', { headers: H });
    await t.req('push token delete no auth', 'DELETE', '/v1/push-tokens/nope');
    await tokens(H2, 'push tokens user2 after delete');

    await t.req('push event no auth', 'POST', E(), { body: ev });
    await t.req('push event bad kind', 'POST', E(), { headers: H, body: { ...ev, kind: 'other' } });
    await t.req('push event empty title', 'POST', E(), { headers: H, body: { ...ev, title: '' } });
    await t.req('push event long body', 'POST', E(), { headers: H, body: { ...ev, body: 'x'.repeat(501) } });
    await t.req('push event data array', 'POST', E(), { headers: H, body: { ...ev, data: [1] } });
    await t.req('push event data null', 'POST', E(), { headers: H, body: { ...ev, data: null } });
    await r('push event unknown session', 'POST', E('nope'), { headers: H, body: ev });
    await r('push event other user', 'POST', E(), { headers: H2, body: ev });
    const s2 = await t.req('create user2 session', 'POST', '/v1/sessions', { headers: H2, body: { tag: 'push-2', metadata: 'm' } });
    await r('push event no tokens', 'POST', E(s2.session.id), { headers: H2, body: ev });

    await r('push event sent', 'POST', E(), { headers: H, body: { ...ev, kind: 'permission', data: { b: 1, 2: 'x', sessionId: 'override', kind: 'zzz', nested: { z: 1, a: 2 } } } });
    for (const [label, list] of [
        ['partial', ['ExponentPushToken[ok-2]', 'ExponentPushToken[gone-1]', 'ExponentPushToken[bad-1]']],
        ['all gone', ['ExponentPushToken[gone-2]', 'ExponentPushToken[num-1]']],
        ['null ticket', ['ExponentPushToken[null-1]']],
        ['extra ticket', ['ExponentPushToken[ok-3]', 'ExponentPushToken[extra]']],
        ['http 500', ['ExponentPushToken[ok-4]', 'ExponentPushToken[http500]']],
        ['bad json', ['ExponentPushToken[badjson]']],
        ['no data', ['ExponentPushToken[nodata]']],
        ['string data', ['ExponentPushToken[strdata]']],
    ]) {
        await setTokens(list);
        await t.req(`push event ${label}`, 'POST', E(), { headers: H, body: { ...ev, kind: 'question' } });
        await sleep(200);
        t.note(`push tokens after ${label}`, JSON.parse(await sql(`SELECT coalesce(json_agg("token" ORDER BY "token"), '[]') FROM "AccountPushToken"`)));
    }
    await setTokens(['ExponentPushToken[ok-5]']);
    await t.req('push tokens order', 'GET', '/v1/push-tokens', { headers: H });

    // 205 tokens: three Expo batches.
    await sql(`DELETE FROM "AccountPushToken"`);
    await sql(`INSERT INTO "AccountPushToken" ("id","accountId","token","updatedAt") SELECT 'tok' || lpad(g::text, 4, '0'), (SELECT "accountId" FROM "Session" WHERE "id" = '${sid}'), 'ExponentPushToken[ok-many-' || lpad(g::text, 3, '0') || ']', now() FROM generate_series(0, 204) g`);
    await t.req('push event batched', 'POST', E(), { headers: H, body: ev });

    await setTokens(['ExponentPushToken[ok-6]']);
    ui.send('42' + JSON.stringify(['app-state', { state: 'active' }]));
    await sleep(100);
    await r('push event suppressed', 'POST', E(), { headers: H, body: ev });
    ui.send('42' + JSON.stringify(['app-state', { state: 'background' }]));
    await sleep(100);
    await r('push event after background', 'POST', E(), { headers: H, body: ev });
    ui.send('42' + JSON.stringify(['app-state', 'active']));
    await sleep(100);
    await r('push event app-state string', 'POST', E(), { headers: H, body: ev });
}

/** Local `/files/*`: public files, 404, traversal and session avatars refused. */
async function files(t, H, sid) {
    const profile = await t.req('files: profile with avatar', 'GET', '/v1/account/profile', { headers: H });
    const path = new URL(profile.avatar.url).pathname;
    await t.req('files: avatar', 'GET', path);
    await t.req('files: avatar HEAD', 'HEAD', path);
    await t.req('files: avatar with query', 'GET', path + '?v=1');
    await t.req('files: avatar encoded', 'GET', path.replace('avatars', 'avatar%73'));
    await t.req('files: missing', 'GET', '/files/public/nope.png');
    await t.req('files: root', 'GET', '/files/');
    await t.req('files: directory', 'GET', path.slice(0, path.lastIndexOf('/')));
    await t.req('files: session avatar', 'GET', `/files/sessions/${sid}/avatar/x`);
    await t.req('files: session avatar dir', 'GET', `/files/sessions/${sid}/avatar`);
    await t.req('files: session attachment', 'GET', `/files/sessions/${sid}/attachments/x`);
    for (const p of ['/files/..%2F..%2Fetc%2Fhostname', '/files/public/..%2F..%2F..%2Fx', '/files/%2E%2E/x', '/files/a/../../x', '/files/sessions/x/..%2F..%2Fsessions/s/avatar/f']) {
        await t.raw(`files: raw ${p}`, `GET ${p} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`, 500);
    }
}

async function version(t) {
    const V = (name, platform, version) => t.req(name, 'POST', '/v1/version', { body: { platform, version, app_id: 'x' } });
    await t.req('version missing app_id', 'POST', '/v1/version', { body: { platform: 'ios', version: '1.0.0' } });
    for (const [p, v] of [
        ['ios', '1.4.1'], ['ios', '1.4.0'], ['IOS', '2.0.0'], ['android', '1.3.9'], ['Android', 'v1.5.0'], ['ios', ' 1.5.0 '],
        ['ios', '1.5.0-beta.1'], ['ios', '1.5.0+build.7'], ['ios', '01.5.0'], ['ios', '1.5'], ['ios', 'vv1.5.0'], ['ios', '=1.5.0'],
        ['ios', ''], ['ios', '99999999999999999.0.0'], ['ios', '1.٥.0'], ['web', '0.0.1'], ['ios', 'x'.repeat(300)],
    ]) await V(`version ${p} ${JSON.stringify(v).slice(0, 20)}`, p, v);
    await t.req('dev log route disabled', 'POST', '/logs-combined-from-cli-and-mobile-for-simple-ai-debugging', { body: {} });
}

/** Avatar thumbhashes after a resize differ in low bits (QUIRKS deviation 15);
 * `unresized uploads` compares the ones computed without a resize exactly. */
export const normalize = (s) => s.replace(/(thumbhash\\*":\\*")[A-Za-z0-9+/=]+/g, '$1<thumbhash>');

export async function scenario(t, { sql, other, db }) {
    const mock = await startMock(t);
    await connect.routes(mock);
    const token = await login(t, 1);
    const token2 = await login(t, 2, 'auth user2');
    const H = { authorization: 'Bearer ' + token };
    const H2 = { authorization: 'Bearer ' + token2 };
    const s1 = await t.req('create s1', 'POST', '/v1/sessions', { headers: H, body: { tag: 't1', metadata: 'meta-1' } });
    const sid = s1.session.id;

    const token3 = await login(t, 3, 'auth user3');
    const H3 = { authorization: 'Bearer ' + token3 };
    const sub = (tok) => JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString()).sub;
    const ids = [token, token2, token3].map(sub);

    const ui = await connected(t, 'ui', { token, clientType: 'user-scoped' });
    const ui2 = await connected(t, 'ui2', { token: token2, clientType: 'user-scoped' });
    const ui3 = await connected(t, 'ui3', { token: token3, clientType: 'user-scoped' });
    const daemon = await connected(t, 'daemon', { token, clientType: 'machine-scoped', machineId: 'mach-a' });
    const obs = observed(t, [ui, ui2, daemon]);

    await machines(t, sql, H, H2, obs);
    // Access keys (no route left that writes them) for the machine delete cascade.
    await sql(`INSERT INTO "AccessKey" ("id","accountId","machineId","sessionId","data","updatedAt") VALUES
        ('ak-a','${ids[0]}','mach-a','${sid}','key-1',now()), ('ak-b','${ids[0]}','mach-b','${sid}','key-b',now())`);
    await projects(t, sql, H, H2, sid, db, ids[0], obs);
    await sessionFiles(t, sql, H, H2, sid, db);
    await version(t);
    await push(t, sql, H, H2, sid, mock, ui, obs);
    await connect.github(t, sql, H, H2, H3, other, observed(t, [ui, ui2, ui3]));
    await connect.vendors(t, H, H2);
    await files(t, H3, sid);

    await dumpDb(t, sql, 'before deletes', [
        ['machines', `SELECT "id","metadata","metadataVersion","daemonState","daemonStateVersion",encode("dataEncryptionKey",'base64') AS dek,"seq","active" FROM "Machine" ORDER BY "id"`],
        ['access keys', `SELECT "machineId","data","dataVersion" FROM "AccessKey" ORDER BY "machineId"`],
        ['accounts', `SELECT "publicKey","seq" FROM "Account" ORDER BY "publicKey"`],
        ['projects', `SELECT "externalId","metadata","metadataVersion",encode("dataEncryptionKey",'base64') AS dek,"avatarRef" IS NOT NULL AS has_avatar,"avatarPreview","avatarVersion","seq" FROM "Project" ORDER BY "externalId","metadata"`],
        ['sessions', `SELECT "tag","projectId" FROM "Session" ORDER BY "tag"`],
        ['github accounts', `SELECT "publicKey","githubUserId","username","firstName","lastName","avatar" FROM "Account" ORDER BY "publicKey"`],
        ['github users', `SELECT "id","profile","token" IS NOT NULL AS has_token,"createdAt" <= "updatedAt" AS ordered FROM "GithubUser" ORDER BY "id"`],
        ['uploads', `SELECT a."publicKey",f."path",f."reuseKey",f."width",f."height",f."thumbhash" FROM "UploadedFile" f JOIN "Account" a ON a."id" = f."accountId" ORDER BY 1, 3`],
        ['unresized uploads', `SELECT "path","thumbhash" AS exact FROM "UploadedFile" WHERE "width" = 100 AND "height" = 100 ORDER BY "path"`],
        ['vendor tokens', `SELECT a."publicKey",v."vendor",length(v."token") AS len FROM "ServiceAccountToken" v JOIN "Account" a ON a."id" = v."accountId" ORDER BY 1, 2`],
    ]);
    await obs('machine delete', 'DELETE', '/v1/machines/mach-a', { headers: H });
    await dumpDb(t, sql, 'end', [
        ['machines', `SELECT "id" FROM "Machine" ORDER BY "id"`],
        ['access keys', `SELECT "machineId","data" FROM "AccessKey" ORDER BY "machineId"`],
        ['accounts', `SELECT "publicKey","seq" FROM "Account" ORDER BY "publicKey"`],
    ]);
    for (const c of [ui, ui2, ui3, daemon]) c.close();
    await mock.close();
}
