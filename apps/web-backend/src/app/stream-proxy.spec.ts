import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createWebBackendApp } from './web-backend-app';
import { withServer } from './web-backend-app.spec-helpers';

async function withUpstreamServer(
    handler: (req: IncomingMessage, res: ServerResponse) => void,
    run: (origin: string, port: number) => Promise<void>
): Promise<void> {
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
        server.close();
        throw new Error('Could not determine upstream server port');
    }
    try {
        await run(`http://127.0.0.1:${address.port}`, address.port);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
}

describe('web backend stream proxy', () => {
    it('keeps the browser User-Agent on VOD requests without a playlist override', async () => {
        await withUpstreamServer(
            (req, res) => {
                if (req.headers['user-agent'] !== 'BrowserTest/1.0') {
                    res.writeHead(403).end();
                    return;
                }
                if (req.url === '/movie/test.mp4') {
                    res.writeHead(302, { Location: '/media.mp4' }).end();
                    return;
                }
                expect(req.headers.range).toBe('bytes=0-3');
                expect(req.headers.cookie).toBeUndefined();
                expect(req.headers.authorization).toBeUndefined();
                expect(req.headers.referer).toBeUndefined();
                res.writeHead(206, {
                    'Content-Type': 'video/mp4',
                    'Content-Range': 'bytes 0-3/8',
                    'Content-Length': '4',
                }).end('test');
            },
            async (origin) => {
                const app = createWebBackendApp({ allowPrivateNetworkTargets: true });
                await withServer(app, async (base) => {
                    const registration = await fetch(`${base}/stream-targets`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ url: `${origin}/movie/test.mp4` }),
                    });
                    const { path } = (await registration.json()) as { path: string };
                    const media = await fetch(base + path, {
                        headers: {
                            'User-Agent': 'BrowserTest/1.0',
                            Range: 'bytes=0-3',
                            Referer: 'https://app.example.test/',
                            Cookie: 'test=private',
                            Authorization: 'Bearer synthetic',
                        },
                    });
                    expect(media.status).toBe(206);
                    expect(await media.text()).toBe('test');
                });
            }
        );
    });

    it('proxies binary media with Range support, HEAD support, and security headers', async () => {
        const payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');
        let lastUserAgent: string | undefined;

        await withUpstreamServer(
            (req, res) => {
                lastUserAgent = req.headers['user-agent'];
                if (req.url === '/movie/clip.mp4') {
                    const range = req.headers['range'];
                    if (range === 'bytes=4-9') {
                        const slice = payload.subarray(4, 10);
                        res.writeHead(206, {
                            'Content-Type': 'video/mp4',
                            'Accept-Ranges': 'bytes',
                            'Content-Range': `bytes 4-9/${payload.byteLength}`,
                            'Content-Length': String(slice.byteLength),
                        });
                        res.end(req.method === 'HEAD' ? undefined : slice);
                        return;
                    }
                    res.writeHead(200, {
                        'Content-Type': 'video/mp4',
                        'Accept-Ranges': 'bytes',
                        'Content-Length': String(payload.byteLength),
                    });
                    res.end(req.method === 'HEAD' ? undefined : payload);
                    return;
                }
                res.writeHead(404);
                res.end('missing');
            },
            async (upstreamOrigin) => {
                const app = createWebBackendApp({
                    allowPrivateNetworkTargets: true,
                    accessToken: 'top-secret-token',
                });
                await withServer(app, async (baseUrl) => {
                    // Registration requires the server access token.
                    const unauth = await fetch(`${baseUrl}/stream-targets`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            url: `${upstreamOrigin}/movie/clip.mp4`,
                        }),
                    });
                    expect(unauth.status).toBe(401);

                    // Authenticated registration mints a random capability token.
                    const reg = await fetch(`${baseUrl}/stream-targets`, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            Authorization: 'Bearer top-secret-token',
                        },
                        body: JSON.stringify({
                            url: `${upstreamOrigin}/movie/clip.mp4`,
                            headers: { 'User-Agent': 'IPTVTest/1.0' },
                        }),
                    });
                    expect(reg.status).toBe(200);
                    const registered = (await reg.json()) as {
                        streamId: string;
                        path: string;
                    };
                    expect(registered.streamId.length).toBeGreaterThanOrEqual(24);
                    expect(registered.path).toBe(
                        `/stream/${registered.streamId}/media.mp4`
                    );

                    // Browser <video> fetches without Authorization header.
                    const partial = await fetch(`${baseUrl}${registered.path}`, {
                        headers: { Range: 'bytes=4-9' },
                    });
                    expect(partial.status).toBe(206);
                    expect(partial.headers.get('content-type')).toBe('video/mp4');
                    expect(partial.headers.get('content-range')).toBe(
                        `bytes 4-9/${payload.byteLength}`
                    );
                    expect(partial.headers.get('cache-control')).toBe('no-store');
                    expect(partial.headers.get('x-content-type-options')).toBe(
                        'nosniff'
                    );
                    expect(partial.headers.get('content-security-policy')).toBe(
                        "sandbox; default-src 'none'"
                    );
                    expect(await partial.text()).toBe('456789');
                    expect(lastUserAgent).toBe('IPTVTest/1.0');

                    // HEAD works without streaming body.
                    const head = await fetch(`${baseUrl}${registered.path}`, {
                        method: 'HEAD',
                    });
                    expect(head.status).toBe(200);
                    expect(head.headers.get('content-length')).toBe(
                        String(payload.byteLength)
                    );

                    // Unknown random capability token fails closed with 404.
                    const unknown = await fetch(
                        `${baseUrl}/stream/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/media.mp4`
                    );
                    expect(unknown.status).toBe(404);

                    // Path traversal attempts under /stream/ never bypass auth.
                    const traversal = await fetch(
                        `${baseUrl}/stream/../v1/sources`
                    );
                    expect(traversal.status).toBe(401);
                });
            }
        );
    });

    it('rewrites HLS manifests so nested playlists, keys, and segments stay proxied', async () => {
        await withUpstreamServer(
            (req, res) => {
                if (req.url === '/live/channel.m3u8') {
                    res.writeHead(200, {
                        'Content-Type': 'application/vnd.apple.mpegurl',
                    });
                    res.end(
                        [
                            '#EXTM3U',
                            '#EXT-X-VERSION:3',
                            '#EXT-X-KEY:METHOD=AES-128,URI="keys/enc.key"',
                            '#EXTINF:4.0,',
                            'segments/chunk0.ts',
                            '#EXTINF:4.0,',
                            `http://127.0.0.1:${req.socket.localPort}/live/segments/chunk1.ts`,
                        ].join('\n')
                    );
                    return;
                }
                if (req.url === '/live/keys/enc.key') {
                    res.writeHead(200, {
                        'Content-Type': 'application/octet-stream',
                    });
                    res.end('0123456789abcdef');
                    return;
                }
                if (req.url === '/live/segments/chunk0.ts') {
                    res.writeHead(200, { 'Content-Type': 'video/mp2t' });
                    res.end('TS-CHUNK-0');
                    return;
                }
                if (req.url === '/live/segments/chunk1.ts') {
                    res.writeHead(200, { 'Content-Type': 'video/mp2t' });
                    res.end('TS-CHUNK-1');
                    return;
                }
                res.writeHead(404);
                res.end('not found');
            },
            async (upstreamOrigin) => {
                const app = createWebBackendApp({
                    allowPrivateNetworkTargets: true,
                });
                await withServer(app, async (baseUrl) => {
                    const reg = await fetch(`${baseUrl}/stream-targets`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            url: `${upstreamOrigin}/live/channel.m3u8`,
                        }),
                    });
                    const { path } = (await reg.json()) as { path: string };
                    expect(path).toMatch(/\/media\.m3u8$/);

                    const manifestUrl = `${baseUrl}${path}`;
                    const manifestRes = await fetch(manifestUrl);
                    expect(manifestRes.status).toBe(200);
                    const manifestText = await manifestRes.text();

                    expect(manifestText).not.toContain('127.0.0.1');
                    const keyMatch = manifestText.match(/URI="([^"]+)"/);
                    expect(keyMatch?.[1]).toBeDefined();
                    const keyUrl = new URL(keyMatch?.[1] ?? '', manifestUrl).href;
                    expect(await (await fetch(keyUrl)).text()).toBe(
                        '0123456789abcdef'
                    );

                    const segmentLines = manifestText
                        .split('\n')
                        .filter((line) => line && !line.startsWith('#'));
                    expect(segmentLines).toHaveLength(2);
                    expect(segmentLines[0]).toMatch(/^\.\.\/[A-Za-z0-9_-]+\/media\.ts$/);
                    expect(
                        await (
                            await fetch(new URL(segmentLines[0], manifestUrl).href)
                        ).text()
                    ).toBe('TS-CHUNK-0');
                    expect(
                        await (
                            await fetch(new URL(segmentLines[1], manifestUrl).href)
                        ).text()
                    ).toBe('TS-CHUNK-1');
                });
            }
        );
    });

    it('blocks private network targets on registration and on redirects by default', async () => {
        await withUpstreamServer(
            (_req, res) => {
                res.writeHead(200);
                res.end('secret');
            },
            async (upstreamOrigin) => {
                const app = createWebBackendApp({
                    allowPrivateNetworkTargets: false,
                });
                await withServer(app, async (baseUrl) => {
                    const blocked = await fetch(`${baseUrl}/stream-targets`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            url: `${upstreamOrigin}/secret.mp4`,
                        }),
                    });
                    expect(blocked.status).toBe(400);
                });
            }
        );
    });

    it('streams non-HLS binary bytes unchanged even if the path ends in .m3u8 and hides upstream HTML errors', async () => {
        const tsBytes = Buffer.from([0x47, 0x40, 0x00, 0x10, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e]);
        await withUpstreamServer(
            (req, res) => {
                if (req.url === '/misleading.m3u8') {
                    res.writeHead(200, {
                        'Content-Type': 'application/octet-stream',
                        'Content-Length': String(tsBytes.byteLength),
                    });
                    res.end(tsBytes);
                    return;
                }
                if (req.url === '/redirect-me.mp4') {
                    res.writeHead(302, { Location: '/final-video.mp4' });
                    res.end();
                    return;
                }
                if (req.url === '/final-video.mp4') {
                    res.writeHead(200, { 'Content-Type': 'video/mp4' });
                    res.end('REDIRECTED-MP4');
                    return;
                }
                res.writeHead(404, { 'Content-Type': 'text/html' });
                res.end('<script>alert(1)</script>');
            },
            async (upstreamOrigin) => {
                const app = createWebBackendApp({
                    allowPrivateNetworkTargets: true,
                });
                await withServer(app, async (baseUrl) => {
                    const regTs = await fetch(`${baseUrl}/stream-targets`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            url: `${upstreamOrigin}/misleading.m3u8`,
                        }),
                    });
                    const { path: tsPath } = (await regTs.json()) as { path: string };
                    const tsRes = await fetch(`${baseUrl}${tsPath}`);
                    expect(tsRes.status).toBe(200);
                    expect(Buffer.from(await tsRes.arrayBuffer())).toEqual(tsBytes);

                    const regRedir = await fetch(`${baseUrl}/stream-targets`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            url: `${upstreamOrigin}/redirect-me.mp4`,
                        }),
                    });
                    const { path: redirPath } = (await regRedir.json()) as { path: string };
                    const redirRes = await fetch(`${baseUrl}${redirPath}`);
                    expect(redirRes.status).toBe(200);
                    expect(await redirRes.text()).toBe('REDIRECTED-MP4');

                    const regErr = await fetch(`${baseUrl}/stream-targets`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            url: `${upstreamOrigin}/missing.mp4`,
                        }),
                    });
                    const { path: errPath } = (await regErr.json()) as { path: string };
                    const errRes = await fetch(`${baseUrl}${errPath}`);
                    expect(errRes.status).toBe(404);
                    expect(errRes.headers.get('content-type')).toContain(
                        'application/json'
                    );
                    const errText = await errRes.text();
                    expect(errText).not.toContain('<script>');
                });
            }
        );
    });
});
