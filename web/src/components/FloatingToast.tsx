import React, { useEffect, useState } from 'react';

export interface FloatingNotice {
  tag?: string;
  message: string;
}

interface FloatingToastProps {
  notice: FloatingNotice | null;
  onDismiss: () => void;
}

export const FloatingToast: React.FC<FloatingToastProps> = ({ notice, onDismiss }) => {
  const [exiting, setExiting] = useState(false);

  useEffect(() => {
    setExiting(false);
  }, [notice]);

  useEffect(() => {
    if (!notice) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        handleClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  if (!notice) return null;

  const handleClose = () => {
    if (exiting) return;
    setExiting(true);
    window.setTimeout(() => {
      onDismiss();
    }, 220);
  };

  return (
    <div
      className={`floating-overlay ${exiting ? 'is-exiting' : ''}`}
      onClick={handleClose}
      role="presentation"
    >
      <div
        className={`floating-toast ${exiting ? 'is-exiting' : ''}`}
        role="alertdialog"
        aria-modal="true"
        aria-live="assertive"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          className="floating-toast-close"
          onClick={handleClose}
          aria-label="Fechar aviso"
        >
          &times;
        </button>
        {notice.tag && <span className="floating-toast-tag">{notice.tag}</span>}
        <p className="floating-toast-msg">{notice.message}</p>
      </div>
    </div>
  );
};
