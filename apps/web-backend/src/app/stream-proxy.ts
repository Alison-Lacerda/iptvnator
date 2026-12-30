import type { IncomingMessage } from 'node:http';
import { pipeline } from 'node:stream';
import express, {
    type Express,
    type Request,
    type RequestHandler,
    type Response,
} from 'express';
import { limitConcurrentStreams, streamRateLimit } from './stream-admission';
import { logProviderRequestFailure } from './provider-error';
import {
    isPublicAddress,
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

export {
    StreamTargetRegistry,
    type StreamProxyHeaders,
} from './stream-target-registry';

const HEADER_TIMEOUT_MS = 20_000;
const STREAM_OPEN_DEADLINE_MS = 30_000;
const HLS_BODY_DEADLINE_MS = 20_000;
const UPSTREAM_IDLE_TIMEOUT_MS = 60_000;
const MAX_HLS_MANIFEST_BYTES = 512 * 1024;
const ACTIVE_CONTENT_TYPE =
    /^(?:text\/(?:html|xml|css)|application\/(?:xhtml\+xml|xml)|image\/svg\+xml|(?:text|application)\/(?:x-)?(?:javascript|ecmascript))(?:\s*;|$)/i;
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

    const admitRequest = limitConcurrentStreams();
    const prepareResponse: RequestHandler = (_req, res, next) => {
        applySecurityHeaders(res);
        next();
    };
    const registrationLimit = streamRateLimit(120);
    const playbackLimit = streamRateLimit(1800);

    app.options('/stream-targets', options.corsMiddleware);
    app.post(
        '/stream-targets',
        options.corsMiddleware,
        prepareResponse,
        registrationLimit,
        express.json({ limit: '16kb' }),
        admitRequest,
        async (req, res) => {
            const parsed = parseStreamTargetRequestBody(req.body);
            if (!parsed) {
                res.status(400).json({ message: 'Missing url', status: 400 });
                return;
            }

            const validation = await validateProviderUrl(
                parsed.url,
                options.policy,
                AbortSignal.timeout(STREAM_OPEN_DEADLINE_MS)
            );
            if ('message' in validation) {
                res.status(validation.status).json(
                    providerUrlErrorBody(validation)
                );
                return;
            }

            const streamId = streamTargets.register(
                validation.url,
                parsed.headers,
                options.policy.allowPrivateNetworkTargets &&
                    validation.addresses.every(
                        (address) => !isPublicAddress(address)
                    )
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
                policy: {
                    ...options.policy,
                    allowPrivateNetworkTargets:
                        entry.allowPrivateNetworkTargets,
                },
                signal: AbortSignal.any([
                    controller.signal,
                    AbortSignal.timeout(STREAM_OPEN_DEADLINE_MS),
                ]),
                headerTimeoutMs,
            });

            if (controller.signal.aborted || res.destroyed) {
                opened.destroy();
                return;
            }

            const upstreamStatus = opened.response.statusCode ?? 502;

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
                    rootId: entry.rootId,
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

    const paths = ['/stream/:streamId', '/stream/:streamId/:filename'];
    app.options(paths, options.corsMiddleware);
    app.get(
        paths,
        options.corsMiddleware,
        prepareResponse,
        playbackLimit,
        admitRequest,
        handleStream
    );

    return streamTargets;
}

async function respondPossibleHlsStream(options: {
    readonly req: Request;
    readonly res: Response;
    readonly opened: OpenedUpstreamStream;
    readonly upstreamStatus: number;
    readonly rootId: string;
    readonly originUrl: URL;
    readonly originHeaders: StreamProxyHeaders;
    readonly streamTargets: StreamTargetRegistry;
    readonly signal: AbortSignal;
}): Promise<void> {
    const { req, res, opened, upstreamStatus } = options;
    const signal = AbortSignal.any([
        options.signal,
        AbortSignal.timeout(HLS_BODY_DEADLINE_MS),
    ]);
    const sniffed = await peekStreamPrefix(
        opened.response,
        HLS_SNIFF_MIN_BYTES,
        signal
    );
    signal.throwIfAborted();
    if (res.destroyed) {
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
        signal.throwIfAborted();
        if (res.destroyed) return;
        if (
            manifestBytes === null ||
            manifestBytes.byteLength > MAX_HLS_MANIFEST_BYTES
        ) {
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
            rootId: options.rootId,
            originUrl: options.originUrl,
            originHeaders: options.originHeaders,
            allowPrivateNetworkTargets: opened.allowPrivateNetworkTargets,
            relativePrefix,
            streamTargets: options.streamTargets,
        });
        if (rewritten === null) {
            res.status(502).json({
                message:
                    'HLS manifest contains too many or unsupported media references',
                status: 502,
            });
            return;
        }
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
    opened.response.setTimeout(UPSTREAM_IDLE_TIMEOUT_MS, () => {
        opened.response.destroy(new Error('Upstream media stream stalled'));
    });
    pipeline(opened.response, res, () => opened.destroy());
}

function applySecurityHeaders(res: Response): void {
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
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
            res.set(
                header,
                header === 'content-type' && ACTIVE_CONTENT_TYPE.test(value)
                    ? 'application/octet-stream'
                    : value
            );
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
    // Node omits User-Agent. Keep the media client's identity when the
    // playlist has no override, without forwarding cookies or page headers.
    const userAgent =
        saved.userAgent ?? sanitizeHeaderValue(req.get('user-agent'), 1024);
    if (userAgent) headers['User-Agent'] = userAgent;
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
