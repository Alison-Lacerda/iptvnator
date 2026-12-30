import { HttpErrorResponse } from '@angular/common/http';
import { untracked } from '@angular/core';
import type {
    ResolvedPortalPlayback,
    VideoPlayer,
} from '@iptvnator/shared/interfaces';
import type { VideoPlayerOptions } from '../vjs-player/vjs-player.types';
import { ElectronStreamHeadersService } from './electron-stream-headers.service';
import { WebStreamProxyService } from './web-stream-proxy.service';
import {
    type PlaybackBinding,
    PlaybackRecoverySession,
} from './playback-recovery-session';
import type { WebPlayerApplicationToken } from './web-player-application-state';
import {
    createVideoJsOptions,
    createWebPlayerChannel,
} from './web-player-playback-state';
import { toInlinePlaybackPlayer } from './web-player-recovery-policy';

export interface WebPlayerApplicationHandoff {
    readonly channel: ReturnType<typeof createWebPlayerChannel>;
    readonly vjsOptions: VideoPlayerOptions;
}

interface WebPlayerApplicationOwnership {
    readonly binding: PlaybackBinding;
    readonly token: WebPlayerApplicationToken;
}

export class WebPlayerApplicationHandoffCoordinator {
    private readonly headerOwner = Symbol();
    private headerScopeStreamUrl: string | null = null;
    private activeOwnership: WebPlayerApplicationOwnership | null = null;

    constructor(
        private readonly streamHeaders: ElectronStreamHeadersService,
        private readonly recoverySession: PlaybackRecoverySession,
        private readonly streamProxy: WebStreamProxyService | null = null
    ) {}

    apply(
        playback: ResolvedPortalPlayback,
        isLive: boolean,
        reloadToken: number,
        selectedPlayer: VideoPlayer,
        token: WebPlayerApplicationToken,
        currentToken: () => WebPlayerApplicationToken,
        accept: (handoff: WebPlayerApplicationHandoff) => void,
        rejectProxy: (binding: PlaybackBinding, httpStatus?: number) => void
    ): void {
        const target = toInlinePlaybackPlayer(selectedPlayer);
        if (target === null) {
            this.release();
            this.recoverySession.clearPlaybackBinding();
            return;
        }
        const binding = untracked(() =>
            this.recoverySession.beginPlayback(target)
        );
        this.activeOwnership = Object.freeze({ binding, token });
        const headerSync = this.streamHeaders.apply(playback, this.headerOwner);
        this.headerScopeStreamUrl = playback.streamUrl;
        const acceptSource = (resolvedStreamUrl: string): void => {
            const effectivePlayback =
                resolvedStreamUrl === playback.streamUrl
                    ? playback
                    : { ...playback, streamUrl: resolvedStreamUrl };
            const options = createVideoJsOptions({
                streamUrl: effectivePlayback.streamUrl,
                isLive,
                reloadToken,
                sourceKind: effectivePlayback.sourceKind,
                archiveSeek: effectivePlayback.archiveSeek,
            });
            accept({
                channel: createWebPlayerChannel(effectivePlayback),
                vjsOptions: {
                    ...options,
                    sources: options.sources.map((source) => ({ ...source })),
                },
            });
        };
        const proxySync = headerSync
            ? null
            : (this.streamProxy?.resolve(playback, {
                  forceRefresh: reloadToken > 0,
              }) ?? null);
        if (!headerSync && !proxySync) {
            acceptSource(playback.streamUrl);
            return;
        }
        if (proxySync) {
            void proxySync.then(
                (proxiedUrl) => {
                    if (
                        this.ownsCurrentApplication(
                            binding,
                            token,
                            currentToken
                        )
                    ) {
                        acceptSource(proxiedUrl);
                    }
                },
                (error: unknown) => {
                    if (
                        this.ownsCurrentApplication(
                            binding,
                            token,
                            currentToken
                        )
                    ) {
                        rejectProxy(
                            binding,
                            error instanceof HttpErrorResponse &&
                                error.status > 0
                                ? error.status
                                : undefined
                        );
                    }
                }
            );
            return;
        }
        if (!headerSync) {
            return;
        }
        const handOff = (): void => {
            if (this.ownsCurrentApplication(binding, token, currentToken)) {
                acceptSource(playback.streamUrl);
            }
        };
        void headerSync.then(
            (stillCurrent) => {
                if (stillCurrent) {
                    handOff();
                } else if (
                    this.ownsCurrentApplication(binding, token, currentToken)
                ) {
                    this.recoverySession.settle(binding);
                }
            },
            () => {
                if (this.ownsCurrentApplication(binding, token, currentToken)) {
                    this.recoverySession.settle(binding);
                }
            }
        );
    }

    owns(binding: PlaybackBinding, token: WebPlayerApplicationToken): boolean {
        if (!this.recoverySession.accepts(binding)) {
            return false;
        }
        const active = this.activeOwnership;
        return active?.binding === binding && active.token === token;
    }

    invalidate(): void {
        this.activeOwnership = null;
    }

    private ownsCurrentApplication(
        binding: PlaybackBinding,
        token: WebPlayerApplicationToken,
        currentToken: () => WebPlayerApplicationToken
    ): boolean {
        return this.owns(binding, token) && currentToken() === token;
    }

    release(): void {
        this.invalidate();
        this.streamHeaders.clear(this.headerScopeStreamUrl, this.headerOwner);
        this.headerScopeStreamUrl = null;
    }

    destroy(): void {
        this.recoverySession.endPlayback();
        this.release();
    }
}
