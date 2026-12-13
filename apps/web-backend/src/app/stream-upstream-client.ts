import {
    Agent as HttpAgent,
    type ClientRequest,
    type IncomingMessage,
    request as httpRequest,
} from 'node:http';
import {
    Agent as HttpsAgent,
    type AgentOptions,
    request as httpsRequest,
} from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import {
    isPublicAddress,
    type ProviderUrlError,
    type ProviderUrlPolicy,
    validateProviderUrl,
} from './provider-url-policy';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

const CROSS_ORIGIN_STRIPPED_HEADERS = new Set([
    'authorization',
    'cookie',
    'origin',
    'proxy-authorization',
    'referer',
]);

export interface OpenedUpstreamStream {
    readonly response: IncomingMessage;
    readonly finalUrl: URL;
    readonly allowPrivateNetworkTargets: boolean;
    readonly destroy: () => void;
}

export class StreamPolicyError extends Error {
    constructor(readonly policyError: ProviderUrlError) {
        super(policyError.message);
    }
}

export function isStreamPolicyError(
    error: unknown
): error is StreamPolicyError {
    return error instanceof StreamPolicyError;
}

export async function openValidatedStream(options: {
    readonly initialUrl: URL;
    readonly method: 'GET' | 'HEAD';
    readonly headers: Record<string, string>;
    readonly policy: ProviderUrlPolicy;
    readonly signal: AbortSignal;
    readonly headerTimeoutMs: number;
}): Promise<OpenedUpstreamStream> {
    let currentUrl = options.initialUrl.href;
    let headers = { ...options.headers };
    const visited = new Set<string>();
    let policy = options.policy;

    for (let redirects = 0; ; redirects++) {
        options.signal.throwIfAborted();
        const target = await validateProviderUrl(
            currentUrl,
            policy,
            options.signal
        );
        options.signal.throwIfAborted();
        if ('message' in target) {
            throw new StreamPolicyError(target);
        }

        if (
            policy.allowPrivateNetworkTargets &&
            target.addresses.some(isPublicAddress)
        ) {
            policy = { ...policy, allowPrivateNetworkTargets: false };
            if (!target.addresses.every(isPublicAddress)) {
                throw new StreamPolicyError({
                    message:
                        'Provider URL points to a private or local network address',
                    status: 400,
                });
            }
        }

        const dedupeUrl = new URL(target.url.href);
        dedupeUrl.hash = '';
        if (visited.has(dedupeUrl.href)) {
            throw new StreamPolicyError({
                message: 'Redirect cycle detected',
                status: 502,
            });
        }
        visited.add(dedupeUrl.href);

        const hop = await openSingleHop({
            targetUrl: target.url,
            addresses: target.addresses,
            method: options.method,
            headers,
            signal: options.signal,
            headerTimeoutMs: options.headerTimeoutMs,
        });

        const status = hop.response.statusCode ?? 502;
        if (!REDIRECT_STATUSES.has(status)) {
            return {
                response: hop.response,
                finalUrl: target.url,
                allowPrivateNetworkTargets: policy.allowPrivateNetworkTargets,
                destroy: hop.destroy,
            };
        }

        const location = readFirstHeader(hop.response.headers.location);
        hop.destroy();

        if (redirects >= MAX_REDIRECTS) {
            throw new StreamPolicyError({
                message: 'Too many redirects',
                status: 502,
            });
        }
        if (!location) {
            throw new StreamPolicyError({
                message: 'Redirect response did not include a location',
                status: 502,
            });
        }

        let nextUrl: URL;
        try {
            nextUrl = new URL(location, target.url);
        } catch {
            throw new StreamPolicyError({
                message: 'Redirect location is not a valid URL',
                status: 502,
            });
        }

        if (nextUrl.origin !== target.url.origin) {
            headers = Object.fromEntries(
                Object.entries(headers).filter(
                    ([name]) =>
                        !CROSS_ORIGIN_STRIPPED_HEADERS.has(
                            name.toLowerCase()
                        ) && name.toLowerCase() !== 'host'
                )
            );
        }
        currentUrl = nextUrl.href;
    }
}

export function peekStreamPrefix(
    stream: IncomingMessage,
    minBytes: number,
    signal: AbortSignal
): Promise<{ readonly prefix: Buffer; readonly ended: boolean }> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let done = false;

        const detach = (): void => {
            stream.removeListener('data', onData);
            stream.removeListener('end', onEnd);
            stream.removeListener('error', onError);
            signal.removeEventListener('abort', onAbort);
        };

        const finish = (ended: boolean): void => {
            if (done) return;
            done = true;
            detach();
            if (!ended) {
                stream.pause();
            }
            resolve({ prefix: Buffer.concat(chunks), ended });
        };

        const onData = (chunk: Buffer | string): void => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            chunks.push(buf);
            total += buf.byteLength;
            if (total >= minBytes) {
                finish(false);
            }
        };

        const onEnd = (): void => finish(true);

        const onError = (error: unknown): void => {
            if (done) return;
            done = true;
            detach();
            reject(error);
        };

        const onAbort = (): void => {
            onError(signal.reason ?? new Error('Aborted'));
        };

        if (signal.aborted) {
            onAbort();
            return;
        }
        stream.on('data', onData);
        stream.once('end', onEnd);
        stream.once('error', onError);
        signal.addEventListener('abort', onAbort, { once: true });
    });
}

export function readRemainingBytes(
    stream: IncomingMessage,
    initial: Buffer,
    maxBytes: number,
    signal: AbortSignal
): Promise<Buffer | null> {
    if (initial.byteLength > maxBytes) {
        return Promise.resolve(null);
    }
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = initial.byteLength > 0 ? [initial] : [];
        let total = initial.byteLength;
        let done = false;

        const detach = (): void => {
            stream.removeListener('data', onData);
            stream.removeListener('end', onEnd);
            stream.removeListener('error', onError);
            signal.removeEventListener('abort', onAbort);
        };

        const onData = (chunk: Buffer | string): void => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.byteLength;
            if (total > maxBytes) {
                if (done) return;
                done = true;
                detach();
                resolve(null);
                return;
            }
            chunks.push(buf);
        };

        const onEnd = (): void => {
            if (done) return;
            done = true;
            detach();
            resolve(Buffer.concat(chunks));
        };

        const onError = (error: unknown): void => {
            if (done) return;
            done = true;
            detach();
            reject(error);
        };

        const onAbort = (): void => {
            onError(signal.reason ?? new Error('Aborted'));
        };

        if (signal.aborted) {
            onAbort();
            return;
        }
        if (stream.readableEnded) {
            onEnd();
            return;
        }
        stream.on('data', onData);
        stream.once('end', onEnd);
        stream.once('error', onError);
        signal.addEventListener('abort', onAbort, { once: true });
        stream.resume();
    });
}

export function readFirstHeader(
    value: string | string[] | undefined
): string | undefined {
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && value.length > 0) return value[0];
    return undefined;
}

function openSingleHop(options: {
    readonly targetUrl: URL;
    readonly addresses: readonly string[];
    readonly method: 'GET' | 'HEAD';
    readonly headers: Record<string, string>;
    readonly signal: AbortSignal;
    readonly headerTimeoutMs: number;
}): Promise<{
    readonly response: IncomingMessage;
    readonly destroy: () => void;
}> {
    const secure = options.targetUrl.protocol === 'https:';
    const hostname = options.targetUrl.hostname.replace(/^\[|\]$/g, '');
    const port = Number(options.targetUrl.port || (secure ? 443 : 80));
    const lookup = pinnedLookup(options.addresses);

    const agent = secure
        ? new HttpsAgent({
              lookup,
              proxyEnv: {},
              servername: isIP(hostname) ? '' : hostname,
              checkServerIdentity: (_name, certificate) =>
                  checkServerIdentity(hostname, certificate),
          } as AgentOptions)
        : new HttpAgent({ lookup, proxyEnv: {} } as AgentOptions);

    return new Promise((resolve, reject) => {
        let settled = false;
        let activeResponse: IncomingMessage | undefined;
        let destroyed = false;

        const destroyAll = (): void => {
            if (destroyed) return;
            destroyed = true;
            clearTimeout(timer);
            options.signal.removeEventListener('abort', onAbort);
            if (activeResponse && !activeResponse.destroyed) {
                activeResponse.destroy();
            }
            if (!request.destroyed) {
                request.destroy();
            }
            agent.destroy();
        };

        const fail = (error: unknown): void => {
            if (settled) return;
            settled = true;
            destroyAll();
            reject(error);
        };

        const onAbort = (): void => {
            fail(
                options.signal.reason ??
                    Object.assign(new Error('Stream request aborted'), {
                        code: 'ABORT_ERR',
                    })
            );
        };

        let request: ClientRequest;
        try {
            request = (secure ? httpsRequest : httpRequest)(
                {
                    method: options.method,
                    hostname: 'provider.invalid',
                    port,
                    path: options.targetUrl.pathname + options.targetUrl.search,
                    agent,
                    headers: {
                        ...options.headers,
                        Host: options.targetUrl.host,
                        'Accept-Encoding': 'identity',
                    },
                },
                (response) => {
                    if (settled) {
                        response.destroy();
                        return;
                    }
                    settled = true;
                    clearTimeout(timer);
                    options.signal.removeEventListener('abort', onAbort);
                    activeResponse = response;
                    resolve({ response, destroy: destroyAll });
                }
            );
        } catch (error) {
            agent.destroy();
            reject(error);
            return;
        }

        const timer = setTimeout(() => {
            fail(
                Object.assign(new Error('Stream response headers timed out'), {
                    code: 'ECONNABORTED',
                })
            );
        }, options.headerTimeoutMs);
        timer.unref();

        options.signal.addEventListener('abort', onAbort, { once: true });
        request.once('error', fail);
        request.end();
    });
}

function pinnedLookup(addresses: readonly string[]): LookupFunction {
    const records = addresses.map((address) => ({
        address,
        family: isIP(address),
    }));
    return (_hostname, options, callback) => {
        const eligible = options.family
            ? records.filter((record) => record.family === options.family)
            : records;
        if (!eligible.length) {
            callback(
                Object.assign(
                    new Error('No validated address for the requested family'),
                    { code: 'ENOTFOUND' }
                ),
                []
            );
        } else if (options.all) {
            callback(null, eligible);
        } else {
            callback(null, eligible[0].address, eligible[0].family);
        }
    };
}
