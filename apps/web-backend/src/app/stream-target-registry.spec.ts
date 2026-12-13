import {
    rewriteHlsManifest,
    StreamTargetRegistry,
} from './stream-target-registry';

describe('media capabilities', () => {
    it('gives each registration a new ID and expires a playback even while in use', () => {
        let now = 0;
        const targets = new StreamTargetRegistry({
            now: () => now,
            ttlMs: 10,
            maxAgeMs: 25,
        });
        const url = new URL('https://provider.example/channel.m3u8');
        const session = targets.register(url, {}, false);
        expect(targets.register(url, {}, false)).not.toBe(session);

        const manifest = rewriteHlsManifest({
            manifest: '#EXTM3U\n#EXTINF:4.0,\nchunk.ts',
            rootId: session,
            baseUrl: url,
            originUrl: url,
            originHeaders: {},
            allowPrivateNetworkTargets: false,
            relativePrefix: '..',
            streamTargets: targets,
        });
        expect(manifest).toMatch(/\.\.\/[A-Za-z0-9_-]+\/media\.ts/);
        const childId = manifest?.split('/').at(-2) ?? '';

        for (const time of [5, 10, 15, 20]) {
            now = time;
            expect(targets.get(childId)?.url.href).toBe(
                'https://provider.example/chunk.ts'
            );
        }
        now = 25;
        expect(targets.get(childId)).toBeUndefined();
        expect(targets.get(session)).toBeUndefined();
    });
});
