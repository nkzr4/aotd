import React, { useEffect, useId, useRef, useState } from 'react';

export interface SpotifyPlaybackEvent {
  data?: {
    isPaused?: boolean;
  };
}

export interface SpotifyEmbedController {
  addListener: (event: string, cb: (event?: SpotifyPlaybackEvent) => void) => void;
  play: () => void;
  pause?: () => void;
  togglePlay?: () => void;
  destroy?: () => void;
}

interface PlayerEntry {
  id: string;
  controller: SpotifyEmbedController;
  isPlaying: boolean;
  hasStarted: boolean;
}

export class SpotifyPlayerCoordinator {
  private entries = new Map<string, PlayerEntry>();

  register(id: string, controller: SpotifyEmbedController): void {
    this.entries.set(id, {
      id,
      controller,
      isPlaying: false,
      hasStarted: false,
    });
  }

  unregister(id: string): void {
    this.entries.delete(id);
  }

  notifyPlaying(id: string): void {
    const current = this.entries.get(id);
    if (current) {
      current.isPlaying = true;
      current.hasStarted = true;
    }

    for (const [otherId, other] of this.entries.entries()) {
      if (otherId === id) continue;
      if (!other.isPlaying && !other.hasStarted) continue;
      const wasPlaying = other.isPlaying;
      other.isPlaying = false;
      try {
        if (typeof other.controller.pause === 'function') {
          other.controller.pause();
        } else if (wasPlaying && typeof other.controller.togglePlay === 'function') {
          other.controller.togglePlay();
        }
      } catch {
        // ignore cross-origin/iframe teardown errors
      }
    }
  }

  notifyPaused(id: string): void {
    const current = this.entries.get(id);
    if (current) {
      current.isPlaying = false;
    }
  }

  hasOtherPlaying(id: string): boolean {
    for (const [otherId, other] of this.entries.entries()) {
      if (otherId !== id && other.isPlaying) {
        return true;
      }
    }
    return false;
  }

  getEntry(id: string): PlayerEntry | undefined {
    return this.entries.get(id);
  }
}

export const spotifyPlayerCoordinator = new SpotifyPlayerCoordinator();

interface SpotifyIframeApi {
  createController: (
    element: HTMLElement,
    options: { uri: string; width: string | number; height: string | number },
    callback: (controller: SpotifyEmbedController) => void
  ) => void;
}

declare global {
  interface Window {
    onSpotifyIframeApiReady?: (api: SpotifyIframeApi) => void;
  }
}

let cachedApi: SpotifyIframeApi | null = null;
let apiLoadPromise: Promise<SpotifyIframeApi> | null = null;

function loadSpotifyIframeApi(): Promise<SpotifyIframeApi> {
  if (cachedApi) {
    return Promise.resolve(cachedApi);
  }
  if (apiLoadPromise) {
    return apiLoadPromise;
  }

  apiLoadPromise = new Promise<SpotifyIframeApi>((resolve, reject) => {
    const prevCallback = window.onSpotifyIframeApiReady;
    const timeoutId = window.setTimeout(() => {
      reject(new Error('Timeout loading Spotify Embed IFrame API'));
    }, 5000);

    window.onSpotifyIframeApiReady = (IFrameAPI: SpotifyIframeApi) => {
      window.clearTimeout(timeoutId);
      cachedApi = IFrameAPI;
      prevCallback?.(IFrameAPI);
      resolve(IFrameAPI);
    };

    const scriptId = 'spotify-iframe-api-script';
    if (!document.getElementById(scriptId)) {
      const script = document.createElement('script');
      script.id = scriptId;
      script.src = 'https://open.spotify.com/embed/iframe-api/v1';
      script.async = true;
      script.onerror = () => {
        window.clearTimeout(timeoutId);
        apiLoadPromise = null;
        reject(new Error('Failed to load Spotify Embed IFrame API'));
      };
      document.head.appendChild(script);
    }
  });

  return apiLoadPromise;
}

interface SpotifyAutoplayEmbedProps {
  albumId: string;
  title: string;
  autoPlay?: boolean;
}

export const SpotifyAutoplayEmbed: React.FC<SpotifyAutoplayEmbedProps> = ({
  albumId,
  title,
  autoPlay = true,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const playerId = useId();
  const [fallbackStatic, setFallbackStatic] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let activeController: SpotifyEmbedController | null = null;
    setFallbackStatic(false);

    const hostEl = hostRef.current;
    if (!hostEl) return;

    loadSpotifyIframeApi()
      .then((IFrameAPI) => {
        if (cancelled || !hostRef.current) return;
        const target = document.createElement('div');
        hostRef.current.innerHTML = '';
        hostRef.current.appendChild(target);

        IFrameAPI.createController(
          target,
          {
            uri: `spotify:album:${albumId}`,
            width: '100%',
            height: 352,
          },
          (controller) => {
            if (cancelled) {
              controller.destroy?.();
              return;
            }
            activeController = controller;
            spotifyPlayerCoordinator.register(playerId, controller);

            controller.addListener('playback_started', () => {
              if (!cancelled) {
                spotifyPlayerCoordinator.notifyPlaying(playerId);
              }
            });

            controller.addListener('playback_update', (event) => {
              if (cancelled) return;
              const isPaused = event?.data?.isPaused;
              if (isPaused === false) {
                spotifyPlayerCoordinator.notifyPlaying(playerId);
              } else if (isPaused === true) {
                spotifyPlayerCoordinator.notifyPaused(playerId);
              }
            });

            controller.addListener('ready', () => {
              if (!cancelled && autoPlay && !spotifyPlayerCoordinator.hasOtherPlaying(playerId)) {
                try {
                  controller.play();
                  spotifyPlayerCoordinator.notifyPlaying(playerId);
                } catch {
                  // Browsers may block unmuted autoplay until user gesture
                }
              }
            });
          }
        );
      })
      .catch(() => {
        if (!cancelled) {
          setFallbackStatic(true);
        }
      });

    return () => {
      cancelled = true;
      spotifyPlayerCoordinator.unregister(playerId);
      activeController?.destroy?.();
      if (hostRef.current) {
        hostRef.current.innerHTML = '';
      }
    };
  }, [albumId, autoPlay, playerId]);

  return (
    <div className="embed-slot">
      {fallbackStatic ? (
        <iframe
          src={`https://open.spotify.com/embed/album/${albumId}?utm_source=generator&theme=0`}
          width="100%"
          height="352"
          frameBorder="0"
          allow="autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture"
          loading="lazy"
          title={`Prévia no Spotify: ${title}`}
        />
      ) : (
        <div ref={hostRef} aria-label={`Player do Spotify: ${title}`} />
      )}
      <span className="embed-tint" aria-hidden="true" />
    </div>
  );
};
