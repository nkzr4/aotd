import React, { useEffect, useRef, useState } from 'react';
import { DailyRecommendation } from '../types';
import { AlbumCover3D } from './AlbumCover3D';
import { CoverLightbox } from './CoverLightbox';
import { ScoreRing } from './ScoreRing';
import { SpotifyAutoplayEmbed } from './SpotifyAutoplayEmbed';
import { StoryExportModal } from './StoryExportModal';

interface RecommendationDetailProps {
  recommendation: DailyRecommendation;
  onOpenHistory?: () => void;
  onBack?: () => void;
  backLabel?: string;
}

function scoreTier(score: number): 'high' | 'mid' | 'base' {
  if (score >= 90) return 'high';
  if (score >= 80) return 'mid';
  return 'base';
}

function splitCriticBadges(raw: string): string[] {
  return raw
    .split(/\s*[·;]\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
}

const EXPORT_ICON = (
  <svg className="svgIcon" viewBox="4 1 16 22" aria-hidden="true">
    <path d="M16 5l-1.42 1.42-1.59-1.59V16h-1.98V4.83L9.42 6.42 8 5l4-4 4 4Zm4 5v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2h3v2H6v11h12V10h-3V8h3a2 2 0 0 1 2 2Z" />
  </svg>
);

const HISTORY_ICON = (
  <svg className="svgIcon" viewBox="1 3 21 18" aria-hidden="true">
    <path d="M13 3a9 9 0 0 0-9 9H1l3.89 3.89.07.14L9 12H6c0-3.87 3.13-7 7-7s7 3.13 7 7-3.13 7-7 7c-1.93 0-3.68-.79-4.94-2.06l-1.42 1.42A8.954 8.954 0 0 0 13 21a9 9 0 0 0 0-18Zm-1 5v5l4.28 2.54.72-1.21-3.5-2.08V8H12Z" />
  </svg>
);

const BACK_ICON = (
  <svg className="svgIcon" viewBox="4 4 16 16" aria-hidden="true">
    <path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2Z" />
  </svg>
);

export const RecommendationDetail: React.FC<RecommendationDetailProps> = ({
  recommendation,
  onOpenHistory,
  onBack,
  backLabel = 'Voltar',
}) => {
  const { mainAlbum, alternatives, profileSnapshot } = recommendation;
  const containerRef = useRef<HTMLElement | null>(null);
  const heroShellRef = useRef<HTMLElement | null>(null);
  const bentoRef = useRef<HTMLDivElement | null>(null);

  const [detailsOpen, setDetailsOpen] = useState(false);
  const [detailsAnimKey, setDetailsAnimKey] = useState(0);
  const [barWidthPct, setBarWidthPct] = useState(0);
  const [exportOpen, setExportOpen] = useState(false);
  const [lightbox, setLightbox] = useState<{ src: string; caption: string } | null>(null);

  const sharedGenres = new Set(
    profileSnapshot.top7dGenres
      .map((g) => g.toLowerCase())
      .filter((g) => profileSnapshot.topLongTermGenres.map((l) => l.toLowerCase()).includes(g))
  );

  const criticBadges = splitCriticBadges(mainAlbum.criticalSources);
  const otherAlbums = (mainAlbum.otherAlbums ?? []).slice(0, 3);

  // Sync editorial-bento height to hero-shell and alt-card row heights on desktop (matching save_recommendation.py)
  useEffect(() => {
    let raf = 0;
    const syncLayoutNow = () => {
      raf = 0;
      const rootEl = containerRef.current;
      const heroEl = heroShellRef.current;
      const bentoEl = bentoRef.current;

      if (heroEl && bentoEl) {
        bentoEl.style.height = '';
        bentoEl.classList.remove('is-constrained');
        if (window.innerWidth > 960) {
          const heroH = Math.round(heroEl.getBoundingClientRect().height);
          if (heroH >= 540) {
            if (bentoEl.scrollHeight > heroH + 1) {
              bentoEl.classList.add('is-constrained');
            }
            bentoEl.style.height = `${heroH}px`;
          }
        }
      }

      if (rootEl) {
        const altCards = Array.from(rootEl.querySelectorAll('.alt-grid .alt-card'));
        const altSelectors = ['.alt-title', '.alt-subtitle', '.chips', '.meta-line'];
        for (const sel of altSelectors) {
          for (const card of altCards) {
            const el = card.querySelector<HTMLElement>(sel);
            if (el) el.style.minHeight = '';
          }
        }
        if (window.innerWidth > 680 && altCards.length > 1) {
          for (const sel of altSelectors) {
            const els = altCards
              .map((c) => c.querySelector<HTMLElement>(sel))
              .filter((el): el is HTMLElement => Boolean(el));
            if (els.length < 2) continue;
            let maxH = 0;
            for (const el of els) {
              const h = el.getBoundingClientRect().height;
              if (h > maxH) maxH = h;
            }
            if (maxH > 0) {
              const target = `${Math.ceil(maxH)}px`;
              for (const el of els) {
                el.style.minHeight = target;
              }
            }
          }
        }
      }
    };

    const scheduleSync = () => {
      if (raf) cancelAnimationFrame(raf);
      raf = requestAnimationFrame(syncLayoutNow);
    };

    scheduleSync();
    window.addEventListener('resize', scheduleSync);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && heroShellRef.current) {
      ro = new ResizeObserver(scheduleSync);
      ro.observe(heroShellRef.current);
    }

    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener('resize', scheduleSync);
      ro?.disconnect();
    };
  }, [recommendation.id]);

  // Animate breakdown total bar when <details> opens
  useEffect(() => {
    if (!detailsOpen) {
      setBarWidthPct(0);
      return;
    }
    const id = requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        setBarWidthPct(Math.max(0, Math.min(100, mainAlbum.scores.total)));
      });
    });
    return () => cancelAnimationFrame(id);
  }, [detailsOpen, mainAlbum.scores.total]);

  const renderSpotifySlot = (
    spotifyAlbumId: string | undefined,
    spotifyUrl: string,
    title: string,
    artist: string,
    autoplay = false
  ) => {
    if (spotifyAlbumId) {
      if (autoplay) {
        return <SpotifyAutoplayEmbed albumId={spotifyAlbumId} title={title} />;
      }
      return (
        <div className="embed-slot">
          <iframe
            src={`https://open.spotify.com/embed/album/${spotifyAlbumId}?utm_source=generator&theme=0`}
            width="100%"
            height="352"
            frameBorder="0"
            allow="autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture"
            loading="lazy"
            title={`Prévia no Spotify: ${title}`}
          />
          <span className="embed-tint" aria-hidden="true" />
        </div>
      );
    }

    return (
      <div className="embed-slot">
        <a
          className="embed-fallback-link"
          href={spotifyUrl}
          target="_blank"
          rel="noopener noreferrer"
        >
          <div className="embed-fallback-meta">
            <span className="embed-fallback-title">{title}</span>
            <span className="embed-fallback-sub">Buscar álbum de {artist} no Spotify</span>
          </div>
          <span className="embed-fallback-pill">Ouvir no Spotify</span>
        </a>
      </div>
    );
  };

  return (
    <main className="container" id="aotd-content" ref={containerRef}>
      <header className="masthead">
        <div className="masthead-brand">
          <span className="masthead-kicker">Álbum do Dia</span>
          <span className="date-badge">{recommendation.date}</span>
        </div>

        <div className="header-actions">
          {onBack && (
            <button
              type="button"
              className="morph-btn"
              style={{ '--btn-w': '136px' } as React.CSSProperties}
              data-label={backLabel}
              aria-label={backLabel}
              title={backLabel}
              onClick={onBack}
            >
              {BACK_ICON}
            </button>
          )}
          {onOpenHistory && (
            <button
              type="button"
              className="morph-btn"
              style={{ '--btn-w': '138px' } as React.CSSProperties}
              data-label="Histórico"
              aria-label="Histórico"
              title="Histórico"
              onClick={onOpenHistory}
            >
              {HISTORY_ICON}
            </button>
          )}
          <button
            type="button"
            id="export-story"
            className="morph-btn"
            style={{ '--btn-w': '164px' } as React.CSSProperties}
            data-label="Exportar álbum"
            aria-label="Exportar álbum"
            title="Exportar álbum"
            onClick={() => setExportOpen(true)}
          >
            {EXPORT_ICON}
          </button>
        </div>
      </header>

      <div className="album-showcase">
        <section className="hero-shell" ref={heroShellRef}>
          {mainAlbum.coverUrl && (
            <div
              className="ambient-bg"
              style={{ backgroundImage: `url('${mainAlbum.coverUrl.replace(/'/g, '%27')}')` }}
              aria-hidden="true"
            />
          )}

          <div className="hero-grid">
            <AlbumCover3D
              title={mainAlbum.title}
              artist={mainAlbum.artists.join(', ')}
              coverUrl={mainAlbum.coverUrl}
              fallbackCoverUrl={mainAlbum.fallbackCoverUrl}
              variant="main"
              onZoom={(src, caption) => setLightbox({ src, caption })}
            />

            <div className="hero-info">
              <div className="hero-top-row">
                <div className="hero-titles">
                  <span className="hero-kicker">Álbum do Dia</span>
                  <h1 className="hero-title">{mainAlbum.title}</h1>
                  <p className="hero-meta-line">
                    {mainAlbum.artists.join(', ')} · {mainAlbum.releaseYear ?? '—'} ·{' '}
                    {mainAlbum.totalTracks ?? '—'} faixas
                  </p>
                </div>
                <ScoreRing value={mainAlbum.scores.total} max={100} variant="hero" animateKey={recommendation.id} />
              </div>

              {mainAlbum.genres.length > 0 && (
                <div className="chips">
                  {mainAlbum.genres.map((g) => (
                    <span key={g} className="chip">
                      {g}
                    </span>
                  ))}
                </div>
              )}

              {criticBadges.length > 0 && (
                <div className="critic-row" aria-label="Recepção Crítica">
                  {criticBadges.map((badge) => (
                    <span key={badge} className="critic-badge">
                      {badge}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>

          {renderSpotifySlot(
            mainAlbum.spotifyAlbumId,
            mainAlbum.spotifyUrl,
            mainAlbum.title,
            mainAlbum.artists.join(', '),
            true
          )}
        </section>

        <div className="editorial-bento" ref={bentoRef}>
          {mainAlbum.albumBriefing && (
            <section className="editorial-panel briefing-panel">
              <h2 className="panel-heading">Sobre o Álbum</h2>
              <p>{mainAlbum.albumBriefing}</p>
            </section>
          )}

          {mainAlbum.artistBriefing && (
            <section className="editorial-panel briefing-panel">
              <h2 className="panel-heading">Sobre o Artista</h2>
              <p>{mainAlbum.artistBriefing}</p>
            </section>
          )}

          <section className="editorial-panel other-albums-panel">
            <h2 className="panel-heading">Outros Álbuns do Artista</h2>
            {otherAlbums.length === 0 ? (
              <p className="other-empty">Nenhum outro álbum de estúdio catalogado para este artista.</p>
            ) : (
              <div className="other-albums-grid">
                {otherAlbums.map((alb) => (
                  <a
                    key={alb.albumId}
                    className="other-album-tile"
                    href={alb.spotifyUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {alb.coverUrl ? (
                      <img
                        className="other-cover"
                        src={alb.coverUrl}
                        alt={`Capa de ${alb.title}`}
                        loading="lazy"
                        onError={(e) => {
                          e.currentTarget.style.display = 'none';
                        }}
                      />
                    ) : (
                      <div className="other-cover placeholder" />
                    )}
                    <div className="other-meta">
                      <div className="other-title">{alb.title}</div>
                      <div className="other-year">{alb.releaseYear}</div>
                    </div>
                  </a>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>

      <section className="editorial-panel breakdown-panel">
        <details
          className="score-details"
          open={detailsOpen}
          onToggle={(e) => {
            const nextOpen = e.currentTarget.open;
            setDetailsOpen(nextOpen);
            if (nextOpen) {
              setDetailsAnimKey((k) => k + 1);
            }
          }}
        >
          <summary className="details-summary">
            <span className="panel-heading">Breakdown da Pontuação</span>
            <span className="summary-hint" />
          </summary>

          <div className="criteria-list">
            <div className="criteria-item criteria-circular">
              <ScoreRing
                value={mainAlbum.scores.genreFusionAffinity}
                max={35}
                variant="mini"
                animateKey={detailsAnimKey}
              />
              <div className="criteria-copy">
                <div className="criteria-name">Afinidade de Gênero &amp; Fusão</div>
                <p className="criteria-note">{mainAlbum.scores.genreFusionNote}</p>
              </div>
            </div>

            <div className="criteria-item criteria-circular">
              <ScoreRing
                value={mainAlbum.scores.criticalAcclaim}
                max={30}
                variant="mini"
                animateKey={detailsAnimKey}
              />
              <div className="criteria-copy">
                <div className="criteria-name">Avaliação Crítica / Comunidade</div>
                <p className="criteria-note">{mainAlbum.scores.criticalNote}</p>
              </div>
            </div>

            <div className="criteria-item criteria-circular">
              <ScoreRing
                value={mainAlbum.scores.contemporaneity}
                max={20}
                variant="mini"
                animateKey={detailsAnimKey}
              />
              <div className="criteria-copy">
                <div className="criteria-name">Contemporaneidade</div>
                <p className="criteria-note">{mainAlbum.scores.contemporaneityNote}</p>
              </div>
            </div>

            <div className="criteria-item criteria-circular">
              <ScoreRing
                value={mainAlbum.scores.novelty}
                max={15}
                variant="mini"
                animateKey={detailsAnimKey}
              />
              <div className="criteria-copy">
                <div className="criteria-name">Novidade &amp; Descoberta</div>
                <p className="criteria-note">{mainAlbum.scores.noveltyNote}</p>
              </div>
            </div>

            <div className="criteria-item total-item">
              <div className="criteria-top">
                <span className="criteria-name">
                  <strong>Total Final</strong>
                </span>
                <span className="criteria-val">
                  <strong>{mainAlbum.scores.total}</strong> / 100
                </span>
              </div>
              <div className="bar-track" aria-hidden="true">
                <div className="bar-fill total-fill" style={{ width: `${barWidthPct}%` }} />
              </div>
            </div>
          </div>
        </details>
      </section>

      {(profileSnapshot.top7dGenres.length > 0 || profileSnapshot.topLongTermGenres.length > 0) && (
        <section className="moment-section">
          <div className="section-head moment-section-head">
            <div className="moment-title-group">
              <h2>Seu Momento Musical</h2>
              <p className="moment-sub">Últimos 7 Dias vs. Histórico</p>
            </div>
            {sharedGenres.size > 0 && (
              <span className="shared-legend">
                <span className="shared-dot" aria-hidden="true" />
                Estilo em comum
              </span>
            )}
          </div>

          <div className="moment-band">
            <div className="moment-grid">
              {profileSnapshot.top7dGenres.length > 0 && (
                <div className="moment-col">
                  <div className="moment-label">Últimos 7 dias</div>
                  <div className="chips">
                    {profileSnapshot.top7dGenres.map((g) => (
                      <span
                        key={g}
                        className={sharedGenres.has(g.toLowerCase()) ? 'chip chip-shared' : 'chip'}
                      >
                        {g}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {profileSnapshot.topLongTermGenres.length > 0 && (
                <div className="moment-col">
                  <div className="moment-label">Histórico</div>
                  <div className="chips">
                    {profileSnapshot.topLongTermGenres.map((g) => (
                      <span
                        key={g}
                        className={sharedGenres.has(g.toLowerCase()) ? 'chip chip-shared' : 'chip'}
                      >
                        {g}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </section>
      )}

      <section className="alternatives">
        <div className="section-head">
          <h2>Sugestões Alternativas</h2>
        </div>

        <div className="alt-grid">
          {alternatives.map((alt) => {
            const tier = scoreTier(alt.scores.total);
            const artistStr = alt.artists.join(', ');
            return (
              <article key={alt.albumId} className="alt-card">
                <div className="alt-head">
                  <span className={`score-pill tier-${tier}`}>{alt.scores.total}/100</span>
                </div>
                <h3 className="alt-title">{alt.title}</h3>
                <p className="alt-subtitle">
                  {artistStr} · {alt.releaseYear ?? '—'}
                </p>

                <AlbumCover3D
                  title={alt.title}
                  artist={artistStr}
                  coverUrl={alt.coverUrl}
                  fallbackCoverUrl={alt.fallbackCoverUrl}
                  variant="alt"
                  onZoom={(src, caption) => setLightbox({ src, caption })}
                />

                {alt.genres.length > 0 && (
                  <div className="chips">
                    {alt.genres.map((g) => (
                      <span key={g} className="chip">
                        {g}
                      </span>
                    ))}
                  </div>
                )}

                {alt.rationale && (
                  <p className="meta-line">
                    <strong>Por que está aqui:</strong> {alt.rationale}
                  </p>
                )}

                {alt.miniBriefing && <p className="briefing-text">{alt.miniBriefing}</p>}

                {renderSpotifySlot(alt.spotifyAlbumId, alt.spotifyUrl, alt.title, artistStr)}
              </article>
            );
          })}
        </div>
      </section>

      <footer className="detail-footer">
        <a
          className="site-credit-link"
          href="https://www.instagram.com/nk___sena/"
          target="_blank"
          rel="noopener noreferrer"
          title="Meu Instagram"
          aria-label="Meu Instagram (@nkzr4)"
        >
          @nkzr4
        </a>
      </footer>

      <StoryExportModal
        recommendation={recommendation}
        open={exportOpen}
        onClose={() => setExportOpen(false)}
      />

      <CoverLightbox
        src={lightbox?.src ?? null}
        caption={lightbox?.caption ?? ''}
        onClose={() => setLightbox(null)}
      />
    </main>
  );
};
