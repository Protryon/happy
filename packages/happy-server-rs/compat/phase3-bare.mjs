import { login } from './phase2.mjs';

export async function scenario(t) {
    const H = { authorization: 'Bearer ' + (await login(t, 1)) };
    await t.req('github params unconfigured', 'GET', '/v1/connect/github/params', { headers: H });
    await t.req('github callback unconfigured', 'GET', '/v1/connect/github/callback?code=c&state=s');
    await t.req('github disconnect unconnected', 'DELETE', '/v1/connect/github', { headers: H });
}
