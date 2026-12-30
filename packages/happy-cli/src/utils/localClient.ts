/**
 * Whether a request to one of our 127.0.0.1 servers comes from a program on
 * this machine rather than from a web page open in its browser. A page can
 * reach these ports too, but its requests carry an `Origin`, or the name of
 * the site it was loaded from as `Host` (DNS rebinding).
 */

import type { IncomingMessage } from 'node:http';

export function isLocalClient(req: IncomingMessage): boolean {
    return req.headers.origin === undefined && req.headers.host === `127.0.0.1:${req.socket.localPort}`;
}
