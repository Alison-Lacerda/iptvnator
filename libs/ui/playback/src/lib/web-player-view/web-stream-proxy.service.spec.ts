import { provideHttpClient } from '@angular/common/http';
import {
    HttpTestingController,
    provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import {
    shouldProxyHttpStream,
    type StreamProxyRuntimeContext,
    WebStreamProxyService,
} from './web-stream-proxy.service';

const HTTPS_PWA_CONTEXT: StreamProxyRuntimeContext = {
    protocol: 'https:',
    pageHref: 'https://iptv.example.test/xtreams/123',
    backendUrl: '/api',
    hasElectronBridge: false,
    isAndroidShell: false,
};

describe('WebStreamProxyService', () => {
    let service: WebStreamProxyService;
    let httpMock: HttpTestingController;

    beforeEach(() => {
        TestBed.configureTestingModule({
            providers: [provideHttpClient(), provideHttpClientTesting()],
        });
        service = TestBed.inject(WebStreamProxyService);
        httpMock = TestBed.inject(HttpTestingController);
    });

    afterEach(() => {
        httpMock.verify();
    });

    it('proxies only http:// streams when running in an HTTPS browser PWA', () => {
        expect(
            shouldProxyHttpStream(
                'http://provider.example/movie/1.mp4',
                HTTPS_PWA_CONTEXT
            )
        ).toBe(true);
        expect(
            shouldProxyHttpStream(
                'https://provider.example/movie/1.mp4',
                HTTPS_PWA_CONTEXT
            )
        ).toBe(false);
        expect(
            shouldProxyHttpStream('http://provider.example/movie/1.mp4', {
                ...HTTPS_PWA_CONTEXT,
                protocol: 'http:',
            })
        ).toBe(false);
        expect(
            shouldProxyHttpStream('http://provider.example/movie/1.mp4', {
                ...HTTPS_PWA_CONTEXT,
                hasElectronBridge: true,
            })
        ).toBe(false);
        expect(
            shouldProxyHttpStream('http://provider.example/movie/1.mp4', {
                ...HTTPS_PWA_CONTEXT,
                isAndroidShell: true,
            })
        ).toBe(false);
    });

    it('registers http streams on /api/stream-targets, caches the HTTPS URL, and refreshes on retry', async () => {
        const pending = service.resolve(
            {
                streamUrl: 'http://provider.example/movie/123.mp4',
                userAgent: 'Player/1.0',
            },
            { runtimeContext: HTTPS_PWA_CONTEXT }
        );
        expect(pending).not.toBeNull();

        const req = httpMock.expectOne('/api/stream-targets');
        expect(req.request.method).toBe('POST');
        expect(req.request.body).toEqual({
            url: 'http://provider.example/movie/123.mp4',
            headers: { 'User-Agent': 'Player/1.0' },
        });
        req.flush({
            streamId: 'abc123tokenvalue1234567890',
            path: '/stream/abc123tokenvalue1234567890/media.mp4',
        });

        await expect(pending).resolves.toBe(
            'https://iptv.example.test/api/stream/abc123tokenvalue1234567890/media.mp4'
        );

        // Cached without issuing a second registration request.
        const cached = service.resolve(
            {
                streamUrl: 'http://provider.example/movie/123.mp4',
                userAgent: 'Player/1.0',
            },
            { runtimeContext: HTTPS_PWA_CONTEXT }
        );
        await expect(cached).resolves.toBe(
            'https://iptv.example.test/api/stream/abc123tokenvalue1234567890/media.mp4'
        );

        // forceRefresh bypasses cache.
        const refreshed = service.resolve(
            {
                streamUrl: 'http://provider.example/movie/123.mp4',
                userAgent: 'Player/1.0',
            },
            { forceRefresh: true, runtimeContext: HTTPS_PWA_CONTEXT }
        );
        const req2 = httpMock.expectOne('/api/stream-targets');
        req2.flush({
            streamId: 'def456tokenvalue1234567890',
            path: '/stream/def456tokenvalue1234567890/media.mp4',
        });
        await expect(refreshed).resolves.toBe(
            'https://iptv.example.test/api/stream/def456tokenvalue1234567890/media.mp4'
        );
    });

    it('falls back to the original stream URL if registration fails', async () => {
        const pending = service.resolve(
            { streamUrl: 'http://provider.example/live/1.m3u8' },
            { runtimeContext: HTTPS_PWA_CONTEXT }
        );
        const req = httpMock.expectOne('/api/stream-targets');
        req.flush('error', { status: 500, statusText: 'Server Error' });

        await expect(pending).resolves.toBe(
            'http://provider.example/live/1.m3u8'
        );
    });
});
