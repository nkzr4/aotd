import React, { useEffect } from 'react';

interface CoverLightboxProps {
  src: string | null;
  caption: string;
  onClose: () => void;
}

export const CoverLightbox: React.FC<CoverLightboxProps> = ({ src, caption, onClose }) => {
  useEffect(() => {
    if (!src) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [src, onClose]);

  if (!src) return null;

  return (
    <div
      id="lightbox"
      className="lightbox"
      role="dialog"
      aria-modal="true"
      aria-label="Capa ampliada"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="lightbox-inner">
        <button
          type="button"
          id="lightbox-close"
          className="lightbox-close"
          onClick={onClose}
          aria-label="Fechar"
        >
          &times;
        </button>
        <img id="lightbox-img" src={src} alt={caption || 'Capa do álbum'} />
        {caption && (
          <div id="lightbox-caption" className="lightbox-caption">
            {caption}
          </div>
        )}
      </div>
    </div>
  );
};
