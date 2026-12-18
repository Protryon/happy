// connectRoutes (GitHub OAuth, vendor tokens) against the third-party mock.
// Run from phase3 with phase3.env.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(fileURLToPath(new URL('../../happy-server/package.json', import.meta.url)));
const sharp = require('sharp');
const MOCK = process.env.COMPAT_MOCK || 'http://127.0.0.1:3299';

async function image(w, h, { alpha = false, format = 'png' } = {}) {
    const px = Buffer.alloc(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        px[i] = (x * 255 / w) | 0;
        px[i + 1] = (y * 255 / h) | 0;
        px[i + 2] = ((x * y) % 255) | 0;
        px[i + 3] = alpha ? ((x + y) * 255 / (w + h)) | 0 : 255;
    }
    const img = sharp(px, { raw: { width: w, height: h, channels: 4 } });
    return format === 'png' ? img.png().toBuffer() : img.jpeg({ quality: 90 }).toBuffer();
}

const profile = (id, login, name, avatar, extra = {}) => ({
    login, id, node_id: 'MDQ6VXNlcjE=', avatar_url: `${MOCK}/avatar/${avatar}`, gravatar_id: '', type: 'User', site_admin: false,
    name, company: null, blog: '', location: null, email: null, hireable: null, bio: 'bio', twitter_username: null,
    public_repos: 2, public_gists: 0, followers: 1, following: 0, created_at: '2020-01-01T00:00:00Z', updated_at: '2024-01-01T00:00:00Z',
    plan: { name: 'free', space: 976562499, collaborators: 0, private_repos: 10000 }, ...extra,
});

export async function routes(mock) {
    const avatars = {
        'a.png': await image(100, 100),
        'b.jpg': await image(640, 480, { format: 'jpeg' }),
        'c.png': await image(37, 80, { alpha: true }),
        'd.png': await image(120, 90),
        'x.gif': Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'),
    };
    for (const [name, data] of Object.entries(avatars)) {
        mock.route(`/avatar/${name}`, () => ({ raw: data, type: name.endsWith('jpg') ? 'image/jpeg' : name.endsWith('gif') ? 'image/gif' : 'image/png' }));
    }
    mock.route('/github.com/login/oauth/access_token', ({ body }) => {
        switch (body.code) {
            case 'err': return { json: { error: 'bad_verification_code', error_description: 'The code passed is incorrect or expired.' } };
            case 'errarr': return { json: { error: ['a b', 'c/d', null] } };
            case 'errobj': return { json: { error: { toString: 1 } } };
            case 'badjson': return { raw: '<html>' };
            case 'null': return { raw: 'null' };
            case 'noaccess': return { json: { scope: '' } };
            default: return { json: { access_token: 'gho_' + body.code, token_type: 'bearer', scope: 'read:user' } };
        }
    });
    const users = {
        'user-a': profile(101, 'octo-a', '  Octo  Cat\tSmith ', 'a.png', { 42: 'answer' }),
        'user-b': profile(102, 'octo-b', null, 'b.jpg'),
        'user-gif': profile(104, 'octo-gif', 'Gif', 'x.gif'),
        'user-same': profile(105, 'octo-b', 'Same Login', 'd.png'),
        'user-nologin': (({ login, ...p }) => p)(profile(106, 'x', 'Ünïcode  Ñame', 'c.png')),
        'user-noid': { login: 'no-id' },
    };
    mock.route('/api.github.com/user', ({ headers }) => {
        const key = (headers.authorization || '').replace(/^Bearer gho_/, '');
        if (key === 'user-404') return { status: 404, json: { message: 'Not Found' } };
        if (key === 'user-badjson') return { raw: 'nope' };
        if (users[key]) return { json: users[key] };
        return { status: 401, json: { message: 'Requires authentication' } };
    });
}

export async function github(t, sql, H, H2, H3, other, r) {
    const stateFor = async (H, label = 'github params') => {
        const res = await t.req(label, 'GET', '/v1/connect/github/params', { headers: H });
        return new URL(res.url).searchParams.get('state');
    };
    const cb = (name, code, state) => r(name, 'GET', `/v1/connect/github/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`);

    await t.req('github params no auth', 'GET', '/v1/connect/github/params');
    const s1 = await stateFor(H);
    await t.req('github callback missing code', 'GET', `/v1/connect/github/callback?state=${s1}`);
    await t.req('github callback repeated code', 'GET', `/v1/connect/github/callback?code=a&code=b&state=${s1}`);
    await cb('github callback bad state', 'user-a', 'nope');
    await cb('github callback session token as state', 'user-a', H.authorization.slice(7));
    await cb('github callback token error', 'err', s1);
    await cb('github callback token error array', 'errarr', s1);
    await cb('github callback token error object', 'errobj', s1);
    await cb('github callback token bad json', 'badjson', s1);
    await cb('github callback token null', 'null', s1);
    await cb('github callback no access token', 'noaccess', s1);
    await cb('github callback user 404', 'user-404', s1);
    await cb('github callback user bad json', 'user-badjson', s1);
    await cb('github callback user without id', 'user-noid', s1);

    // A state minted by the other server: the token formats must agree.
    const foreign = await (await fetch(other + '/v1/connect/github/params', { headers: H })).json();
    await cb('github callback connect (state from other server)', 'user-a', new URL(foreign.url).searchParams.get('state'));
    await t.req('profile after connect', 'GET', '/v1/account/profile', { headers: H });
    await cb('github callback same account again', 'user-a', s1);
    const s2 = await stateFor(H2, 'github params user2');
    await cb('github callback gif avatar', 'user-gif', s2);
    await cb('github callback jpeg avatar', 'user-b', s2);
    const s3 = await stateFor(H3, 'github params user3');
    await cb('github callback takes over account', 'user-a', s3);
    await t.req('profile user1 after takeover', 'GET', '/v1/account/profile', { headers: H });
    await t.req('profile user3 after takeover', 'GET', '/v1/account/profile', { headers: H3 });
    await cb('github callback username taken', 'user-same', s1);
    await cb('github callback without login', 'user-nologin', s1);
    await t.req('profile after nologin', 'GET', '/v1/account/profile', { headers: H });

    await r('github disconnect', 'DELETE', '/v1/connect/github', { headers: H2 });
    await r('github disconnect again', 'DELETE', '/v1/connect/github', { headers: H2 });
    await t.req('github disconnect no auth', 'DELETE', '/v1/connect/github');
    await t.req('profile after disconnect', 'GET', '/v1/account/profile', { headers: H2 });
}

export async function vendors(t, H, H2) {
    await t.req('vendor register bad vendor', 'POST', '/v1/connect/github/register', { headers: H, body: { token: 'x' } });
    await t.req('vendor register missing token', 'POST', '/v1/connect/openai/register', { headers: H, body: {} });
    await t.req('vendor register both invalid', 'POST', '/v1/connect/nope/register', { headers: H, body: {} });
    await t.req('vendor register no auth', 'POST', '/v1/connect/openai/register', { body: { token: 'x' } });
    await t.req('vendor token missing', 'GET', '/v1/connect/openai/token', { headers: H });
    await t.req('vendor register openai', 'POST', '/v1/connect/openai/register', { headers: H, body: { token: 'sk-openai-1' } });
    await t.req('vendor register anthropic', 'POST', '/v1/connect/anthropic/register', { headers: H, body: { token: 'sk-ant-é ✓' } });
    await t.req('vendor register empty', 'POST', '/v1/connect/gemini/register', { headers: H, body: { token: '' } });
    await t.req('vendor token', 'GET', '/v1/connect/anthropic/token', { headers: H });
    await t.req('vendor token other user', 'GET', '/v1/connect/anthropic/token', { headers: H2 });
    await t.req('vendor token github', 'GET', '/v1/connect/github/token', { headers: H });
    await t.req('vendor register openai again', 'POST', '/v1/connect/openai/register', { headers: H, body: { token: 'sk-openai-2' } });
    await t.req('vendor delete', 'DELETE', '/v1/connect/openai', { headers: H });
    await t.req('vendor delete again', 'DELETE', '/v1/connect/openai', { headers: H });
    await t.req('vendor delete with json body', 'DELETE', '/v1/connect/gemini', { headers: { ...H, 'content-type': 'application/json' }, raw: '' });
}
