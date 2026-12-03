import React, { useEffect, useState } from 'react';

interface AlbumCover3DProps {
  title: string;
  artist: string;
  coverUrl?: string;
  fallbackCoverUrl?: string;
  variant: 'main' | 'alt';
  onZoom?: (src: string, caption: string) => void;
}

const TRACKERS = Array.from({ length: 25 }, (_, i) => i + 1);

function getInitials(title: string, artist: string): string {
  const words = `${artist} ${title}`
    .replace(/[^a-zA-Z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length >= 2) {
    return `${words[0][0]}${words[1][0]}`.toUpperCase();
  }
  return (words[0]?.slice(0, 2) ?? 'AD').toUpperCase();
}

export const AlbumCover3D: React.FC<AlbumCover3DProps> = ({
  title,
  artist,
  coverUrl,
  fallbackCoverUrl,
  variant,
  onZoom,
}) => {
  const [stage, setStage] = useState<'primary' | 'fallback' | 'svg'>(() =>
    coverUrl ? 'primary' : fallbackCoverUrl ? 'fallback' : 'svg'
  );

  useEffect(() => {
    setStage(coverUrl ? 'primary' : fallbackCoverUrl ? 'fallback' : 'svg');
  }, [coverUrl, fallbackCoverUrl]);

  const activeSrc =
    stage === 'primary' ? coverUrl : stage === 'fallback' ? fallbackCoverUrl : undefined;
  const caption = `${title} — ${artist}`;
  const initials = getInitials(title, artist);

  const handleError = () => {
    if (stage === 'primary' && fallbackCoverUrl) {
      setStage('fallback');
    } else {
      setStage('svg');
    }
  };

  const openCover = () => {
    if (onZoom && activeSrc) {
      onZoom(activeSrc, caption);
    }
  };

  const boxClass =
    variant === 'main'
      ? 'cover-hover-box main-hover-box noselect'
      : 'cover-hover-box alt-hover-box noselect';
  const imgClass = variant === 'main' ? 'cover main-cover' : 'cover alt-cover';

  const box = (
    <div
      className={boxClass}
      role="button"
      tabIndex={0}
      aria-label={`Ampliar capa de ${title}`}
      onClick={openCover}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openCover();
        }
      }}
    >
      <div className="cover-canvas">
        {TRACKERS.map((n) => (
          <div key={n} className={`tracker tr-${n}`} />
        ))}
        <div className="cover-card">
          {activeSrc ? (
            <img
              className={imgClass}
              src={activeSrc}
              alt={`Capa de ${title}`}
              loading={variant === 'main' ? undefined : 'lazy'}
              onError={handleError}
            />
          ) : (
            <svg viewBox="0 0 240 240" className={imgClass} aria-hidden="true">
              <defs>
                <linearGradient id={`cover-fb-${initials}`} x1="0" y1="0" x2="1" y2="1">
                  <stop offset="0%" stopColor="#691057" />
                  <stop offset="65%" stopColor="#38bcbd" />
                  <stop offset="100%" stopColor="#FFFA72" />
                </linearGradient>
              </defs>
              <rect width="240" height="240" rx="14" fill="#120916" />
              <rect width="240" height="240" rx="14" fill={`url(#cover-fb-${initials})`} fillOpacity="0.28" />
              <circle cx="120" cy="120" r="78" fill="rgba(18, 9, 22, 0.88)" />
              <circle cx="120" cy="120" r="60" stroke="rgba(56, 188, 189, 0.25)" strokeWidth="1.5" fill="none" />
              <circle cx="120" cy="120" r="42" stroke="rgba(255, 250, 114, 0.22)" strokeWidth="1.5" fill="none" />
              <circle cx="120" cy="120" r="24" fill="#691057" />
              <circle cx="120" cy="120" r="6" fill="#FFFA72" />
              <text
                x="20"
                y="214"
                fill="#FFFA72"
                fontFamily="Outfit, sans-serif"
                fontSize="22"
                fontWeight="700"
              >
                {initials}
              </text>
            </svg>
          )}
        </div>
      </div>
    </div>
  );

  if (variant === 'main') {
    return box;
  }
  return <div className="cover-wrap">{box}</div>;
};
