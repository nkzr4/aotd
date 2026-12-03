import React, { useEffect, useRef, useState } from 'react';

interface SpotifyEmbedController {
  addListener: (event: string, cb: () => void) => void;
  play: () => void;
  destroy?: () => void;
}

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
}

export const SpotifyAutoplayEmbed: React.FC<SpotifyAutoplayEmbedProps> = ({ albumId, title }) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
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
            controller.addListener('ready', () => {
              if (!cancelled) {
                try {
                  controller.play();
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
      activeController?.destroy?.();
      if (hostRef.current) {
        hostRef.current.innerHTML = '';
      }
    };
  }, [albumId]);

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
