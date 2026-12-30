import type { Mock } from 'vitest';
import {
    fetchStreamHead,
    readStreamHead,
    recentMediaFailure,
} from './stream-head-reader';

describe('proxy media status', () => {
    const url = new URL(
        '/api/stream/aaaaaaaaaaaaaaaaaaaaaaaa/media.mp4',
        window.location.href
    ).href;
    afterEach(() => vi.unstubAllGlobals());
    it('uses only a recent failure for the current local media request', () => {
        const entry = {
            initiatorType: 'video',
            responseStatus: 403,
            responseEnd: 9000,
        };
        const entries = [entry];
        vi.stubGlobal('performance', {
            now: () => 10000,
            getEntriesByName: () => entries,
        });
        expect(recentMediaFailure(url)).toBe(403);
        expect(
            recentMediaFailure(
                url.replace(location.origin, 'https://elsewhere.test')
            )
        ).toBeUndefined();
        expect(
            recentMediaFailure(url.replace('/api/', '/other/'))
        ).toBeUndefined();
        entries.push({ ...entry, responseStatus: 206 });
        expect(recentMediaFailure(url)).toBeUndefined();
        entries.push({ ...entry, initiatorType: 'fetch' });
        expect(recentMediaFailure(url)).toBeUndefined();
        entries.push({ ...entry, responseEnd: 1000 });
        expect(recentMediaFailure(url)).toBeUndefined();
    });
});

function streamingResponse(
    chunks: Uint8Array[],
    init: { status?: number; contentType?: string } = {}
) {
    let index = 0;
    const cancel = vi.fn(async () => undefined);
    const reader = {
        read: vi.fn(async () =>
            index < chunks.length
                ? { done: false, value: chunks[index++] }
                : { done: true, value: undefined }
        ),
        cancel,
    };
    const status = init.status ?? 200;
    return {
        response: {
            ok: status >= 200 && status < 300,
            status,
            headers: {
                get: (name: string) =>
                    name.toLowerCase() === 'content-type'
                        ? (init.contentType ?? null)
                        : null,
            },
            body: { getReader: () => reader },
        },
        reader,
    };
}

describe('stream head reader', () => {
    const originalFetch = globalThis.fetch;
    afterEach(() => {
        globalThis.fetch = originalFetch;
        delete (window as { electron?: unknown }).electron;
    });

    it('reads only the first KiB of an endless stream and cancels it', async () => {
        const { response, reader } = streamingResponse(
            Array.from({ length: 100 }, () => new Uint8Array(600).fill(0x47)),
            { contentType: 'video/mp2t' }
        );
        globalThis.fetch = vi.fn(async () => response) as never;

        const result = await fetchStreamHead(
            'https://fixture.test/live/1',
            new AbortController().signal
        );

        expect(result?.head?.length).toBe(1024);
        expect(result?.contentType).toBe('video/mp2t');
        expect(reader.read).toHaveBeenCalledTimes(2);
        expect(reader.cancel).toHaveBeenCalled();
        const init = (globalThis.fetch as Mock).mock.calls[0][1];
        expect(init).toEqual(
            expect.objectContaining({ cache: 'no-store', credentials: 'omit' })
        );
    });

    it('returns a short body whole', async () => {
        const body = new TextEncoder().encode('#EXTM3U\n');
        globalThis.fetch = vi.fn(
            async () => streamingResponse([body]).response
        ) as never;

        const result = await fetchStreamHead(
            'https://fixture.test/play.htm',
            new AbortController().signal
        );

        expect(new TextDecoder().decode(result?.head)).toBe('#EXTM3U\n');
    });

    it('keeps same-origin access for a protected stream and exposes only the HTTP error number', async () => {
        const { response, reader } = streamingResponse([], { status: 503 });
        globalThis.fetch = vi.fn(async () => response) as never;
        const url = new URL(
            '/api/stream/aaaaaaaaaaaaaaaaaaaaaaaa/media.mp4?test=1',
            window.location.href
        ).href;
        await expect(
            fetchStreamHead(url, new AbortController().signal)
        ).resolves.toEqual({ httpStatus: 503 });
        expect(globalThis.fetch).toHaveBeenCalledWith(
            url,
            expect.objectContaining({
                credentials: 'same-origin',
                headers: { Range: 'bytes=0-1023' },
                redirect: 'error',
                cache: 'no-store',
            })
        );
        expect(reader.read).not.toHaveBeenCalled();
    });

    it('does not request a byte range for a live proxy with an MP4 suffix', async () => {
        globalThis.fetch = vi.fn(
            async () => streamingResponse([]).response
        ) as never;
        await readStreamHead(
            {
                streamUrl: new URL(
                    '/api/stream/aaaaaaaaaaaaaaaaaaaaaaaa/media.mp4',
                    location.href
                ).href,
                title: 'Live',
                isLive: true,
            },
            new AbortController().signal
        );
        expect(
            (globalThis.fetch as Mock).mock.calls[0][1].headers
        ).toBeUndefined();
    });

    it('returns null for an HTTP error or a blocked request', async () => {
        globalThis.fetch = vi.fn(
            async () => streamingResponse([], { status: 403 }).response
        ) as never;
        await expect(
            fetchStreamHead('https://x.test/1', new AbortController().signal)
        ).resolves.toBeNull();

        globalThis.fetch = vi.fn(async () => {
            throw new TypeError('Failed to fetch');
        }) as never;
        await expect(
            fetchStreamHead('https://x.test/1', new AbortController().signal)
        ).resolves.toBeNull();
    });

    it('asks the Electron main process with the playlist headers', async () => {
        const head = new Uint8Array([1, 2, 3]);
        const sniffStreamUrl = vi.fn(async () => ({
            status: 200,
            head,
            contentType: 'video/mp4',
        }));
        (window as { electron?: unknown }).electron = { sniffStreamUrl };
        globalThis.fetch = vi.fn() as never;

        const result = await readStreamHead(
            {
                streamUrl: 'https://fixture.test/live/1',
                title: 't',
                userAgent: 'Box/1',
                headers: { Referer: 'https://ref.test/' },
            },
            new AbortController().signal
        );

        expect(result).toEqual({ head, contentType: 'video/mp4' });
        expect(sniffStreamUrl).toHaveBeenCalledWith(
            'https://fixture.test/live/1',
            {
                userAgent: 'Box/1',
                referer: 'https://ref.test/',
                origin: undefined,
            }
        );
        expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('ignores an Electron answer with an error status', async () => {
        (window as { electron?: unknown }).electron = {
            sniffStreamUrl: vi.fn(async () => ({ status: 404 })),
        };
        await expect(
            readStreamHead(
                { streamUrl: 'https://x.test/1', title: 't' },
                new AbortController().signal
            )
        ).resolves.toBeNull();
    });
});
