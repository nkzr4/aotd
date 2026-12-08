import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AllowlistModal, AllowlistModalReason } from './components/AllowlistModal';
import { FloatingNotice, FloatingToast } from './components/FloatingToast';
import { HistoryModal } from './components/HistoryModal';
import { HistoryView } from './components/HistoryView';
import { RecommendationDetail } from './components/RecommendationDetail';
import { RevealGate } from './components/RevealGate';
import { TopographyBackdrop } from './components/TopographyBackdrop';
import { normalizeKey } from './engine/normalize';
import {
  ApiHttpError,
  checkGeminiServiceStatus,
  deleteRemoteHistoryItem,
  fetchAllowlistTicket,
  fetchRemoteHistory,
  isWorkerConfigured,
  requestRecommendationViaApi,
  SERVICE_UNAVAILABLE_MSG,
} from './services/apiClient';
import {
  clearSpotifyToken,
  consumeSpotifyOAuthCallback,
  ensureValidSpotifyToken,
  fetchAndStoreSpotifyUserId,
  getStoredSpotifyToken,
  getStoredSpotifyUserId,
  hasSpotifyOAuthCallbackParams,
  hasStoredSpotifyRefreshToken,
  isStoredSpotifyTokenExpiringSoon,
  refreshSpotifyToken,
  SPOTIFY_ALLOWLIST_MSG,
  SPOTIFY_SESSION_EXPIRED_MSG,
  SpotifyAllowlistError,
  SpotifyUnauthorizedError,
  startSpotifyOAuth,
} from './services/spotifyOAuth';
import {
  clearAccountHistoryAndCache,
  clearAllowlistTicket,
  clearRecentAllowlistApproval,
  deleteRecommendation,
  getLocalDateIso,
  getRecentAllowlistApproval,
  hasUsedDailyQuota,
  loadAllowlistTicket,
  loadAnyCachedDailyRecommendation,
  loadCachedDailyRecommendation,
  loadHistory,
  markDailyQuotaUsed,
  mergeRemoteWithRecentLocalHistory,
  saveAllowlistTicket,
  saveCachedDailyRecommendation,
  saveRecentAllowlistApproval,
  saveRecommendation,
} from './services/storage';
import { AllowlistTicketView, DailyRecommendation } from './types';

type AppView = 'gate' | 'detail' | 'history';

const DAILY_LIMIT_MSG =
  'Esta conta já utilizou a sugestão de hoje. Volte amanhã para descobrir um novo Álbum do Dia!';

export const App: React.FC = () => {
  const [todayIso, setTodayIso] = useState<string>(() => getLocalDateIso());

  useEffect(() => {
    let timerId: number | undefined;
    const syncToday = () => {
      const latest = getLocalDateIso();
      setTodayIso((prev) => (prev === latest ? prev : latest));
    };

    const scheduleMidnightTick = () => {
      const now = new Date();
      const nextMidnight = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate() + 1,
        0,
        0,
        1
      );
      const msUntilMidnight = Math.max(1000, nextMidnight.getTime() - now.getTime());
      timerId = window.setTimeout(() => {
        syncToday();
        scheduleMidnightTick();
      }, msUntilMidnight);
    };

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        syncToday();
      }
    };

    scheduleMidnightTick();
    window.addEventListener('focus', syncToday);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    return () => {
      if (timerId !== undefined) window.clearTimeout(timerId);
      window.removeEventListener('focus', syncToday);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
    };
  }, []);

  const [spotifyToken, setSpotifyToken] = useState<string | null>(() => getStoredSpotifyToken());
  const [spotifyUserId, setSpotifyUserId] = useState<string | null>(() =>
    getStoredSpotifyUserId()
  );
  const [isAuthenticating, setIsAuthenticating] = useState<boolean>(() =>
    hasSpotifyOAuthCallbackParams()
  );
  const [history, setHistory] = useState<DailyRecommendation[]>(() => loadHistory());
  const [view, setView] = useState<AppView>('gate');
  const [activeRecId, setActiveRecId] = useState<string | null>(null);
  const [selectedHistoryId, setSelectedHistoryId] = useState<string | null>(null);
  const [historyModalOpen, setHistoryModalOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [notice, setNotice] = useState<FloatingNotice | null>(null);
  const [gateResetKey, setGateResetKey] = useState(0);
  const [allowlistModalOpen, setAllowlistModalOpen] = useState(false);
  const [allowlistNeeded, setAllowlistNeeded] = useState(false);
  const [allowlistReason, setAllowlistReason] = useState<AllowlistModalReason>('default');
  const [recentApprovedEmail, setRecentApprovedEmail] = useState<string | null>(null);
  const [allowlistTicket, setAllowlistTicket] = useState<AllowlistTicketView | null>(() =>
    loadAllowlistTicket()
  );
  const recommendAbortRef = useRef<AbortController | null>(null);
  const isGeneratingRef = useRef(false);
  const loaderTimeoutRef = useRef<number | null>(null);
  const viewRef = useRef<AppView>(view);
  viewRef.current = view;

  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted && !isGeneratingRef.current) {
        setIsLoading(false);
        setGateResetKey((k) => k + 1);
      }
    };
    window.addEventListener('pageshow', onPageShow);
    return () => {
      window.removeEventListener('pageshow', onPageShow);
      if (loaderTimeoutRef.current !== null) {
        window.clearTimeout(loaderTimeoutRef.current);
      }
      recommendAbortRef.current?.abort();
    };
  }, []);

  const handleCancelLoading = () => {
    if (loaderTimeoutRef.current !== null) {
      window.clearTimeout(loaderTimeoutRef.current);
      loaderTimeoutRef.current = null;
    }
    if (recommendAbortRef.current) {
      recommendAbortRef.current.abort();
      recommendAbortRef.current = null;
    }
    isGeneratingRef.current = false;
    setIsLoading(false);
    setGateResetKey((k) => k + 1);
    setView('gate');
  };

  const triggerGateNotice = (message: string, tag = 'Atenção') => {
    setNotice({ tag, message });
    setGateResetKey((k) => k + 1);
  };

  const openAllowlistFlow = (options?: {
    fallbackMessage?: string;
    wasAuthenticated?: boolean;
    deferModalIfReading?: boolean;
  }) => {
    const fallbackMessage = options?.fallbackMessage;
    const wasAuthenticated = options?.wasAuthenticated ?? false;
    const deferModalIfReading = options?.deferModalIfReading ?? false;

    clearSpotifyToken();
    setSpotifyToken(null);
    setSpotifyUserId(null);
    setGateResetKey((k) => k + 1);
    setAllowlistNeeded(true);

    if (!isWorkerConfigured()) {
      triggerGateNotice(fallbackMessage || SPOTIFY_ALLOWLIST_MSG, 'Acesso restrito');
      return;
    }

    const recentApproval = getRecentAllowlistApproval();
    if (recentApproval && !allowlistTicket) {
      setAllowlistReason('recent_approval');
      setRecentApprovedEmail(recentApproval.email);
    } else if (wasAuthenticated || loadHistory().length > 0) {
      setAllowlistReason('revoked');
      setRecentApprovedEmail(null);
    } else {
      setAllowlistReason('default');
      setRecentApprovedEmail(null);
    }

    if (deferModalIfReading && viewRef.current !== 'gate') {
      setNotice({
        tag: 'Allowlist',
        message:
          'Sua conta saiu da allowlist rotativa do Spotify. Seu histórico local continua salvo — volte ao início quando quiser reentrar na fila.',
      });
      return;
    }

    setNotice(null);
    setAllowlistModalOpen(true);
  };

  const handleSessionExpired = (message = SPOTIFY_SESSION_EXPIRED_MSG) => {
    clearSpotifyToken();
    setSpotifyToken(null);
    setSpotifyUserId(null);
    triggerGateNotice(message, 'Sessão expirada');
  };

  const handleClearAllowlistTicket = () => {
    clearAllowlistTicket();
    setAllowlistTicket(null);
  };

  const handleCompleteAllowlistAndConnect = () => {
    if (allowlistTicket?.email) {
      saveRecentAllowlistApproval(allowlistTicket.email);
      setRecentApprovedEmail(allowlistTicket.email);
    }
    clearAllowlistTicket();
    setAllowlistTicket(null);
    clearSpotifyToken();
    setSpotifyToken(null);
    setSpotifyUserId(null);
    setAllowlistModalOpen(false);
    setNotice(null);

    void startSpotifyOAuth().catch((err) => {
      triggerGateNotice(
        err instanceof Error ? err.message : 'Não foi possível iniciar a autenticação com o Spotify.'
      );
    });
  };

  const handleRetrySpotifyConnect = () => {
    clearSpotifyToken();
    setSpotifyToken(null);
    setSpotifyUserId(null);
    setAllowlistModalOpen(false);
    setNotice(null);

    void startSpotifyOAuth().catch((err) => {
      triggerGateNotice(
        err instanceof Error ? err.message : 'Não foi possível iniciar a autenticação com o Spotify.'
      );
    });
  };

  useEffect(() => {
    let mounted = true;
    const hadCallbackParams = hasSpotifyOAuthCallbackParams();
    if (hadCallbackParams) {
      setIsAuthenticating(true);
    }

    consumeSpotifyOAuthCallback()
      .then(async (res) => {
        if (!mounted) return;
        if (res) {
          const currentLocalHistory = loadHistory();
          if (
            res.userId &&
            currentLocalHistory.some(
              (item) => item.spotifyUserId && item.spotifyUserId !== res.userId
            )
          ) {
            clearAccountHistoryAndCache();
            setHistory([]);
            setActiveRecId(null);
            setSelectedHistoryId(null);
          }
          setSpotifyToken(res.accessToken);
          if (res.userId) setSpotifyUserId(res.userId);
          setNotice(null);
          setAllowlistNeeded(false);
          clearRecentAllowlistApproval();
          setRecentApprovedEmail(null);
          handleClearAllowlistTicket();
          setAllowlistModalOpen(false);
          return;
        }

        let existingToken = getStoredSpotifyToken();
        if (!existingToken && hasStoredSpotifyRefreshToken()) {
          try {
            existingToken = await ensureValidSpotifyToken();
            if (mounted && existingToken) {
              setSpotifyToken(existingToken);
            }
          } catch (err) {
            if (!mounted) return;
            if (err instanceof SpotifyAllowlistError) {
              openAllowlistFlow({
                fallbackMessage: err.message,
                wasAuthenticated: true,
                deferModalIfReading: true,
              });
              return;
            }
          }
        }

        if (existingToken && !getStoredSpotifyUserId()) {
          try {
            const id = await fetchAndStoreSpotifyUserId(existingToken);
            if (mounted && id) setSpotifyUserId(id);
          } catch (err) {
            if (!mounted) return;
            if (err instanceof SpotifyAllowlistError) {
              openAllowlistFlow({
                fallbackMessage: err.message,
                wasAuthenticated: true,
                deferModalIfReading: true,
              });
            } else if (err instanceof SpotifyUnauthorizedError) {
              handleSessionExpired(err.message);
            }
          }
        }
      })
      .catch((err) => {
        if (!mounted) return;
        if (err instanceof SpotifyAllowlistError) {
          openAllowlistFlow({ fallbackMessage: err.message });
          return;
        }
        if (err instanceof SpotifyUnauthorizedError) {
          handleSessionExpired(err.message);
          return;
        }
        triggerGateNotice(
          err instanceof Error ? err.message : 'Falha na autenticação OAuth do Spotify.'
        );
      })
      .finally(() => {
        if (mounted) {
          setIsAuthenticating(false);
        }
      });
    return () => {
      mounted = false;
    };
  }, []);

  // Proactively refresh expiring Spotify token when the user returns to the tab
  useEffect(() => {
    if (!spotifyToken) return;
    const maybeRefresh = () => {
      if (document.visibilityState !== 'visible') return;
      if (!isStoredSpotifyTokenExpiringSoon()) return;
      void ensureValidSpotifyToken()
        .then((nextToken) => {
          if (nextToken && nextToken !== spotifyToken) {
            setSpotifyToken(nextToken);
          } else if (!nextToken) {
            handleSessionExpired();
          }
        })
        .catch((err) => {
          if (err instanceof SpotifyAllowlistError) {
            openAllowlistFlow({
              fallbackMessage: err.message,
              wasAuthenticated: true,
              deferModalIfReading: true,
            });
          }
        });
    };
    window.addEventListener('focus', maybeRefresh);
    document.addEventListener('visibilitychange', maybeRefresh);
    return () => {
      window.removeEventListener('focus', maybeRefresh);
      document.removeEventListener('visibilitychange', maybeRefresh);
    };
  }, [spotifyToken]);

  // Load per-account cloud history whenever a Spotify OAuth token is active
  useEffect(() => {
    if (!spotifyToken || !isWorkerConfigured()) return;
    let mounted = true;

    const loadRemote = async (tokenToUse: string, allowRefreshRetry: boolean): Promise<void> => {
      try {
        const remote = await fetchRemoteHistory(tokenToUse);
        if (!mounted) return;
        if (remote.userId) {
          setSpotifyUserId(remote.userId);
        }
        if (Array.isArray(remote.history)) {
          const synced = mergeRemoteWithRecentLocalHistory(
            remote.history,
            loadHistory(),
            remote.userId
          );
          setHistory(synced);
        }
        if (remote.todayCached) {
          const cacheKey = remote.userId || spotifyUserId || 'spotify-default';
          saveCachedDailyRecommendation(cacheKey, remote.todayCached);
          markDailyQuotaUsed(cacheKey, remote.todayCached.date);
        }
      } catch (err) {
        if (!mounted) return;
        if (
          err instanceof ApiHttpError &&
          (err.status === 403 || err.code === 'SPOTIFY_NOT_ALLOWLISTED')
        ) {
          openAllowlistFlow({
            fallbackMessage: err.message,
            wasAuthenticated: true,
            deferModalIfReading: true,
          });
          return;
        }
        if (err instanceof ApiHttpError && err.status === 401) {
          if (allowRefreshRetry && hasStoredSpotifyRefreshToken()) {
            try {
              const refreshed = await refreshSpotifyToken();
              if (!mounted) return;
              if (refreshed) {
                setSpotifyToken(refreshed);
                return;
              }
            } catch (refreshErr) {
              if (!mounted) return;
              if (refreshErr instanceof SpotifyAllowlistError) {
                openAllowlistFlow({
                  fallbackMessage: refreshErr.message,
                  wasAuthenticated: true,
                  deferModalIfReading: true,
                });
                return;
              }
            }
          }
          handleSessionExpired();
        }
      }
    };

    void loadRemote(spotifyToken, true);

    return () => {
      mounted = false;
    };
  }, [spotifyToken]);

  // Background polling for active allowlist waitlist tickets (pauses while tab is hidden)
  useEffect(() => {
    if (!allowlistTicket || !isWorkerConfigured()) return;
    const isActive =
      allowlistTicket.status === 'queued' ||
      allowlistTicket.status === 'processing' ||
      allowlistTicket.status === 'removing_oldest' ||
      allowlistTicket.status === 'adding_user';
    if (!isActive) return;

    let mounted = true;
    const poll = () => {
      if (document.visibilityState === 'hidden') return;
      void fetchAllowlistTicket(allowlistTicket.id)
        .then((latest) => {
          if (!mounted) return;
          saveAllowlistTicket(latest);
          setAllowlistTicket(latest);
          if (latest.status === 'ready') {
            setAllowlistModalOpen(true);
          }
        })
        .catch((err) => {
          if (!mounted) return;
          if (err instanceof ApiHttpError && err.status === 404) {
            clearAllowlistTicket();
            setAllowlistTicket(null);
          }
        });
    };

    poll();
    const isNearCompletion =
      allowlistTicket.daemonOnline &&
      (allowlistTicket.status === 'adding_user' || Boolean(allowlistTicket.addedAt));
    const intervalMs = !allowlistTicket.daemonOnline
      ? 15_000
      : isNearCompletion
        ? 3_000
        : 6_000;
    const timerId = window.setInterval(poll, intervalMs);
    const onWake = () => {
      if (document.visibilityState === 'visible') {
        poll();
      }
    };
    window.addEventListener('focus', onWake);
    document.addEventListener('visibilitychange', onWake);
    return () => {
      mounted = false;
      window.clearInterval(timerId);
      window.removeEventListener('focus', onWake);
      document.removeEventListener('visibilitychange', onWake);
    };
  }, [
    allowlistTicket?.id,
    allowlistTicket?.status,
    allowlistTicket?.daemonOnline,
    allowlistTicket?.addedAt,
  ]);

  const todayHistoryItem = useMemo(
    () =>
      history.find(
        (item) =>
          item.date === todayIso &&
          item.profileSource === 'spotify_oauth' &&
          (!spotifyUserId || !item.spotifyUserId || item.spotifyUserId === spotifyUserId)
      ) ?? null,
    [history, todayIso, spotifyUserId]
  );

  const todayCachedItem = useMemo(() => {
    if (spotifyUserId) {
      return loadCachedDailyRecommendation(spotifyUserId, todayIso);
    }
    return (
      loadCachedDailyRecommendation('spotify-default', todayIso) ??
      loadAnyCachedDailyRecommendation(todayIso)
    );
  }, [spotifyUserId, todayIso, history]);

  const todayLocalRecommendation = todayHistoryItem ?? todayCachedItem;
  const hasTodayLocal = Boolean(todayLocalRecommendation);

  // Quick, zero-generation-token check of Google AI Studio availability on startup
  useEffect(() => {
    if (!isWorkerConfigured() || hasTodayLocal) return;
    let mounted = true;

    void checkGeminiServiceStatus().then((status) => {
      if (mounted && !status.available) {
        triggerGateNotice(SERVICE_UNAVAILABLE_MSG, 'Serviço indisponível');
      }
    });

    return () => {
      mounted = false;
    };
  }, [todayIso, hasTodayLocal]);

  const activeRecommendation = useMemo(() => {
    if (history.length === 0) return null;
    if (activeRecId) {
      const found = history.find((item) => item.id === activeRecId);
      if (found) return found;
    }
    return history.find((item) => item.date === todayIso) ?? history[0] ?? null;
  }, [activeRecId, history, todayIso]);

  const buildHistoryExclusionArgs = () => {
    if (history.length === 0) {
      return { excludedAlbumIds: [], excludedAlbumKeys: [] };
    }
    const excludedAlbumIds: string[] = [];
    const excludedAlbumKeys = new Set<string>();
    for (const item of history) {
      if (item.mainAlbum.spotifyAlbumId) excludedAlbumIds.push(item.mainAlbum.spotifyAlbumId);
      excludedAlbumKeys.add(normalizeKey(item.mainAlbum.artists[0] ?? '', item.mainAlbum.title));
      for (const alt of item.alternatives) {
        if (alt.spotifyAlbumId) excludedAlbumIds.push(alt.spotifyAlbumId);
        excludedAlbumKeys.add(normalizeKey(alt.artists[0] ?? '', alt.title));
      }
    }
    return { excludedAlbumIds, excludedAlbumKeys: Array.from(excludedAlbumKeys) };
  };

  const openRecommendationWithLoader = (rec: DailyRecommendation) => {
    if (loaderTimeoutRef.current !== null) {
      window.clearTimeout(loaderTimeoutRef.current);
    }
    setIsLoading(true);
    loaderTimeoutRef.current = window.setTimeout(() => {
      loaderTimeoutRef.current = null;
      setActiveRecId(rec.id);
      setIsLoading(false);
      setView('detail');
      window.scrollTo(0, 0);
    }, 1200);
  };

  const runGeneration = async (
    resolvedUserId: string,
    activeDateIso = getLocalDateIso(),
    tokenOverride?: string
  ) => {
    let token = tokenOverride ?? (await ensureValidSpotifyToken().catch(() => null)) ?? spotifyToken;
    if (!token) {
      setSpotifyToken(null);
      setView('gate');
      triggerGateNotice('Conecte sua conta do Spotify para gerar sua recomendação.');
      return;
    }
    if (token !== spotifyToken) {
      setSpotifyToken(token);
    }
    if (!isWorkerConfigured()) {
      setView('gate');
      triggerGateNotice(SERVICE_UNAVAILABLE_MSG, 'Serviço indisponível');
      return;
    }
    if (isLoading || isGeneratingRef.current) return;

    const controller = new AbortController();
    recommendAbortRef.current = controller;
    isGeneratingRef.current = true;
    setNotice(null);
    setView('gate');
    setIsLoading(true);

    try {
      const { excludedAlbumIds, excludedAlbumKeys } = buildHistoryExclusionArgs();
      let rec: DailyRecommendation;
      try {
        rec = await requestRecommendationViaApi(
          {
            source: 'spotify_oauth',
            spotifyAccessToken: token,
            excludedAlbumIds,
            excludedAlbumKeys,
          },
          controller.signal
        );
      } catch (firstErr) {
        if (
          firstErr instanceof ApiHttpError &&
          firstErr.status === 401 &&
          hasStoredSpotifyRefreshToken()
        ) {
          const refreshed = await refreshSpotifyToken();
          if (refreshed) {
            token = refreshed;
            setSpotifyToken(refreshed);
            rec = await requestRecommendationViaApi(
              {
                source: 'spotify_oauth',
                spotifyAccessToken: refreshed,
                excludedAlbumIds,
                excludedAlbumKeys,
              },
              controller.signal
            );
          } else {
            throw firstErr;
          }
        } else {
          throw firstErr;
        }
      }

      const accountKey = rec.spotifyUserId ?? resolvedUserId;
      if (rec.spotifyUserId) setSpotifyUserId(rec.spotifyUserId);
      markDailyQuotaUsed(accountKey, rec.date || activeDateIso);
      saveCachedDailyRecommendation(accountKey, rec);

      const updated = saveRecommendation(rec);
      setHistory(updated);
      setActiveRecId(rec.id);
      setView('detail');
      window.scrollTo(0, 0);
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') {
        setView('gate');
        setGateResetKey((k) => k + 1);
        return;
      }
      if (
        err instanceof SpotifyAllowlistError ||
        (err instanceof ApiHttpError &&
          (err.status === 403 || err.code === 'SPOTIFY_NOT_ALLOWLISTED'))
      ) {
        openAllowlistFlow({
          fallbackMessage: err.message,
          wasAuthenticated: true,
        });
      } else if (err instanceof ApiHttpError && err.status === 401) {
        handleSessionExpired();
      } else if (
        err instanceof ApiHttpError &&
        (err.status === 503 || err.code === 'GEMINI_UNAVAILABLE')
      ) {
        triggerGateNotice(SERVICE_UNAVAILABLE_MSG, 'Serviço indisponível');
      } else {
        if (err instanceof ApiHttpError && err.status === 429) {
          markDailyQuotaUsed(resolvedUserId, activeDateIso);
        }
        triggerGateNotice(
          err instanceof Error
            ? err.message
            : 'Não foi possível gerar a recomendação agora. Tente novamente.'
        );
      }
      setView('gate');
    } finally {
      if (recommendAbortRef.current === controller) {
        recommendAbortRef.current = null;
      }
      isGeneratingRef.current = false;
      setIsLoading(false);
    }
  };

  const handleGateReveal = async () => {
    try {
      const currentTodayIso = getLocalDateIso();
      if (currentTodayIso !== todayIso) {
        setTodayIso(currentTodayIso);
      }

      const activeTodayHistoryItem =
        history.find(
          (item) =>
            item.date === currentTodayIso &&
            (!spotifyUserId || !item.spotifyUserId || item.spotifyUserId === spotifyUserId)
        ) ?? null;

      const activeTodayCachedItem =
        activeTodayHistoryItem ??
        (spotifyUserId
          ? loadCachedDailyRecommendation(spotifyUserId, currentTodayIso)
          : loadCachedDailyRecommendation('spotify-default', currentTodayIso) ??
            loadAnyCachedDailyRecommendation(currentTodayIso));

      // 1. Reuse today's locally saved or cached recommendation without needing an active allowlist/API call
      if (activeTodayHistoryItem) {
        const cacheKey =
          activeTodayHistoryItem.spotifyUserId ?? spotifyUserId ?? 'spotify-default';
        markDailyQuotaUsed(cacheKey, currentTodayIso);
        saveCachedDailyRecommendation(cacheKey, activeTodayHistoryItem);
        openRecommendationWithLoader(activeTodayHistoryItem);
        return;
      }

      if (activeTodayCachedItem) {
        const cacheKey = activeTodayCachedItem.spotifyUserId ?? spotifyUserId ?? 'spotify-default';
        markDailyQuotaUsed(cacheKey, currentTodayIso);
        const restored = saveRecommendation(activeTodayCachedItem);
        setHistory(restored);
        openRecommendationWithLoader(activeTodayCachedItem);
        return;
      }

      // 2. Otherwise require live Spotify OAuth + Worker curation
      let token: string | null = null;
      try {
        token = await ensureValidSpotifyToken();
      } catch (err) {
        if (err instanceof SpotifyAllowlistError) {
          openAllowlistFlow({ fallbackMessage: err.message, wasAuthenticated: true });
          return;
        }
      }
      if (!token) {
        handleSessionExpired('Conecte sua conta do Spotify para gerar sua recomendação.');
        return;
      }
      if (token !== spotifyToken) {
        setSpotifyToken(token);
      }

      let accountId = spotifyUserId ?? getStoredSpotifyUserId();
      if (!accountId) {
        try {
          accountId = await fetchAndStoreSpotifyUserId(token);
          if (accountId) setSpotifyUserId(accountId);
        } catch (err) {
          if (err instanceof SpotifyAllowlistError) {
            openAllowlistFlow({ fallbackMessage: err.message, wasAuthenticated: true });
            return;
          }
          if (err instanceof SpotifyUnauthorizedError) {
            handleSessionExpired(err.message);
            return;
          }
        }
      }
      const quotaAccount = accountId ?? 'spotify-default';

      if (hasUsedDailyQuota(quotaAccount, currentTodayIso)) {
        triggerGateNotice(DAILY_LIMIT_MSG, 'Limite diário');
        return;
      }

      const serviceStatus = await checkGeminiServiceStatus();
      if (!serviceStatus.available) {
        triggerGateNotice(SERVICE_UNAVAILABLE_MSG, 'Serviço indisponível');
        return;
      }

      void runGeneration(quotaAccount, currentTodayIso, token);
    } catch (err) {
      triggerGateNotice(
        err instanceof Error
          ? err.message
          : 'Não foi possível iniciar a recomendação agora. Tente novamente.'
      );
    }
  };

  const handleDeleteHistoryItem = (id: string) => {
    const updated = deleteRecommendation(id, todayIso, spotifyUserId ?? 'spotify-default');
    setHistory(updated);

    const token = spotifyToken ?? getStoredSpotifyToken();
    if (token && isWorkerConfigured()) {
      void deleteRemoteHistoryItem(token, id).catch(() => undefined);
    }

    if (updated.length === 0) {
      setSelectedHistoryId(null);
      setActiveRecId(null);
      setHistoryModalOpen(false);
      if (view === 'detail') {
        setView('gate');
      }
      return;
    }
    if (selectedHistoryId === id) {
      setSelectedHistoryId(null);
    }
    if (activeRecId === id) {
      setActiveRecId(null);
    }
  };

  const handleDisconnect = () => {
    clearSpotifyToken();
    setSpotifyToken(null);
    setSpotifyUserId(null);
    setActiveRecId(null);
    setNotice(null);
    setHistoryModalOpen(false);
    setGateResetKey((k) => k + 1);
    setView('gate');
  };

  return (
    <>
      <TopographyBackdrop showReadProgress={view === 'detail'} />

      <FloatingToast notice={notice} onDismiss={() => setNotice(null)} />

      <AllowlistModal
        open={allowlistModalOpen}
        ticket={allowlistTicket}
        reason={allowlistReason}
        recentApprovedEmail={recentApprovedEmail}
        hasLocalHistory={history.length > 0}
        onClose={() => setAllowlistModalOpen(false)}
        onTicketCreated={(ticket) => {
          saveAllowlistTicket(ticket);
          setAllowlistTicket(ticket);
          setAllowlistNeeded(false);
        }}
        onResetTicket={handleClearAllowlistTicket}
        onCompleteAndConnect={handleCompleteAllowlistAndConnect}
        onRetryConnect={handleRetrySpotifyConnect}
      />

      {(view === 'gate' || (view === 'detail' && !activeRecommendation)) && (
        <RevealGate
          isAuthenticated={Boolean(spotifyToken)}
          isAuthenticating={isAuthenticating}
          isLoading={isLoading}
          resetKey={gateResetKey}
          historyCount={history.length}
          hideGateContent={allowlistModalOpen}
          allowlistTicket={allowlistTicket}
          allowlistNeeded={allowlistNeeded}
          onOpenAllowlistModal={() => setAllowlistModalOpen(true)}
          onDismissAllowlistTicket={handleClearAllowlistTicket}
          onCancelLoading={handleCancelLoading}
          onReveal={() => void handleGateReveal()}
          onOpenHistory={() => {
            setSelectedHistoryId(null);
            setView('history');
            window.scrollTo(0, 0);
          }}
          onDisconnect={handleDisconnect}
          onError={(msg) => triggerGateNotice(msg)}
        />
      )}

      {view === 'detail' && activeRecommendation && (
        <>
          <RecommendationDetail
            recommendation={activeRecommendation}
            onOpenHistory={() => setHistoryModalOpen(true)}
            onBack={() => {
              setHistoryModalOpen(false);
              setView('gate');
              window.scrollTo(0, 0);
            }}
            backLabel="Início"
          />
          <HistoryModal
            history={history}
            activeId={activeRecommendation.id}
            open={historyModalOpen}
            onSelectId={(id) => {
              setActiveRecId(id);
              window.scrollTo(0, 0);
            }}
            onDelete={handleDeleteHistoryItem}
            onClose={() => setHistoryModalOpen(false)}
          />
        </>
      )}

      {view === 'history' && (
        <HistoryView
          history={history}
          selectedId={selectedHistoryId}
          onSelectId={(id) => {
            setSelectedHistoryId(id);
            window.scrollTo(0, 0);
          }}
          onDelete={handleDeleteHistoryItem}
          onBackToGate={() => {
            setView('gate');
            window.scrollTo(0, 0);
          }}
        />
      )}
    </>
  );
};

export default App;
