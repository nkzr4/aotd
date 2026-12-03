import React, { useEffect, useState } from 'react';
import { DailyRecommendation } from '../types';

interface HistoryModalProps {
  history: DailyRecommendation[];
  activeId: string | null;
  open: boolean;
  onSelectId: (id: string) => void;
  onDelete: (id: string) => void;
  onClose: () => void;
}

const TRASH_ICON = (
  <svg viewBox="0 0 448 512" className="svgIcon" aria-hidden="true">
    <path d="M135.2 17.7L128 32H32C14.3 32 0 46.3 0 64S14.3 96 32 96H416c17.7 0 32-14.3 32-32s-14.3-32-32-32H320l-7.2-14.3C307.4 6.8 296.3 0 284.2 0H163.8c-12.1 0-23.2 6.8-28.6 17.7zM416 128H32L53.2 467c1.6 25.3 22.6 45 47.9 45H346.9c25.3 0 46.3-19.7 47.9-45L416 128z" />
  </svg>
);

export const HistoryModal: React.FC<HistoryModalProps> = ({
  history,
  activeId,
  open,
  onSelectId,
  onDelete,
  onClose,
}) => {
  const [exiting, setExiting] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setExiting(false);
    setConfirmDeleteId(null);
  }, [open]);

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

  return (
    <div
      className={`floating-overlay ${exiting ? 'is-exiting' : ''}`}
      onClick={handleClose}
      role="presentation"
    >
      <div
        className={`history-modal ${exiting ? 'is-exiting' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="history-modal-title"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          className="floating-toast-close"
          onClick={handleClose}
          aria-label="Fechar histórico"
        >
          &times;
        </button>

        <div className="history-modal-head">
          <span id="history-modal-title" className="masthead-kicker">
            Histórico
          </span>
          <span className="date-badge">
            {history.length} {history.length === 1 ? 'dia registrado' : 'dias registrados'}
          </span>
        </div>

        {history.length === 0 ? (
          <p className="history-modal-empty">Nenhum dia gerado ainda.</p>
        ) : (
          <div className="history-modal-list">
            {history.map((item) => {
              const score = item.mainAlbum.scores.total;
              const tier = score >= 90 ? 'high' : score >= 80 ? 'mid' : 'base';
              const isCurrent = item.id === activeId;
              return (
                <div
                  key={item.id}
                  className={`history-row ${isCurrent ? 'is-current' : ''}`}
                >
                  <button
                    type="button"
                    className="history-open-btn"
                    onClick={() => {
                      if (!isCurrent) {
                        onSelectId(item.id);
                      }
                      handleClose();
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
                      <div className="history-date">
                        {item.date}
                        {isCurrent ? ' · Tocando' : ''}
                      </div>
                      <div className="history-album-title">{item.mainAlbum.title}</div>
                      <div className="history-album-sub">
                        {item.mainAlbum.artists.join(', ')}
                        {item.mainAlbum.releaseYear ? ` · ${item.mainAlbum.releaseYear}` : ''}
                      </div>
                    </div>
                    <span className={`score-pill tier-${tier}`}>{score}/100</span>
                  </button>

                  {confirmDeleteId === item.id ? (
                    <button
                      type="button"
                      className="morph-btn morph-btn-sm morph-btn-confirm"
                      style={{ '--btn-w': '120px' } as React.CSSProperties}
                      data-label="Confirmar"
                      aria-label={`Confirmar remoção de ${item.mainAlbum.title}`}
                      title="Confirmar remoção"
                      onClick={() => {
                        onDelete(item.id);
                        setConfirmDeleteId(null);
                      }}
                    >
                      {TRASH_ICON}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="morph-btn morph-btn-sm morph-btn-danger"
                      style={{ '--btn-w': '112px' } as React.CSSProperties}
                      data-label="Remover"
                      aria-label={`Remover ${item.mainAlbum.title} do histórico`}
                      title="Remover"
                      onClick={() => setConfirmDeleteId(item.id)}
                    >
                      {TRASH_ICON}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
