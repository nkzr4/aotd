import React, { useEffect, useState } from 'react';
import {
  isMobileDevice,
  renderStoryCardJpeg,
  resolveStoryAlbums,
  StoryRenderResult,
} from '../services/storyCardRenderer';
import { DailyRecommendation } from '../types';

interface StoryExportModalProps {
  recommendation: DailyRecommendation;
  open: boolean;
  onClose: () => void;
}

const DOWNLOAD_ICON = (
  <svg viewBox="4 4 16 16" aria-hidden="true">
    <path d="M13 4v8.17l2.59-2.58L17 11l-5 5-5-5 1.41-1.41L11 12.17V4h2ZM4 18h16v2H4v-2Z" />
  </svg>
);

const INSTAGRAM_ICON = (
  <svg viewBox="2 2 20 20" aria-hidden="true">
    <path d="M7.8 2h8.4A5.8 5.8 0 0 1 22 7.8v8.4a5.8 5.8 0 0 1-5.8 5.8H7.8A5.8 5.8 0 0 1 2 16.2V7.8A5.8 5.8 0 0 1 7.8 2Zm-.2 2A3.6 3.6 0 0 0 4 7.6v8.8C4 18.39 5.61 20 7.6 20h8.8a3.6 3.6 0 0 0 3.6-3.6V7.6C20 5.61 18.39 4 16.4 4H7.6Zm9.65 1.5a1.25 1.25 0 1 1 0 2.5 1.25 1.25 0 0 1 0-2.5ZM12 7a5 5 0 1 1 0 10 5 5 0 0 1 0-10Zm0 2a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z" />
  </svg>
);

function triggerBlobDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const StoryExportModal: React.FC<StoryExportModalProps> = ({
  recommendation,
  open,
  onClose,
}) => {
  const [exiting, setExiting] = useState(false);
  const [rendering, setRendering] = useState(false);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [story, setStory] = useState<StoryRenderResult | null>(null);
  const [savedFeedback, setSavedFeedback] = useState(false);
  const [shareHint, setShareHint] = useState<string | null>(null);
  const [retrySeed, setRetrySeed] = useState(0);
  const [featuredIndex, setFeaturedIndex] = useState(0);

  const albumChoices = [
    {
      index: 0,
      title: recommendation.mainAlbum.title,
      artist: recommendation.mainAlbum.artists[0] ?? '',
      coverUrl: recommendation.mainAlbum.coverUrl || recommendation.mainAlbum.fallbackCoverUrl || '',
      badge: 'Principal',
    },
    ...recommendation.alternatives.slice(0, 2).map((alt, idx) => ({
      index: idx + 1,
      title: alt.title,
      artist: alt.artists[0] ?? '',
      coverUrl: alt.coverUrl || alt.fallbackCoverUrl || '',
      badge: `Alt. ${idx + 1}`,
    })),
  ];
  const { featured } = resolveStoryAlbums(recommendation, featuredIndex);

  useEffect(() => {
    if (!open) return;
    setFeaturedIndex(0);
    setStory(null);
  }, [open, recommendation.id]);

  useEffect(() => {
    if (!open) return;
    setExiting(false);
    setSavedFeedback(false);
    setShareHint(null);
    setRenderError(null);
    setRendering(true);

    let cancelled = false;
    renderStoryCardJpeg(recommendation, featuredIndex)
      .then((res) => {
        if (cancelled) return;
        setStory(res);
      })
      .catch((err) => {
        if (cancelled) return;
        setRenderError(
          err instanceof Error
            ? err.message
            : 'Não foi possível gerar a imagem do Álbum do Dia.'
        );
      })
      .finally(() => {
        if (!cancelled) setRendering(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, recommendation.id, featuredIndex, retrySeed]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        handleClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  if (!open) return null;

  const handleClose = () => {
    if (exiting) return;
    setExiting(true);
    window.setTimeout(() => {
      onClose();
    }, 220);
  };

  const handleSave = () => {
    if (!story) return;
    triggerBlobDownload(story.blob, story.fileName);
    setSavedFeedback(true);
    setShareHint('Imagem JPG salva com sucesso.');
    window.setTimeout(() => setSavedFeedback(false), 1800);
  };

  const handleShareInstagram = async () => {
    if (!story) return;
    const mobile = isMobileDevice();

    if (mobile) {
      const nav = navigator as Navigator & {
        canShare?: (data: ShareData) => boolean;
      };
      try {
        const file = new File([story.blob], story.fileName, { type: 'image/jpeg' });
        if (nav.share && (!nav.canShare || nav.canShare({ files: [file] }))) {
          await nav.share({
            files: [file],
            title: `Álbum do Dia — ${featured.title}`,
            text: `${featured.title} (${featured.artists.join(', ')})`,
          });
          setShareHint('Compartilhamento aberto. Selecione Instagram Stories.');
          return;
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
      }

      setShareHint('Abrindo Instagram Stories...');
      window.location.href = 'instagram://story-camera';
      window.setTimeout(() => {
        if (document.visibilityState === 'visible') {
          window.open('https://www.instagram.com/', '_blank', 'noopener,noreferrer');
        }
      }, 1300);
      return;
    }

    // Desktop browsers cannot invoke native mobile SDK intents without a download step
    window.open('https://www.instagram.com/', '_blank', 'noopener,noreferrer');
    setShareHint('Instagram aberto no navegador. Use "Salvar imagem" acima se ainda não baixou o JPG.');
  };

  return (
    <div
      className={`floating-overlay ${exiting ? 'is-exiting' : ''}`}
      onClick={handleClose}
      role="presentation"
    >
      <div
        className={`export-modal ${exiting ? 'is-exiting' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="export-modal-title"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          className="floating-toast-close"
          onClick={handleClose}
          aria-label="Fechar exportação"
        >
          &times;
        </button>

        <div className="export-modal-grid">
          <div className="export-preview-frame">
            {renderError ? (
              <div className="export-preview-state export-preview-error">
                <p>{renderError}</p>
                <button
                  type="button"
                  className="slide-btn slide-btn-export noselect"
                  onClick={() => setRetrySeed((s) => s + 1)}
                >
                  <span className="text">Tentar novamente</span>
                  <span className="icon">{DOWNLOAD_ICON}</span>
                </button>
              </div>
            ) : story ? (
              <>
                <img
                  src={story.dataUrl}
                  alt={`Prévia do Stories: ${featured.title}`}
                  className="export-preview-img"
                />
                {rendering && (
                  <div className="export-preview-refreshing" aria-hidden="true">
                    <div className="loader">
                      <span className="loader-text">loading</span>
                      <span className="load" />
                    </div>
                  </div>
                )}
              </>
            ) : (
              <div className="export-preview-state">
                <div className="loader">
                  <span className="loader-text">loading</span>
                  <span className="load" />
                </div>
              </div>
            )}
          </div>

          <div className="export-actions-col">
            <span className="floating-toast-tag">Exportar Stories</span>
            <h2 id="export-modal-title" className="export-title">
              Exportar Álbum do Dia
            </h2>
            <p className="export-sub">Formato Instagram Stories (1080 &times; 1920 px &middot; JPG)</p>

            {albumChoices.length > 1 && (
              <div className="export-picker">
                <span className="export-picker-label">Álbum em destaque</span>
                <div className="export-picker-grid" role="group" aria-label="Escolher álbum em destaque">
                  {albumChoices.map((choice) => {
                    const isSelected = featuredIndex === choice.index;
                    return (
                      <button
                        key={choice.index}
                        type="button"
                        className={`export-picker-item ${isSelected ? 'is-selected' : ''}`}
                        aria-pressed={isSelected}
                        onClick={() => setFeaturedIndex(choice.index)}
                      >
                        {choice.coverUrl ? (
                          <img
                            src={choice.coverUrl}
                            alt=""
                            className="export-picker-thumb"
                          />
                        ) : (
                          <span className="export-picker-thumb export-picker-thumb-empty" aria-hidden="true" />
                        )}
                        <span className="export-picker-meta">
                          <span className="export-picker-title">{choice.title}</span>
                          <span className="export-picker-artist">{choice.artist}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="export-buttons">
              <button
                type="button"
                className="slide-btn slide-btn-export noselect"
                disabled={rendering || !story}
                onClick={handleSave}
              >
                <span className="text">{savedFeedback ? 'Imagem salva!' : 'Salvar imagem'}</span>
                <span className="icon">{DOWNLOAD_ICON}</span>
              </button>

              <button
                type="button"
                className="slide-btn slide-btn-instagram noselect"
                disabled={rendering || !story}
                onClick={() => void handleShareInstagram()}
              >
                <span className="text">Compartilhar no Instagram</span>
                <span className="icon">{INSTAGRAM_ICON}</span>
              </button>
            </div>

            {shareHint && <p className="export-hint">{shareHint}</p>}
          </div>
        </div>
      </div>
    </div>
  );
};
