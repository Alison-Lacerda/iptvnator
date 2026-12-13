import { randomBytes } from 'node:crypto';

const MAX_HEADER_VALUE_LENGTH = 1024;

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

interface StreamTargetEntry {
    readonly url: URL;
    readonly headers: StreamProxyHeaders;
    readonly key: string;
    readonly usedAt: number;
}

interface StreamTargetRegistryOptions {
    readonly capacity?: number;
    readonly ttlMs?: number;
    readonly now?: () => number;
    readonly generateId?: () => string;
}

/**
 * Capability-token LRU registry for proxied media streams.
 *
 * IDs are cryptographically random (192 bits) because browser `<video>`
 * elements cannot send `Authorization` headers on `GET /stream/:streamId`.
 * Registration stays behind `createAccessGuard`.
 */
export class StreamTargetRegistry {
    private readonly entries = new Map<string, StreamTargetEntry>();
    private readonly idByKey = new Map<string, string>();
    private readonly capacity: number;
    private readonly ttlMs: number;
    private readonly now: () => number;
    private readonly generateId: () => string;

    constructor(options: StreamTargetRegistryOptions = {}) {
        this.capacity = options.capacity ?? 4096;
        this.ttlMs = options.ttlMs ?? 6 * 60 * 60_000;
        this.now = options.now ?? Date.now;
        this.generateId =
            options.generateId ??
            (() => randomBytes(24).toString('base64url'));
    }

    register(url: URL, headers: StreamProxyHeaders = {}): string {
        const now = this.now();
        this.pruneExpired(now);

        const normalizedHeaders = normalizeStreamHeaders(headers);
        const key = buildRegistryKey(url, normalizedHeaders);
        const existingId = this.idByKey.get(key);
        if (existingId) {
            const existing = this.entries.get(existingId);
            if (existing && now - existing.usedAt < this.ttlMs) {
                this.entries.delete(existingId);
                this.entries.set(existingId, { ...existing, usedAt: now });
                return existingId;
            }
            this.deleteEntry(existingId);
        }

        while (this.entries.size >= this.capacity) {
            const oldestId = this.entries.keys().next().value;
            if (oldestId === undefined) break;
            this.deleteEntry(oldestId);
        }

        const id = this.generateId();
        this.entries.set(id, {
            url,
            headers: normalizedHeaders,
            key,
            usedAt: now,
        });
        this.idByKey.set(key, id);
        return id;
    }

    get(
        id: string
    ): { readonly url: URL; readonly headers: StreamProxyHeaders } | undefined {
        const entry = this.entries.get(id);
        if (!entry) return undefined;
        const now = this.now();
        if (now - entry.usedAt >= this.ttlMs) {
            this.deleteEntry(id);
            return undefined;
        }
        this.entries.delete(id);
        this.entries.set(id, { ...entry, usedAt: now });
        return { url: entry.url, headers: entry.headers };
    }

    private pruneExpired(now: number): void {
        for (const [id, entry] of this.entries) {
            if (now - entry.usedAt >= this.ttlMs) {
                this.deleteEntry(id);
            }
        }
    }

    private deleteEntry(id: string): void {
        const entry = this.entries.get(id);
        if (!entry) return;
        this.entries.delete(id);
        if (this.idByKey.get(entry.key) === id) {
            this.idByKey.delete(entry.key);
        }
    }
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
    readonly originUrl: URL;
    readonly originHeaders: StreamProxyHeaders;
    readonly relativePrefix: string;
    readonly streamTargets: StreamTargetRegistry;
}): string {
    const rewriteUri = (rawUri: string): string => {
        const trimmed = rawUri.trim();
        if (!trimmed || trimmed.startsWith('data:')) {
            return rawUri;
        }
        let resolved: URL;
        try {
            resolved = new URL(trimmed, options.baseUrl);
        } catch {
            return rawUri;
        }
        if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
            return rawUri;
        }
        if (resolved.username || resolved.password) {
            return rawUri;
        }
        const childHeaders: StreamProxyHeaders =
            resolved.origin === options.originUrl.origin
                ? options.originHeaders
                : options.originHeaders.userAgent
                  ? { userAgent: options.originHeaders.userAgent }
                  : {};
        const childId = options.streamTargets.register(resolved, childHeaders);
        const filename = extractSafeMediaFilename(resolved);
        return `${options.relativePrefix}/${childId}/${filename}`;
    };

    return options.manifest
        .split(/\r?\n/)
        .map((line) => {
            const trimmed = line.trim();
            if (!trimmed) {
                return line;
            }
            if (trimmed.startsWith('#')) {
                return line.replace(
                    /URI="([^"]+)"/g,
                    (_match, uri: string) => `URI="${rewriteUri(uri)}"`
                );
            }
            return rewriteUri(trimmed);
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
    if (!trimmed || trimmed.length > maxLength || /[\r\n\0]/.test(trimmed)) {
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

function buildRegistryKey(url: URL, headers: StreamProxyHeaders): string {
    return `${url.href}\0${headers.userAgent ?? ''}\0${headers.referer ?? ''}\0${headers.origin ?? ''}`;
}
