import { HttpClient } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import type { ResolvedPortalPlayback } from '@iptvnator/shared/interfaces';
import { firstValueFrom } from 'rxjs';

const STREAM_PROXY_CACHE_TTL_MS = 10 * 60_000;
const STREAM_PROXY_CACHE_MAX_ENTRIES = 128;
const STREAM_PATH =
    /^\/stream\/[A-Za-z0-9_-]{24,64}\/media(?:\.[a-z0-9]{1,8})?$/;

/** Only the application's own media route may receive same-origin credentials. */
export function isLocalStreamProxy(url: string): boolean {
    if (typeof window === 'undefined') return false;
    const target = parseBackendUrl(url, window.location.href);
    if (!target || target.origin !== window.location.origin) return false;
    const base = normalizeBackendBase(
        window.__IPTVNATOR_CONFIG__?.BACKEND_URL?.trim() || '/api'
    );
    const backend = parseBackendUrl(`${base}/`, window.location.href);
    if (
        !backend ||
        backend.origin !== target.origin ||
        !target.pathname.startsWith(backend.pathname)
    )
        return false;
    return STREAM_PATH.test(target.pathname.slice(backend.pathname.length - 1));
}

interface StreamTargetRegistrationResponse {
    readonly streamId: string;
    readonly path: string;
}

interface CachedProxiedUrl {
    readonly url: string;
    readonly expiresAt: number;
}

export interface StreamProxyRuntimeContext {
    readonly protocol: string;
    readonly pageHref: string;
    readonly backendUrl: string;
    readonly hasElectronBridge: boolean;
    readonly isAndroidShell: boolean;
}

export function shouldProxyHttpStream(
    streamUrl: string,
    context: StreamProxyRuntimeContext
): boolean {
    if (
        context.hasElectronBridge ||
        context.isAndroidShell ||
        context.protocol !== 'https:'
    ) {
        return false;
    }
    return /^http:\/\//i.test(streamUrl.trim());
}

export function readStreamProxyRuntimeContext(): StreamProxyRuntimeContext {
    const win =
        typeof globalThis.window !== 'undefined'
            ? (globalThis.window as Window & {
                  electron?: { setUserAgent?: unknown };
                  TvShell?: { postMessage?: unknown };
                  __IPTVNATOR_CONFIG__?: { BACKEND_URL?: string };
              })
            : undefined;
    const protocol = win?.location?.protocol ?? '';
    const pageHref = win?.location?.href ?? 'http://localhost/';
    const configuredBackend =
        win?.__IPTVNATOR_CONFIG__?.BACKEND_URL?.trim() || '/api';
    const classes = win?.document?.documentElement?.classList;
    const isAndroidShell =
        !!win &&
        (typeof win.TvShell?.postMessage === 'function' ||
            'HostedAccessApi' in win ||
            !!classes?.contains('android-tv-shell') ||
            !!classes?.contains('tv-shell'));

    return {
        protocol,
        pageHref,
        backendUrl: configuredBackend,
        hasElectronBridge: typeof win?.electron?.setUserAgent === 'function',
        isAndroidShell,
    };
}

/**
 * Rewrites `http://` media streams to same-origin HTTPS `/api/stream/...` URLs
 * when the PWA runs on an HTTPS origin so browsers do not block playback as
 * mixed content.
 */
@Injectable({ providedIn: 'root' })
export class WebStreamProxyService {
    private readonly http = inject(HttpClient, { optional: true });
    private readonly cache = new Map<string, CachedProxiedUrl>();

    resolve(
        playback: Pick<
            ResolvedPortalPlayback,
            'streamUrl' | 'userAgent' | 'referer' | 'origin' | 'headers'
        >,
        options: {
            readonly forceRefresh?: boolean;
            readonly runtimeContext?: StreamProxyRuntimeContext;
        } = {}
    ): Promise<string> | null {
        const context =
            options.runtimeContext ?? readStreamProxyRuntimeContext();
        if (!shouldProxyHttpStream(playback.streamUrl, context)) {
            return null;
        }

        const headers = extractSafePlaybackHeaders(playback);
        const cacheKey = buildCacheKey(playback.streamUrl, headers);
        const now = Date.now();

        if (!options.forceRefresh) {
            const cached = this.cache.get(cacheKey);
            if (cached && cached.expiresAt > now) {
                return Promise.resolve(cached.url);
            }
            if (cached) {
                this.cache.delete(cacheKey);
            }
        }

        const backendBase = normalizeBackendBase(context.backendUrl);
        const registerUrl = `${backendBase}/stream-targets`;
        const backend = parseBackendUrl(registerUrl, context.pageHref);
        if (!this.http || backend?.protocol !== 'https:') {
            return Promise.reject(
                new Error('HTTPS media proxy is unavailable')
            );
        }
        return firstValueFrom(
            this.http.post<StreamTargetRegistrationResponse>(registerUrl, {
                url: playback.streamUrl,
                ...(Object.keys(headers).length > 0 ? { headers } : {}),
            })
        ).then((response) => {
            if (!response?.path || !STREAM_PATH.test(response.path)) {
                throw new Error('Invalid media proxy playback URL');
            }
            const proxiedUrl = new URL(
                `${backendBase}${response.path}`,
                context.pageHref
            ).href;
            this.remember(cacheKey, proxiedUrl, now);
            return proxiedUrl;
        });
    }

    private remember(key: string, url: string, now: number): void {
        if (this.cache.size >= STREAM_PROXY_CACHE_MAX_ENTRIES) {
            const oldestKey = this.cache.keys().next().value;
            if (oldestKey !== undefined) {
                this.cache.delete(oldestKey);
            }
        }
        this.cache.set(key, {
            url,
            expiresAt: now + STREAM_PROXY_CACHE_TTL_MS,
        });
    }
}

function normalizeBackendBase(backendUrl: string): string {
    const trimmed = backendUrl.trim();
    if (!trimmed || trimmed === '/') {
        return '';
    }
    return trimmed.replace(/\/+$/, '');
}

function extractSafePlaybackHeaders(
    playback: Pick<
        ResolvedPortalPlayback,
        'userAgent' | 'referer' | 'origin' | 'headers'
    >
): Record<string, string> {
    const headers: Record<string, string> = {};
    const userAgent =
        playback.userAgent ?? findHeader(playback.headers, 'user-agent');
    const referer = playback.referer ?? findHeader(playback.headers, 'referer');
    const origin = playback.origin ?? findHeader(playback.headers, 'origin');
    if (userAgent) headers['User-Agent'] = userAgent;
    if (referer) headers['Referer'] = referer;
    if (origin) headers['Origin'] = origin;
    return headers;
}

function findHeader(
    headers: ResolvedPortalPlayback['headers'] | undefined,
    lowerName: string
): string | undefined {
    if (!headers) return undefined;
    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === lowerName && value.trim()) {
            return value.trim();
        }
    }
    return undefined;
}

function buildCacheKey(
    streamUrl: string,
    headers: Record<string, string>
): string {
    return `${streamUrl}\0${headers['User-Agent'] ?? ''}\0${headers['Referer'] ?? ''}\0${headers['Origin'] ?? ''}`;
}

function parseBackendUrl(url: string, pageHref: string): URL | null {
    try {
        return new URL(url, pageHref);
    } catch {
        return null;
    }
}
