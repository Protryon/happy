// Dependency-free server for the exported Expo single-page app. Keep the
// relay address in the HTML so one build can serve different deployments.
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createGzip } from 'node:zlib';

const dist = fileURLToPath(new URL('../dist', import.meta.url));
const mime = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.json': 'application/json', '.wasm': 'application/wasm', '.png': 'image/png', '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.ttf': 'font/ttf', '.woff2': 'font/woff2',
};

function configuredHtml(html, relay) {
    if (!relay) return html;
    const url = new URL(relay);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash) {
        throw new Error('HAPPY_SERVER_URL must be an HTTP(S) origin');
    }
    return html.replace('<head>', `<head><meta name="happy-server-url" content="${url.origin}">`);
}

export async function createPortalServer({ root = dist, relay } = {}) {
    const index = Buffer.from(configuredHtml(await readFile(resolve(root, 'index.html'), 'utf8'), relay));
    return createServer(async (req, res) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Frame-Options', 'DENY');
        if (!['GET', 'HEAD'].includes(req.method)) return res.writeHead(405, { Allow: 'GET, HEAD' }).end();
        try {
            const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
            const file = resolve(root, '.' + path);
            if (path === '/' || path === '/index.html' || (!path.startsWith('/_expo/') &&
                !path.startsWith('/assets/') && req.headers.accept?.includes('text/html'))) {
                res.writeHead(200, { 'Content-Type': mime['.html'], 'Cache-Control': 'no-store' });
                return res.end(index);
            }
            if (!file.startsWith(resolve(root) + sep) || !(await stat(file)).isFile()) return res.writeHead(404).end();
            const ext = extname(file);
            res.setHeader('Content-Type', mime[ext] ?? 'application/octet-stream');
            res.setHeader('Cache-Control', path.startsWith('/_expo/static/') ? 'public, max-age=31536000, immutable' : 'no-cache');
            res.setHeader('Vary', 'Accept-Encoding');
            const gzip = ['.js', '.css', '.wasm', '.json'].includes(ext) && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '');
            if (gzip) res.setHeader('Content-Encoding', 'gzip');
            if (req.method === 'HEAD') return res.end();
            await pipeline(createReadStream(file), ...(gzip ? [createGzip({ level: 3 })] : []), res);
        } catch {
            if (!res.headersSent) res.writeHead(404);
            res.end();
        }
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const port = Number(process.env.PORT || '8080');
    const host = process.env.HOST || '127.0.0.1';
    const server = await createPortalServer({ relay: process.env.HAPPY_SERVER_URL });
    server.listen(port, host, () => console.log(`Happy web listening at http://${host}:${server.address().port}`));
}
