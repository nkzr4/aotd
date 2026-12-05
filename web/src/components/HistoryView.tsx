import React, { useEffect, useState } from 'react';
import { DailyRecommendation } from '../types';
import { RecommendationDetail } from './RecommendationDetail';

interface HistoryViewProps {
  history: DailyRecommendation[];
  selectedId: string | null;
  onSelectId: (id: string | null) => void;
  onDelete: (id: string) => void;
  onBackToGate: () => void;
}

const BACK_ICON = (
  <svg className="svgIcon" viewBox="4 4 16 16" aria-hidden="true">
    <path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2Z" />
  </svg>
);

const TRASH_ICON = (
  <svg viewBox="0 0 448 512" className="svgIcon" aria-hidden="true">
    <path d="M135.2 17.7L128 32H32C14.3 32 0 46.3 0 64S14.3 96 32 96H416c17.7 0 32-14.3 32-32s-14.3-32-32-32H320l-7.2-14.3C307.4 6.8 296.3 0 284.2 0H163.8c-12.1 0-23.2 6.8-28.6 17.7zM416 128H32L53.2 467c1.6 25.3 22.6 45 47.9 45H346.9c25.3 0 46.3-19.7 47.9-45L416 128z" />
  </svg>
);

export const HistoryView: React.FC<HistoryViewProps> = ({
  history,
  selectedId,
  onSelectId,
  onDelete,
  onBackToGate,
}) => {
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const selected = selectedId ? history.find((item) => item.id === selectedId) ?? null : null;

  useEffect(() => {
    if (!confirmDeleteId) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (!target?.closest('[data-history-confirm-row="true"]')) {
        setConfirmDeleteId(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setConfirmDeleteId(null);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [confirmDeleteId]);

  if (selected) {
    return (
      <RecommendationDetail
        recommendation={selected}
        onBack={() => onSelectId(null)}
        backLabel="Histórico"
      />
    );
  }

  return (
    <main className="container">
      <header className="masthead">
        <div className="masthead-brand">
          <span className="masthead-kicker">Histórico</span>
          <span className="date-badge">
            {history.length} {history.length === 1 ? 'dia registrado' : 'dias registrados'}
          </span>
        </div>

        <div className="header-actions">
          <button
            type="button"
            className="morph-btn"
            style={{ '--btn-w': '126px' } as React.CSSProperties}
            data-label="Voltar"
            aria-label="Voltar"
            title="Voltar"
            onClick={onBackToGate}
          >
            {BACK_ICON}
          </button>
        </div>
      </header>

      {history.length === 0 ? (
        <section className="editorial-panel">
          <h2 className="panel-heading">Nenhum dia gerado ainda</h2>
          <p>
            Clique em &ldquo;Qual o álbum do dia?&rdquo; na tela inicial para gerar a sua
            recomendação diária.
          </p>
        </section>
      ) : (
        <div className="history-list">
          {history.map((item) => {
            const score = item.mainAlbum.scores.total;
            const tier = score >= 90 ? 'high' : score >= 80 ? 'mid' : 'base';
            const isConfirming = confirmDeleteId === item.id;
            return (
              <div
                key={item.id}
                className={`history-row ${isConfirming ? 'is-confirming-delete' : ''}`}
                data-history-confirm-row={isConfirming ? 'true' : undefined}
              >
                <button
                  type="button"
                  className="history-open-btn"
                  onClick={() => {
                    if (isConfirming) {
                      setConfirmDeleteId(null);
                      return;
                    }
                    onSelectId(item.id);
                  }}
                >
                  <div className="history-thumb">
                    {item.mainAlbum.coverUrl && (
                      <img
                        src={item.mainAlbum.coverUrl}
                        alt={`Capa de ${item.mainAlbum.title}`}
                        loading="lazy"
                        onError={(e) => {
                          e.currentTarget.style.display = 'none';
                        }}
                      />
                    )}
                  </div>
                  <div className="history-info">
                    <div className="history-date">{item.date}</div>
                    <div className="history-album-title">{item.mainAlbum.title}</div>
                    <div className="history-album-sub">
                      {item.mainAlbum.artists.join(', ')}
                      {item.mainAlbum.releaseYear ? ` · ${item.mainAlbum.releaseYear}` : ''} · +2
                      alternativas
                    </div>
                  </div>
                  <span className={`score-pill tier-${tier}`}>{score}/100</span>
                </button>

                <div className="history-delete-actions">
                  <button
                    type="button"
                    className={`morph-btn morph-btn-sm history-delete-btn ${
                      isConfirming ? 'morph-btn-confirm is-expanded' : 'morph-btn-danger'
                    }`}
                    style={{ '--btn-w': isConfirming ? '130px' : '122px' } as React.CSSProperties}
                    data-label={isConfirming ? 'Confirmar' : 'Remover'}
                    aria-label={
                      isConfirming
                        ? `Confirmar remoção de ${item.mainAlbum.title}`
                        : `Remover ${item.mainAlbum.title} do histórico`
                    }
                    title={isConfirming ? 'Confirmar remoção' : 'Remover'}
                    onClick={() => {
                      if (isConfirming) {
                        onDelete(item.id);
                        setConfirmDeleteId(null);
                      } else {
                        setConfirmDeleteId(item.id);
                      }
                    }}
                  >
                    {TRASH_ICON}
                  </button>
                  {isConfirming && (
                    <button
                      type="button"
                      className="history-cancel-btn"
                      aria-label="Cancelar remoção"
                      onClick={() => setConfirmDeleteId(null)}
                    >
                      Cancelar
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </main>
  );
};
