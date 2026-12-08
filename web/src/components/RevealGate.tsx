import React, { useEffect, useRef, useState } from 'react';
import { isSpotifyOAuthConfigured, startSpotifyOAuth } from '../services/spotifyOAuth';
import { AllowlistTicketView } from '../types';
import { formatCountdownMmSs, getTicketCountdownMaxSeconds } from './AllowlistModal';

interface RevealGateProps {
  isAuthenticated: boolean;
  isAuthenticating?: boolean;
  isLoading: boolean;
  resetKey?: number;
  historyCount?: number;
  hideGateContent?: boolean;
  allowlistTicket?: AllowlistTicketView | null;
  allowlistNeeded?: boolean;
  onOpenAllowlistModal?: () => void;
  onDismissAllowlistTicket?: () => void;
  onCancelLoading?: () => void;
  onReveal: () => void;
  onOpenHistory?: () => void;
  onDisconnect: () => void;
  onError: (message: string) => void;
}

function renderGateChars(text: string): React.ReactNode {
  return Array.from(text).map((ch, idx) => {
    const style = { '--i': idx + 1 } as React.CSSProperties;
    if (ch === ' ') {
      return (
        <span key={idx} className="gate-space" data-label=" " style={style}>
          &nbsp;
        </span>
      );
    }
    return (
      <span key={idx} data-label={ch} style={style}>
        {ch}
      </span>
    );
  });
}

const SPOTIFY_ICON = (
  <svg className="svgIcon" viewBox="0 0 24 24" aria-hidden="true">
    <path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm4.58 14.42a.62.62 0 0 1-.86.2c-2.36-1.44-5.32-1.76-8.82-.96a.62.62 0 1 1-.28-1.22c3.82-.88 7.1-.5 9.76 1.12.3.18.38.56.2.86Zm1.22-2.72a.78.78 0 0 1-1.08.26c-2.7-1.66-6.82-2.14-10.02-1.17a.78.78 0 1 1-.46-1.49c3.65-1.1 8.19-.57 11.3 1.34.37.23.48.71.26 1.06Zm.1-2.83c-3.24-1.92-8.58-2.1-11.68-1.16a.94.94 0 1 1-.54-1.8c3.56-1.08 9.46-.87 13.18 1.34a.94.94 0 0 1-.96 1.62Z" />
  </svg>
);

const HISTORY_ICON = (
  <svg className="svgIcon" viewBox="1 3 21 18" aria-hidden="true">
    <path d="M13 3a9 9 0 0 0-9 9H1l3.89 3.89.07.14L9 12H6c0-3.87 3.13-7 7-7s7 3.13 7 7-3.13 7-7 7c-1.93 0-3.68-.79-4.94-2.06l-1.42 1.42A8.954 8.954 0 0 0 13 21a9 9 0 0 0 0-18Zm-1 5v5l4.28 2.54.72-1.21-3.5-2.08V8H12Z" />
  </svg>
);

const LOGOUT_ICON = (
  <svg className="svgIcon" viewBox="2 3 20 18" aria-hidden="true">
    <path d="M17 7l-1.41 1.41L18.17 11H8v2h10.17l-2.58 2.58L17 17l5-5-5-5ZM4 5h8V3H4c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h8v-2H4V5Z" />
  </svg>
);

export const RevealGate: React.FC<RevealGateProps> = ({
  isAuthenticated,
  isAuthenticating = false,
  isLoading,
  resetKey = 0,
  historyCount = 0,
  hideGateContent = false,
  allowlistTicket = null,
  allowlistNeeded = false,
  onOpenAllowlistModal,
  onDismissAllowlistTicket,
  onCancelLoading,
  onReveal,
  onOpenHistory,
  onDisconnect,
  onError,
}) => {
  const [clicked, setClicked] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const [showCancelLoading, setShowCancelLoading] = useState(false);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const canOpenReveal = isAuthenticated;

  useEffect(() => {
    const localNow = Date.now();
    setNowMs(localNow);
    if (!allowlistTicket?.serverNow) {
      setClockOffsetMs(0);
      return;
    }
    const serverMs = Date.parse(allowlistTicket.serverNow);
    if (Number.isFinite(serverMs)) {
      setClockOffsetMs(serverMs - localNow);
    }
  }, [allowlistTicket?.id, allowlistTicket?.serverNow, allowlistTicket?.estimatedReadyAt]);

  useEffect(() => {
    if (!isLoading) {
      setShowCancelLoading(false);
      return;
    }
    const id = window.setTimeout(() => {
      setShowCancelLoading(true);
    }, 60_000);
    return () => window.clearTimeout(id);
  }, [isLoading]);

  const isTicketActiveOnline = Boolean(
    allowlistTicket &&
      allowlistTicket.daemonOnline &&
      (allowlistTicket.status === 'queued' ||
        allowlistTicket.status === 'processing' ||
        allowlistTicket.status === 'removing_oldest' ||
        allowlistTicket.status === 'adding_user')
  );

  useEffect(() => {
    if (!isTicketActiveOnline) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isTicketActiveOnline, allowlistTicket?.estimatedReadyAt]);

  useEffect(() => {
    if (!isLoading) {
      setClicked(false);
      btnRef.current?.blur();
    }
  }, [isLoading, resetKey]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleRevealClick = () => {
    if (!canOpenReveal || clicked || isLoading) return;
    setClicked(true);
    const reduced =
      typeof window !== 'undefined' &&
      window.matchMedia &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      onReveal();
    }, reduced ? 80 : 620);
  };

  const handleConnectSpotify = async () => {
    try {
      await startSpotifyOAuth();
    } catch (err) {
      onError(
        err instanceof Error ? err.message : 'Não foi possível iniciar a autenticação com o Spotify.'
      );
    }
  };

  if (isLoading || isAuthenticating) {
    return (
      <section
        id="gate-loader"
        className="gate-loader"
        aria-live="polite"
        aria-label={isAuthenticating ? 'Conectando sua conta do Spotify' : 'Carregando recomendação'}
      >
        <div className="loader">
          <span className="loader-text">{isAuthenticating ? 'connecting' : 'loading'}</span>
          <span className="load" />
        </div>
        {isLoading && showCancelLoading && onCancelLoading && (
          <div className="gate-loader-slow">
            <p className="gate-loader-slow-hint">Demorando muito?</p>
            <button
              type="button"
              className="gate-loader-cancel"
              onClick={onCancelLoading}
            >
              Cancelar e tentar novamente
            </button>
          </div>
        )}
      </section>
    );
  }

  const hasHeaderActions = Boolean((historyCount > 0 && onOpenHistory) || isAuthenticated);

  return (
    <section id="reveal-gate" className="reveal-gate" aria-label="Revelar Álbum do Dia">
      <header className="masthead gate-masthead">
        <div className="masthead-brand">
          <span className="masthead-kicker">Álbum do Dia</span>
        </div>

        {hasHeaderActions && !hideGateContent && (
          <div className="header-actions">
            {historyCount > 0 && onOpenHistory && (
              <button
                type="button"
                className="morph-btn"
                style={{ '--btn-w': '190px' } as React.CSSProperties}
                data-label={`Ver histórico (${historyCount})`}
                aria-label={`Ver histórico (${historyCount})`}
                title={`Ver histórico (${historyCount})`}
                onClick={onOpenHistory}
              >
                {HISTORY_ICON}
              </button>
            )}
            {isAuthenticated && (
              <button
                type="button"
                className="morph-btn morph-btn-danger"
                style={{ '--btn-w': '230px' } as React.CSSProperties}
                data-label="Desconectar do Spotify"
                aria-label="Desconectar do Spotify"
                title="Desconectar do Spotify"
                onClick={onDisconnect}
              >
                {LOGOUT_ICON}
              </button>
            )}
          </div>
        )}
      </header>

      <div className="gate-main">
        {hideGateContent ? null : !canOpenReveal ? (
          <div className="gate-oauth-card">
            <span className="hero-kicker">Álbum do Dia</span>
            <h1 className="gate-oauth-title">Conecte sua conta do Spotify</h1>
            <p className="gate-oauth-sub">
              Analisamos seus últimos sete dias e seu histórico antigo para indicar
              um álbum inédito e duas alternativas com curadoria crítica.
            </p>
            <button
              type="button"
              className="slide-btn slide-btn-connect noselect"
              style={{ marginTop: 6 }}
              disabled={!isSpotifyOAuthConfigured()}
              onClick={() => void handleConnectSpotify()}
            >
              <span className="text">Conecte-se ao Spotify</span>
              <span className="icon">{SPOTIFY_ICON}</span>
            </button>
            {!isSpotifyOAuthConfigured() && (
              <p className="gate-lock-hint">
                Configure <code>VITE_SPOTIFY_CLIENT_ID</code> para habilitar o login OAuth.
              </p>
            )}
            {!allowlistTicket && allowlistNeeded && onOpenAllowlistModal && (
              <div className="allowlist-gate-banner">
                <button
                  type="button"
                  className="allowlist-gate-banner-btn"
                  onClick={onOpenAllowlistModal}
                >
                  <span className="allowlist-gate-banner-kicker">
                    Conta fora da allowlist
                  </span>
                  <span className="allowlist-gate-banner-detail">
                    Toque aqui para solicitar acesso ou reentrar na fila
                  </span>
                </button>
              </div>
            )}
            {allowlistTicket && (
              <div className="allowlist-gate-banner">
                <button
                  type="button"
                  className="allowlist-gate-banner-btn"
                  onClick={onOpenAllowlistModal}
                >
                  <span className="allowlist-gate-banner-kicker">
                    {allowlistTicket.status === 'ready'
                      ? 'Allowlist liberada'
                      : allowlistTicket.status === 'failed'
                        ? 'Atenção na allowlist'
                        : allowlistTicket.daemonOnline
                          ? `Fila da allowlist • Posição #${Math.max(1, allowlistTicket.position)}`
                          : 'Fila da allowlist (automação offline)'}
                  </span>
                  <span className="allowlist-gate-banner-detail">
                    {allowlistTicket.status === 'ready'
                      ? 'Sua conta já pode conectar ao Spotify'
                      : allowlistTicket.status === 'failed'
                        ? 'Toque para corrigir seus dados'
                        : allowlistTicket.daemonOnline
                          ? `Tempo estimado: ${formatCountdownMmSs(
                              allowlistTicket.estimatedReadyAt,
                              nowMs,
                              clockOffsetMs,
                              getTicketCountdownMaxSeconds(allowlistTicket)
                            )}`
                          : `Você receberá um e-mail em ${allowlistTicket.email}`}
                  </span>
                </button>
                {onDismissAllowlistTicket && (
                  <button
                    type="button"
                    className="allowlist-gate-dismiss"
                    onClick={onDismissAllowlistTicket}
                    aria-label="Dispensar aviso da fila"
                    title="Dispensar aviso da fila"
                  >
                    &times;
                  </button>
                )}
              </div>
            )}
          </div>
        ) : (
          <button
            ref={btnRef}
            type="button"
            id="reveal-btn"
            className={`gate-btn ${clicked ? 'is-clicked' : ''}`}
            aria-label="Qual o álbum do dia?"
            disabled={clicked}
            onClick={handleRevealClick}
          >
            <div className="bg" />
            <svg
              xmlns="http://www.w3.org/2000/svg"
              fill="none"
              viewBox="0 0 342 208"
              height="208"
              width="342"
              className="splash"
              aria-hidden="true"
            >
              <path
                strokeLinecap="round"
                strokeWidth="3"
                d="M54.1054 99.7837C54.1054 99.7837 40.0984 90.7874 26.6893 97.6362C13.2802 104.485 1.5 97.6362 1.5 97.6362"
              />
              <path
                strokeLinecap="round"
                strokeWidth="3"
                d="M285.273 99.7841C285.273 99.7841 299.28 90.7879 312.689 97.6367C326.098 104.486 340.105 95.4893 340.105 95.4893"
              />
              <path
                strokeLinecap="round"
                strokeWidth="3"
                strokeOpacity="0.3"
                d="M281.133 64.9917C281.133 64.9917 287.96 49.8089 302.934 48.2295C317.908 46.6501 319.712 36.5272 319.712 36.5272"
              />
              <path
                strokeLinecap="round"
                strokeWidth="3"
                strokeOpacity="0.3"
                d="M281.133 138.984C281.133 138.984 287.96 154.167 302.934 155.746C317.908 157.326 319.712 167.449 319.712 167.449"
              />
              <path
                strokeLinecap="round"
                strokeWidth="3"
                d="M230.578 57.4476C230.578 57.4476 225.785 41.5051 236.061 30.4998C246.337 19.4945 244.686 12.9998 244.686 12.9998"
              />
              <path
                strokeLinecap="round"
                strokeWidth="3"
                d="M230.578 150.528C230.578 150.528 225.785 166.471 236.061 177.476C246.337 188.481 244.686 194.976 244.686 194.976"
              />
              <path
                strokeLinecap="round"
                strokeWidth="3"
                strokeOpacity="0.3"
                d="M170.392 57.0278C170.392 57.0278 173.89 42.1322 169.571 29.54C165.252 16.9478 168.751 2.05227 168.751 2.05227"
              />
              <path
                strokeLinecap="round"
                strokeWidth="3"
                strokeOpacity="0.3"
                d="M170.392 150.948C170.392 150.948 173.89 165.844 169.571 178.436C165.252 191.028 168.751 205.924 168.751 205.924"
              />
              <path
                strokeLinecap="round"
                strokeWidth="3"
                d="M112.609 57.4476C112.609 57.4476 117.401 41.5051 107.125 30.4998C96.8492 19.4945 98.5 12.9998 98.5 12.9998"
              />
              <path
                strokeLinecap="round"
                strokeWidth="3"
                d="M112.609 150.528C112.609 150.528 117.401 166.471 107.125 177.476C96.8492 188.481 98.5 194.976 98.5 194.976"
              />
              <path
                strokeLinecap="round"
                strokeWidth="3"
                strokeOpacity="0.3"
                d="M62.2941 64.9917C62.2941 64.9917 55.4671 49.8089 40.4932 48.2295C25.5194 46.6501 23.7159 36.5272 23.7159 36.5272"
              />
              <path
                strokeLinecap="round"
                strokeWidth="3"
                strokeOpacity="0.3"
                d="M62.2941 145.984C62.2941 145.984 55.4671 161.167 40.4932 162.746C25.5194 164.326 23.7159 174.449 23.7159 174.449"
              />
            </svg>

            <div className="wrap">
              <svg
                xmlns="http://www.w3.org/2000/svg"
                fill="none"
                viewBox="0 0 221 42"
                height="42"
                width="221"
                className="path"
                aria-hidden="true"
              >
                <path
                  strokeLinecap="round"
                  strokeWidth="3"
                  d="M182.674 2H203C211.837 2 219 9.16344 219 18V24C219 32.8366 211.837 40 203 40H18C9.16345 40 2 32.8366 2 24V18C2 9.16344 9.16344 2 18 2H47.8855"
                />
              </svg>
              <div className="outline" />
              <div className="content">
                <span className="char state-1" aria-hidden="true">
                  {renderGateChars('Qual o álbum do dia?')}
                </span>
                <div className="icon" aria-hidden="true">
                  <div />
                </div>
                <span className="char state-2" aria-hidden="true">
                  {renderGateChars('Abrindo...')}
                </span>
              </div>
            </div>
          </button>
        )}
      </div>

      <footer className="gate-footer">
        <div className="site-credit">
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
        </div>
      </footer>
    </section>
  );
};
