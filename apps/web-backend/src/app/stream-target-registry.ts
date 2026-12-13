import { createHmac, randomBytes } from 'node:crypto';
import { isPrivateProviderHostname } from './provider-url-policy';

const MAX_HEADER_VALUE_LENGTH = 1024;
const MAX_HLS_REFERENCES = 2048;
const MAX_HLS_URI_LENGTH = 4096;
const HLS_URI_ATTRIBUTE = /URI="([^"]+)"/g;

const ALLOWED_EXTENSIONS = new Set([
    'mp4',
    'm3u8',
    'm3u',
    'ts',
    'mkv',
    'webm',
    'mov',
    'mp3',
    'aac',
    'm4a',
    'm4s',
    'mpd',
    'flv',
    'ogg',
    'key',
]);

export interface StreamProxyHeaders {
    readonly userAgent?: string;
    readonly referer?: string;
    readonly origin?: string;
}

interface StreamTarget {
    readonly url: URL;
    readonly headers: StreamProxyHeaders;
    readonly allowPrivateNetworkTargets: boolean;
}

interface RootTarget {
    readonly target: StreamTarget;
    readonly createdAt: number;
    usedAt: number;
}

interface ChildTarget {
    readonly target: StreamTarget;
    readonly rootId: string;
}

interface StreamTargetRegistryOptions {
    readonly ttlMs?: number;
    readonly maxAgeMs?: number;
    readonly now?: () => number;
}

/**
 * Browser media elements use short-lived capabilities in place of Authorization.
 * Children share their root's expiry and have a separate, bounded cache.
 */
export class StreamTargetRegistry {
    private readonly roots = new Map<string, RootTarget>();
    private readonly children = new Map<string, ChildTarget>();
    private readonly childKey = randomBytes(32);
    private readonly ttlMs: number;
    private readonly maxAgeMs: number;
    private readonly now: () => number;

    constructor(options: StreamTargetRegistryOptions = {}) {
        this.ttlMs = options.ttlMs ?? 30 * 60_000;
        this.maxAgeMs = options.maxAgeMs ?? 12 * 60 * 60_000;
        this.now = options.now ?? Date.now;
    }

    register(
        url: URL,
        headers: StreamProxyHeaders,
        allowPrivateNetworkTargets: boolean
    ): string {
        const now = this.now();
        const id = randomBytes(24).toString('base64url');
        const target = {
            url,
            headers: normalizeStreamHeaders(headers),
            allowPrivateNetworkTargets,
        };
        this.roots.set(id, { target, createdAt: now, usedAt: now });
        evictOldest(this.roots, 256);
        return id;
    }

    registerChild(rootId: string, target: StreamTarget): string {
        // Repeated live manifests reuse their own children. Independent
        // registrations for the same station never share capabilities.
        const id = createHmac('sha256', this.childKey)
            .update(
                JSON.stringify([
                    rootId,
                    target.url.href,
                    target.allowPrivateNetworkTargets,
                    target.headers.userAgent,
                    target.headers.referer,
                    target.headers.origin,
                ])
            )
            .digest('base64url');
        this.children.delete(id);
        this.children.set(id, { rootId, target });
        evictOldest(this.children, 8192);
        return id;
    }

    get(id: string): (StreamTarget & { readonly rootId: string }) | undefined {
        const child = this.children.get(id);
        const rootId = child?.rootId ?? id;
        const root = this.roots.get(rootId);
        if (!root) return undefined;

        const now = this.now();
        if (
            now - root.usedAt >= this.ttlMs ||
            now - root.createdAt >= this.maxAgeMs
        ) {
            this.roots.delete(rootId);
            return undefined;
        }

        root.usedAt = now;
        this.roots.delete(rootId);
        this.roots.set(rootId, root);
        if (child) {
            this.children.delete(id);
            this.children.set(id, child);
        }
        return { ...(child?.target ?? root.target), rootId };
    }
}

function evictOldest<T>(entries: Map<string, T>, capacity: number): void {
    if (entries.size <= capacity) return;
    const oldest = entries.keys().next();
    if (!oldest.done) entries.delete(oldest.value);
}

export function extractSafeMediaFilename(url: URL): string {
    const lastSegment = url.pathname.split('/').pop() ?? '';
    const dotIndex = lastSegment.lastIndexOf('.');
    if (dotIndex > -1 && dotIndex < lastSegment.length - 1) {
        const ext = lastSegment.slice(dotIndex + 1).toLowerCase();
        if (ALLOWED_EXTENSIONS.has(ext)) {
            return `media.${ext}`;
        }
    }
    return 'media';
}

export function rewriteHlsManifest(options: {
    readonly manifest: string;
    readonly baseUrl: URL;
    readonly rootId: string;
    readonly originUrl: URL;
    readonly originHeaders: StreamProxyHeaders;
    readonly allowPrivateNetworkTargets: boolean;
    readonly relativePrefix: string;
    readonly streamTargets: StreamTargetRegistry;
}): string | null {
    const lines = options.manifest.split(/\r?\n/);
    const targets = new Map<string, StreamTarget>();
    let count = 0;
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const references = trimmed.startsWith('#')
            ? Array.from(line.matchAll(HLS_URI_ATTRIBUTE), (match) => match[1])
            : [trimmed];
        for (const rawUri of references) {
            if (++count > MAX_HLS_REFERENCES) return null;
            const uri = rawUri.trim();
            if (uri.startsWith('data:') || targets.has(rawUri)) continue;
            const url =
                uri.length <= MAX_HLS_URI_LENGTH
                    ? URL.parse(uri, options.baseUrl.href)
                    : null;
            if (
                !uri ||
                !url ||
                (url.protocol !== 'http:' && url.protocol !== 'https:') ||
                url.username ||
                url.password ||
                (!options.allowPrivateNetworkTargets &&
                    isPrivateProviderHostname(url.hostname))
            ) {
                return null;
            }
            const { userAgent } = options.originHeaders;
            const headers =
                url.origin === options.originUrl.origin
                    ? options.originHeaders
                    : userAgent
                      ? { userAgent }
                      : {};
            targets.set(rawUri, {
                url,
                headers,
                allowPrivateNetworkTargets: options.allowPrivateNetworkTargets,
            });
        }
    }

    const rewritten = new Map<string, string>();
    for (const [rawUri, target] of targets) {
        const childId = options.streamTargets.registerChild(
            options.rootId,
            target
        );
        rewritten.set(
            rawUri,
            `${options.relativePrefix}/${childId}/${extractSafeMediaFilename(target.url)}`
        );
    }

    return lines
        .map((line) => {
            const trimmed = line.trim();
            if (trimmed.startsWith('#')) {
                return line.replace(HLS_URI_ATTRIBUTE, (match, uri: string) => {
                    const replacement = rewritten.get(uri);
                    return replacement ? `URI="${replacement}"` : match;
                });
            }
            return rewritten.get(trimmed) ?? line;
        })
        .join('\n');
}

export function normalizeStreamHeaders(
    headers: StreamProxyHeaders
): StreamProxyHeaders {
    const userAgent = sanitizeHeaderValue(
        headers.userAgent,
        MAX_HEADER_VALUE_LENGTH
    );
    const referer = sanitizeHeaderValue(
        headers.referer,
        MAX_HEADER_VALUE_LENGTH
    );
    const origin = sanitizeHeaderValue(headers.origin, MAX_HEADER_VALUE_LENGTH);
    return {
        ...(userAgent ? { userAgent } : {}),
        ...(referer ? { referer } : {}),
        ...(origin ? { origin } : {}),
    };
}

export function sanitizeHeaderValue(
    value: string | undefined,
    maxLength: number
): string | undefined {
    if (!value) return undefined;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > maxLength || /[^\t -~]/.test(value)) {
        return undefined;
    }
    return trimmed;
}

export function parseStreamTargetRequestBody(
    body: unknown
): { readonly url: string; readonly headers: StreamProxyHeaders } | null {
    if (!body || typeof body !== 'object') {
        return null;
    }
    const record = body as Record<string, unknown>;
    if (typeof record['url'] !== 'string' || !record['url'].trim()) {
        return null;
    }
    const rawHeaders = record['headers'];
    let userAgent: string | undefined;
    let referer: string | undefined;
    let origin: string | undefined;

    if (rawHeaders && typeof rawHeaders === 'object') {
        for (const [key, value] of Object.entries(
            rawHeaders as Record<string, unknown>
        )) {
            if (typeof value !== 'string') continue;
            const clean = sanitizeHeaderValue(value, MAX_HEADER_VALUE_LENGTH);
            if (!clean) continue;
            const lower = key.toLowerCase();
            if (lower === 'user-agent') userAgent = clean;
            else if (lower === 'referer') referer = clean;
            else if (lower === 'origin') origin = clean;
        }
    }

    return {
        url: record['url'].trim(),
        headers: normalizeStreamHeaders({ userAgent, referer, origin }),
    };
}
