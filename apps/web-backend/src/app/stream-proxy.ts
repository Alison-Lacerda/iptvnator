import type { IncomingMessage } from 'node:http';
import express, {
    type Express,
    type Request,
    type RequestHandler,
    type Response,
} from 'express';
import { logProviderRequestFailure } from './provider-error';
import {
    type ProviderUrlPolicy,
    providerUrlErrorBody,
    validateProviderUrl,
} from './provider-url-policy';
import {
    extractSafeMediaFilename,
    parseStreamTargetRequestBody,
    rewriteHlsManifest,
    sanitizeHeaderValue,
    type StreamProxyHeaders,
    StreamTargetRegistry,
} from './stream-target-registry';
import {
    isStreamPolicyError,
    type OpenedUpstreamStream,
    openValidatedStream,
    peekStreamPrefix,
    readFirstHeader,
    readRemainingBytes,
} from './stream-upstream-client';

export { StreamTargetRegistry, type StreamProxyHeaders } from './stream-target-registry';

const HEADER_TIMEOUT_MS = 20_000;
const MAX_HLS_MANIFEST_BYTES = 2 * 1024 * 1024;
const HLS_SNIFF_MIN_BYTES = 16;
const MAX_RANGE_HEADER_LENGTH = 256;

const FORWARDED_RESPONSE_HEADERS = [
    'content-type',
    'content-length',
    'content-range',
    'accept-ranges',
    'etag',
    'last-modified',
] as const;

export interface MountStreamProxyOptions {
    readonly corsMiddleware: RequestHandler;
    readonly policy: ProviderUrlPolicy;
    readonly streamTargets?: StreamTargetRegistry;
    readonly headerTimeoutMs?: number;
}

export function mountStreamProxy(
    app: Express,
    options: MountStreamProxyOptions
): StreamTargetRegistry {
    const streamTargets = options.streamTargets ?? new StreamTargetRegistry();
    const headerTimeoutMs = options.headerTimeoutMs ?? HEADER_TIMEOUT_MS;

    app.options('/stream-targets', options.corsMiddleware);
    app.post(
        '/stream-targets',
        options.corsMiddleware,
        express.json({ limit: '16kb' }),
        async (req, res) => {
            const parsed = parseStreamTargetRequestBody(req.body);
            if (!parsed) {
                res.status(400).json({ message: 'Missing url', status: 400 });
                return;
            }

            const validation = await validateProviderUrl(
                parsed.url,
                options.policy
            );
            if ('message' in validation) {
                res.status(validation.status).json(
                    providerUrlErrorBody(validation)
                );
                return;
            }

            const streamId = streamTargets.register(
                validation.url,
                parsed.headers
            );
            const filename = extractSafeMediaFilename(validation.url);
            res.json({
                streamId,
                path: `/stream/${streamId}/${filename}`,
            });
        }
    );

    const handleStream = async (req: Request, res: Response): Promise<void> => {
        const streamId = readRouteParam(req.params['streamId']);
        const entry = streamId ? streamTargets.get(streamId) : undefined;
        if (!entry) {
            res.status(404).json({
                message: 'Stream target not found',
                status: 404,
            });
            return;
        }

        const method = req.method === 'HEAD' ? 'HEAD' : 'GET';
        const requestHeaders = buildUpstreamRequestHeaders(req, entry.headers);
        const controller = new AbortController();
        const abortOnClose = (): void => {
            if (!res.writableEnded) {
                controller.abort();
            }
        };
        res.once('close', abortOnClose);

        let opened: OpenedUpstreamStream | undefined;
        try {
            opened = await openValidatedStream({
                initialUrl: entry.url,
                method,
                headers: requestHeaders,
                policy: options.policy,
                signal: controller.signal,
                headerTimeoutMs,
            });

            if (controller.signal.aborted || res.destroyed) {
                opened.destroy();
                return;
            }

            const upstreamStatus = opened.response.statusCode ?? 502;
            applySecurityHeaders(res);

            if (upstreamStatus >= 400) {
                opened.destroy();
                res.status(upstreamStatus).json({
                    message:
                        opened.response.statusMessage ||
                        'Upstream stream returned an error',
                    status: upstreamStatus,
                });
                return;
            }

            if (method === 'HEAD') {
                forwardSafeHeaders(opened.response, res);
                res.status(upstreamStatus).end();
                opened.destroy();
                return;
            }

            const contentType = readFirstHeader(
                opened.response.headers['content-type']
            );
            const maybeHls =
                upstreamStatus >= 200 &&
                upstreamStatus < 300 &&
                isCandidateHlsResponse(contentType, opened.finalUrl);

            if (maybeHls) {
                await respondPossibleHlsStream({
                    req,
                    res,
                    opened,
                    upstreamStatus,
                    originUrl: entry.url,
                    originHeaders: entry.headers,
                    streamTargets,
                    signal: controller.signal,
                });
                return;
            }

            forwardSafeHeaders(opened.response, res);
            res.status(upstreamStatus);
            pipeUpstreamToResponse(opened, res);
        } catch (error) {
            opened?.destroy();
            if (controller.signal.aborted || res.destroyed) {
                return;
            }
            if (isStreamPolicyError(error)) {
                res.status(error.policyError.status).json(
                    providerUrlErrorBody(error.policyError)
                );
                return;
            }
            logProviderRequestFailure({
                error,
                route: '/stream',
                url: entry.url,
            });
            if (!res.headersSent) {
                res.status(502).json({
                    message: 'Could not reach upstream media stream',
                    status: 502,
                });
            } else if (!res.writableEnded) {
                res.end();
            }
        } finally {
            res.off('close', abortOnClose);
        }
    };

    app.options('/stream/:streamId', options.corsMiddleware);
    app.options('/stream/:streamId/:filename', options.corsMiddleware);
    app.get('/stream/:streamId', options.corsMiddleware, handleStream);
    app.get('/stream/:streamId/:filename', options.corsMiddleware, handleStream);
    app.head('/stream/:streamId', options.corsMiddleware, handleStream);
    app.head('/stream/:streamId/:filename', options.corsMiddleware, handleStream);

    return streamTargets;
}

async function respondPossibleHlsStream(options: {
    readonly req: Request;
    readonly res: Response;
    readonly opened: OpenedUpstreamStream;
    readonly upstreamStatus: number;
    readonly originUrl: URL;
    readonly originHeaders: StreamProxyHeaders;
    readonly streamTargets: StreamTargetRegistry;
    readonly signal: AbortSignal;
}): Promise<void> {
    const { req, res, opened, upstreamStatus, signal } = options;
    const sniffed = await peekStreamPrefix(
        opened.response,
        HLS_SNIFF_MIN_BYTES,
        signal
    );
    if (signal.aborted || res.destroyed) {
        opened.destroy();
        return;
    }

    if (looksLikeHlsManifest(sniffed.prefix)) {
        const manifestBytes = sniffed.ended
            ? sniffed.prefix
            : await readRemainingBytes(
                  opened.response,
                  sniffed.prefix,
                  MAX_HLS_MANIFEST_BYTES,
                  signal
              );
        opened.destroy();
        if (signal.aborted || res.destroyed) {
            return;
        }
        if (manifestBytes === null) {
            res.status(502).json({
                message: 'HLS manifest exceeded maximum allowed size',
                status: 502,
            });
            return;
        }
        const relativePrefix =
            readRouteParam(req.params['filename']) !== null ? '..' : '.';
        const rewritten = rewriteHlsManifest({
            manifest: manifestBytes.toString('utf8'),
            baseUrl: opened.finalUrl,
            originUrl: options.originUrl,
            originHeaders: options.originHeaders,
            relativePrefix,
            streamTargets: options.streamTargets,
        });
        const payload = Buffer.from(rewritten, 'utf8');
        res.status(200)
            .set('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8')
            .set('Content-Length', String(payload.byteLength))
            .send(payload);
        return;
    }

    forwardSafeHeaders(opened.response, res);
    res.status(upstreamStatus);
    if (sniffed.prefix.byteLength > 0) {
        res.write(sniffed.prefix);
    }
    if (sniffed.ended) {
        res.end();
        opened.destroy();
        return;
    }
    pipeUpstreamToResponse(opened, res);
}

function pipeUpstreamToResponse(
    opened: OpenedUpstreamStream,
    res: Response
): void {
    const cleanup = (): void => {
        opened.destroy();
    };
    res.once('close', cleanup);
    res.once('finish', cleanup);
    opened.response.once('error', () => {
        cleanup();
        if (!res.writableEnded) {
            res.end();
        }
    });
    opened.response.pipe(res);
}

function applySecurityHeaders(res: Response): void {
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Security-Policy', "sandbox; default-src 'none'");
    res.set(
        'Access-Control-Expose-Headers',
        'Accept-Ranges, Content-Length, Content-Range, Content-Type'
    );
}

function forwardSafeHeaders(upstream: IncomingMessage, res: Response): void {
    for (const header of FORWARDED_RESPONSE_HEADERS) {
        const value = readFirstHeader(upstream.headers[header]);
        if (value !== undefined) {
            res.set(header, value);
        }
    }
}

function isCandidateHlsResponse(
    contentType: string | undefined,
    url: URL
): boolean {
    const lowerType = (contentType ?? '').toLowerCase();
    if (
        lowerType.includes('mpegurl') ||
        lowerType.includes('application/x-mpegurl') ||
        lowerType.includes('vnd.apple.mpegurl')
    ) {
        return true;
    }
    const lowerPath = url.pathname.toLowerCase();
    if (!lowerPath.endsWith('.m3u8') && !lowerPath.endsWith('.m3u')) {
        return false;
    }
    return !lowerType.startsWith('video/') && !lowerType.startsWith('audio/');
}

function looksLikeHlsManifest(prefix: Buffer): boolean {
    let text = prefix.toString('utf8');
    if (text.startsWith('\uFEFF')) {
        text = text.slice(1);
    }
    return text.trimStart().startsWith('#EXTM3U');
}

function buildUpstreamRequestHeaders(
    req: Request,
    saved: StreamProxyHeaders
): Record<string, string> {
    const headers: Record<string, string> = {};
    if (saved.userAgent) headers['User-Agent'] = saved.userAgent;
    if (saved.referer) headers['Referer'] = saved.referer;
    if (saved.origin) headers['Origin'] = saved.origin;

    const range = sanitizeHeaderValue(
        req.get('range'),
        MAX_RANGE_HEADER_LENGTH
    );
    if (range) headers['Range'] = range;

    const ifRange = sanitizeHeaderValue(
        req.get('if-range'),
        MAX_RANGE_HEADER_LENGTH
    );
    if (ifRange) headers['If-Range'] = ifRange;

    return headers;
}

function readRouteParam(value: string | string[] | undefined): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null;
}
