import React, { useEffect, useRef, useState } from 'react';
import {
  ApiHttpError,
  fetchAllowlistServiceStatus,
  submitAllowlistRequest,
} from '../services/apiClient';
import { AllowlistServiceStatus, AllowlistTicketView } from '../types';

interface AllowlistModalProps {
  open: boolean;
  ticket: AllowlistTicketView | null;
  onClose: () => void;
  onTicketCreated: (ticket: AllowlistTicketView) => void;
  onResetTicket: () => void;
  onCompleteAndReload: () => void;
}

const SPOTIFY_ICON = (
  <svg className="svgIcon" viewBox="0 0 24 24" aria-hidden="true">
    <path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm4.58 14.42a.62.62 0 0 1-.86.2c-2.36-1.44-5.32-1.76-8.82-.96a.62.62 0 1 1-.28-1.22c3.82-.88 7.1-.5 9.76 1.12.3.18.38.56.2.86Zm1.22-2.72a.78.78 0 0 1-1.08.26c-2.7-1.66-6.82-2.14-10.02-1.17a.78.78 0 1 1-.46-1.49c3.65-1.1 8.19-.57 11.3 1.34.37.23.48.71.26 1.06Zm.1-2.83c-3.24-1.92-8.58-2.1-11.68-1.16a.94.94 0 1 1-.54-1.8c3.56-1.08 9.46-.87 13.18 1.34a.94.94 0 0 1-.96 1.62Z" />
  </svg>
);

export function formatCountdownMmSs(
  targetIso: string | undefined,
  nowMs: number,
  clockOffsetMs = 0,
  maxSeconds?: number
): string {
  if (!targetIso) return '05:00';
  const targetMs = Date.parse(targetIso);
  if (!Number.isFinite(targetMs)) return '05:00';
  const adjustedNowMs = nowMs + clockOffsetMs;
  let remainingSec = Math.max(0, Math.ceil((targetMs - adjustedNowMs) / 1000));
  if (typeof maxSeconds === 'number' && Number.isFinite(maxSeconds)) {
    remainingSec = Math.min(Math.max(0, Math.trunc(maxSeconds)), remainingSec);
  }
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function getTicketCountdownMaxSeconds(ticket: AllowlistTicketView): number | undefined {
  if (ticket.fastTrack && ticket.position <= 1) return 20;
  if (!ticket.fastTrack && ticket.position === 1) return 300;
  return undefined;
}

function getStageLabel(ticket: AllowlistTicketView): string {
  switch (ticket.status) {
    case 'queued':
      if (ticket.fastTrack && ticket.position <= 1) {
        return 'Vaga disponível! Iniciando inclusão da sua conta...';
      }
      return ticket.position > 1
        ? `Aguardando ${ticket.position - 1} ${ticket.position - 1 === 1 ? 'pessoa' : 'pessoas'} à frente na fila.`
        : 'Na fila para iniciar a liberação automática.';
    case 'processing':
      return 'Contagem iniciada — preparando sua vaga na allowlist.';
    case 'removing_oldest':
      return 'Liberando a vaga mais antiga da allowlist do Spotify...';
    case 'adding_user':
      return 'Adicionando sua conta à allowlist do Spotify...';
    case 'ready':
      return 'Sua conta já está na allowlist!';
    case 'failed':
      return 'Não foi possível concluir sua entrada na allowlist.';
    default:
      return '';
  }
}

export const AllowlistModal: React.FC<AllowlistModalProps> = ({
  open,
  ticket,
  onClose,
  onTicketCreated,
  onResetTicket,
  onCompleteAndReload,
}) => {
  const [exiting, setExiting] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [website, setWebsite] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [serviceStatus, setServiceStatus] = useState<AllowlistServiceStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const [reloading, setReloading] = useState(false);
  const [finalizingTooLong, setFinalizingTooLong] = useState(false);
  const [dailyLimitHit, setDailyLimitHit] = useState(false);
  const onCompleteAndReloadRef = useRef(onCompleteAndReload);
  onCompleteAndReloadRef.current = onCompleteAndReload;

  useEffect(() => {
    const localNow = Date.now();
    setNowMs(localNow);
    if (!ticket?.serverNow) {
      setClockOffsetMs(0);
      return;
    }
    const serverMs = Date.parse(ticket.serverNow);
    if (Number.isFinite(serverMs)) {
      setClockOffsetMs(serverMs - localNow);
    }
  }, [ticket?.id, ticket?.serverNow, ticket?.estimatedReadyAt]);

  useEffect(() => {
    if (!open) {
      setExiting(false);
      return;
    }
    setExiting(false);
    setFormError(null);
    setDailyLimitHit(false);
    setNowMs(Date.now());

    if (!ticket) {
      setStatusLoading(true);
      let active = true;
      void fetchAllowlistServiceStatus()
        .then((status) => {
          if (active) {
            setServiceStatus(status);
            if (status.dailyLimitReached) {
              setDailyLimitHit(true);
            }
          }
        })
        .catch(() => {
          if (active) setServiceStatus(null);
        })
        .finally(() => {
          if (active) setStatusLoading(false);
        });
      return () => {
        active = false;
      };
    }
  }, [open, ticket?.id]);

  useEffect(() => {
    if (!open || !ticket) return;
    const isActive =
      ticket.status === 'queued' ||
      ticket.status === 'processing' ||
      ticket.status === 'removing_oldest' ||
      ticket.status === 'adding_user';
    if (!isActive || !ticket.daemonOnline) return;

    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [open, ticket?.status, ticket?.daemonOnline, ticket?.estimatedReadyAt]);

  useEffect(() => {
    if (!open || ticket?.status !== 'ready') return;
    const timer = window.setTimeout(() => {
      setReloading(true);
      onCompleteAndReloadRef.current();
    }, 1800);
    return () => window.clearTimeout(timer);
  }, [open, ticket?.status]);

  const isWaiting = Boolean(
    ticket &&
      (ticket.status === 'queued' ||
        ticket.status === 'processing' ||
        ticket.status === 'removing_oldest' ||
        ticket.status === 'adding_user')
  );

  const countdown = ticket
    ? formatCountdownMmSs(
        ticket.estimatedReadyAt,
        nowMs,
        clockOffsetMs,
        getTicketCountdownMaxSeconds(ticket)
      )
    : '05:00';
  const isFinalizing = Boolean(isWaiting && ticket?.daemonOnline && countdown === '00:00');

  useEffect(() => {
    if (!open || !isFinalizing || !ticket?.addedAt) return;
    const timer = window.setTimeout(() => {
      setReloading(true);
      onCompleteAndReloadRef.current();
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [open, isFinalizing, ticket?.addedAt]);

  useEffect(() => {
    if (!open || !isFinalizing) {
      setFinalizingTooLong(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setFinalizingTooLong(true);
    }, 15_000);
    return () => window.clearTimeout(timer);
  }, [open, isFinalizing]);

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
    if (ticket?.status === 'ready') {
      setReloading(true);
      onCompleteAndReloadRef.current();
      return;
    }
    if (exiting) return;
    setExiting(true);
    window.setTimeout(() => {
      onClose();
    }, 220);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setFormError(null);
    setSubmitting(true);
    try {
      const res = await submitAllowlistRequest({
        name: name.trim(),
        email: email.trim(),
        website,
      });
      onTicketCreated(res.ticket);
    } catch (err) {
      if (err instanceof ApiHttpError && err.code === 'WAITLIST_DAILY_LIMIT') {
        setDailyLimitHit(true);
      }
      setFormError(
        err instanceof Error
          ? err.message
          : 'Não foi possível enviar sua solicitação agora.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleRetryFromFailure = () => {
    if (ticket) {
      setName(ticket.name);
      setEmail(ticket.email);
    }
    setFormError(null);
    onResetTicket();
  };

  const handleContinueNow = () => {
    if (reloading) return;
    setReloading(true);
    onCompleteAndReloadRef.current();
  };

  return (
    <div
      className={`floating-overlay ${exiting ? 'is-exiting' : ''}`}
      onClick={handleClose}
      role="presentation"
    >
      <div
        className={`allowlist-modal ${exiting ? 'is-exiting' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="allowlist-modal-title"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          className="floating-toast-close"
          onClick={handleClose}
          aria-label="Fechar janela de acesso"
        >
          &times;
        </button>

        <span className="floating-toast-tag">Acesso à Allowlist</span>

        {!ticket && (dailyLimitHit || serviceStatus?.dailyLimitReached) && (
          <>
            <div className="allowlist-status-pill is-offline">
              Limite diário atingido (5/5 hoje)
            </div>
            <h2 id="allowlist-modal-title" className="allowlist-modal-title">
              Vagas de hoje esgotadas
            </h2>
            <p className="allowlist-modal-copy">
              O Spotify permite adicionar no máximo{' '}
              <strong>5 novos usuários por dia</strong> na allowlist, e o limite de
              hoje já foi atingido. As vagas são liberadas novamente à meia-noite —
              tente novamente amanhã!
            </p>
            <button
              type="button"
              className="allowlist-submit-btn"
              onClick={handleClose}
            >
              Entendi, volto amanhã
            </button>
          </>
        )}

        {!ticket && !(dailyLimitHit || serviceStatus?.dailyLimitReached) && (
          <>
            <h2 id="allowlist-modal-title" className="allowlist-modal-title">
              Solicitar entrada no Álbum do Dia
            </h2>
            <p className="allowlist-modal-copy">
              Por limitações do Spotify em modo de desenvolvimento, o app aceita
              apenas <strong>5 contas simultâneas</strong> na allowlist. Preencha seu
              nome e e-mail exatamente como estão na sua conta do Spotify para
              entrar na fila.
            </p>

            {statusLoading ? (
              <div className="allowlist-status-pill is-neutral">
                Verificando disponibilidade da fila...
              </div>
            ) : serviceStatus ? (
              serviceStatus.daemonOnline ? (
                <div className="allowlist-status-pill is-online">
                  Automação online &bull;{' '}
                  {serviceStatus.queueLength === 0
                    ? 'fila livre (~5 min)'
                    : `${serviceStatus.queueLength} ${serviceStatus.queueLength === 1 ? 'pessoa' : 'pessoas'} na fila`}
                  {typeof serviceStatus.dailyRemaining === 'number'
                    ? ` • ${serviceStatus.dailyRemaining} ${
                        serviceStatus.dailyRemaining === 1
                          ? 'vaga restante'
                          : 'vagas restantes'
                      } hoje`
                    : ''}
                </div>
              ) : (
                <div className="allowlist-status-pill is-offline">
                  Automação offline agora &bull; você será avisado por e-mail assim
                  que sua conta entrar
                  {typeof serviceStatus.dailyRemaining === 'number'
                    ? ` • ${serviceStatus.dailyRemaining} ${
                        serviceStatus.dailyRemaining === 1
                          ? 'vaga restante'
                          : 'vagas restantes'
                      } hoje`
                    : ''}
                </div>
              )
            ) : null}

            <form className="allowlist-form" onSubmit={(e) => void handleSubmit(e)}>
              <label className="allowlist-field">
                <span>Nome completo (como no Spotify)</span>
                <input
                  type="text"
                  className="allowlist-input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Ex.: Maria Silva"
                  minLength={2}
                  maxLength={80}
                  required
                  autoComplete="name"
                />
              </label>

              <label className="allowlist-field">
                <span>E-mail da sua conta Spotify</span>
                <input
                  type="email"
                  className="allowlist-input"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="seuemail@exemplo.com"
                  maxLength={120}
                  required
                  autoComplete="email"
                />
              </label>

              <div className="allowlist-hp" aria-hidden="true">
                <label>
                  Website
                  <input
                    type="text"
                    name="website"
                    value={website}
                    onChange={(e) => setWebsite(e.target.value)}
                    tabIndex={-1}
                    autoComplete="off"
                  />
                </label>
              </div>

              {formError && <p className="allowlist-error">{formError}</p>}

              <button
                type="submit"
                className="allowlist-submit-btn"
                disabled={submitting}
              >
                {submitting ? 'Enviando...' : 'Entrar na lista de espera'}
              </button>
            </form>
          </>
        )}

        {isWaiting && ticket && (
          <>
            <h2 id="allowlist-modal-title" className="allowlist-modal-title">
              {ticket.daemonOnline
                ? 'Você está na lista de espera'
                : 'Pedido registrado na fila'}
            </h2>

            {ticket.daemonOnline ? (
              <>
                <div className="allowlist-status-pill is-online">
                  Posição #{Math.max(1, ticket.position)} na fila
                  {ticket.fastTrack ? ' • vaga livre' : ''}
                </div>
                <div className="allowlist-countdown" aria-live="polite">
                  {countdown}
                </div>
                <p className="allowlist-stage">
                  {isFinalizing ? 'Finalizando liberação...' : getStageLabel(ticket)}
                </p>
                <p className="allowlist-modal-copy">
                  {ticket.notifyByEmail
                    ? `Você também receberá um e-mail em ${ticket.email} assim que o acesso estiver liberado.`
                    : 'Mantenha ou retorne a esta página ao final da contagem para conectar sua conta.'}
                </p>
                {isFinalizing && finalizingTooLong && (
                  <button
                    type="button"
                    className="allowlist-submit-btn"
                    disabled={reloading}
                    onClick={handleContinueNow}
                  >
                    {reloading
                      ? 'Recarregando...'
                      : 'Já finalizou o tempo? Recarregar e conectar'}
                  </button>
                )}
              </>
            ) : (
              <>
                <div className="allowlist-status-pill is-offline">
                  Automação pausada/offline no momento
                </div>
                <p className="allowlist-modal-copy">
                  Não é necessário aguardar 5 minutos aqui. Assim que a automação
                  voltar e adicionar <strong>{ticket.name}</strong> ({ticket.email}) à
                  allowlist, enviaremos um e-mail avisando que você já pode conectar.
                </p>
              </>
            )}
          </>
        )}

        {ticket?.status === 'ready' && (
          <>
            <div className="allowlist-status-pill is-online">Acesso liberado</div>
            <h2 id="allowlist-modal-title" className="allowlist-modal-title">
              Sua conta já está na allowlist!
            </h2>
            <p className="allowlist-modal-copy">
              Tudo pronto para <strong>{ticket.name}</strong> ({ticket.email}). A página
              será recarregada agora para você conectar ao Spotify como no primeiro acesso.
            </p>
            {formError && <p className="allowlist-error">{formError}</p>}
            <button
              type="button"
              className="slide-btn slide-btn-connect noselect"
              style={{ marginTop: 6 }}
              disabled={reloading}
              onClick={handleContinueNow}
            >
              <span className="text">
                {reloading ? 'Recarregando...' : 'Continuar para o login agora'}
              </span>
              <span className="icon">{SPOTIFY_ICON}</span>
            </button>
          </>
        )}

        {ticket?.status === 'failed' && (
          <>
            <div className="allowlist-status-pill is-offline">Atenção no cadastro</div>
            <h2 id="allowlist-modal-title" className="allowlist-modal-title">
              Não foi possível adicionar sua conta
            </h2>
            <p className="allowlist-error">
              {ticket.errorMessage ||
                'Verifique se o nome e o e-mail informados correspondem exatamente à sua conta do Spotify.'}
            </p>
            <button
              type="button"
              className="allowlist-submit-btn"
              onClick={handleRetryFromFailure}
            >
              Corrigir dados e tentar novamente
            </button>
          </>
        )}
      </div>
    </div>
  );
};
