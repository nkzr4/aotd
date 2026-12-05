import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AllowlistModal } from './components/AllowlistModal';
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
  fetchAndStoreSpotifyUserId,
  getRedirectUri,
  getStoredSpotifyToken,
  getStoredSpotifyUserId,
  SPOTIFY_ALLOWLIST_MSG,
  SpotifyAllowlistError,
} from './services/spotifyOAuth';
import {
  clearAllowlistTicket,
  deleteRecommendation,
  getLocalDateIso,
  hasUsedDailyQuota,
  loadAllowlistTicket,
  loadAnyCachedDailyRecommendation,
  loadCachedDailyRecommendation,
  loadHistory,
  markDailyQuotaUsed,
  resetAllLocalAppState,
  saveAllowlistTicket,
  saveCachedDailyRecommendation,
  saveHistoryList,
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
  const [history, setHistory] = useState<DailyRecommendation[]>(() => loadHistory());
  const [view, setView] = useState<AppView>('gate');
  const [activeRecId, setActiveRecId] = useState<string | null>(null);
  const [selectedHistoryId, setSelectedHistoryId] = useState<string | null>(null);
  const [historyModalOpen, setHistoryModalOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [notice, setNotice] = useState<FloatingNotice | null>(null);
  const [gateResetKey, setGateResetKey] = useState(0);
  const [allowlistModalOpen, setAllowlistModalOpen] = useState(false);
  const [allowlistTicket, setAllowlistTicket] = useState<AllowlistTicketView | null>(() =>
    loadAllowlistTicket()
  );
  const recommendAbortRef = useRef<AbortController | null>(null);
  const isGeneratingRef = useRef(false);
  const loaderTimeoutRef = useRef<number | null>(null);
  const isReloadingCleanRef = useRef(false);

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

  const openAllowlistFlow = (fallbackMessage?: string) => {
    clearSpotifyToken();
    setSpotifyToken(null);
    setSpotifyUserId(null);
    setGateResetKey((k) => k + 1);
    if (!isWorkerConfigured()) {
      triggerGateNotice(fallbackMessage || SPOTIFY_ALLOWLIST_MSG, 'Acesso restrito');
      return;
    }
    setNotice(null);
    setAllowlistModalOpen(true);
  };

  const handleClearAllowlistTicket = () => {
    clearAllowlistTicket();
    setAllowlistTicket(null);
  };

  const handleCompleteAllowlistAndReload = () => {
    isReloadingCleanRef.current = true;
    resetAllLocalAppState();
    clearSpotifyToken();
    window.history.replaceState({}, document.title, getRedirectUri());
    window.location.reload();
  };

  useEffect(() => {
    let mounted = true;
    consumeSpotifyOAuthCallback()
      .then((res) => {
        if (!mounted) return;
        if (res) {
          if (
            res.userId &&
            history.some((item) => item.spotifyUserId && item.spotifyUserId !== res.userId)
          ) {
            setHistory([]);
            setActiveRecId(null);
            setSelectedHistoryId(null);
          }
          setSpotifyToken(res.accessToken);
          if (res.userId) setSpotifyUserId(res.userId);
          setNotice(null);
          handleClearAllowlistTicket();
          setAllowlistModalOpen(false);
        } else {
          const existingToken = getStoredSpotifyToken();
          if (existingToken && !getStoredSpotifyUserId()) {
            void fetchAndStoreSpotifyUserId(existingToken)
              .then((id) => {
                if (mounted && id) setSpotifyUserId(id);
              })
              .catch((err) => {
                if (!mounted) return;
                if (err instanceof SpotifyAllowlistError) {
                  openAllowlistFlow(err.message);
                }
              });
          }
        }
      })
      .catch((err) => {
        if (!mounted) return;
        if (err instanceof SpotifyAllowlistError) {
          openAllowlistFlow(err.message);
          return;
        }
        triggerGateNotice(
          err instanceof Error ? err.message : 'Falha na autenticação OAuth do Spotify.'
        );
      });
    return () => {
      mounted = false;
    };
  }, []);

  // Load per-account cloud history whenever a Spotify OAuth token is active
  useEffect(() => {
    if (!spotifyToken || !isWorkerConfigured()) return;
    let mounted = true;

    void fetchRemoteHistory(spotifyToken)
      .then((remote) => {
        if (!mounted) return;
        if (remote.userId) {
          setSpotifyUserId(remote.userId);
        }
        if (Array.isArray(remote.history)) {
          const synced = saveHistoryList(remote.history);
          setHistory(synced);
        }
        if (remote.todayCached) {
          const cacheKey = remote.userId || spotifyUserId || 'spotify-default';
          saveCachedDailyRecommendation(cacheKey, remote.todayCached);
          markDailyQuotaUsed(cacheKey, remote.todayCached.date);
        }
      })
      .catch((err) => {
        if (!mounted) return;
        if (
          err instanceof ApiHttpError &&
          (err.status === 403 || err.code === 'SPOTIFY_NOT_ALLOWLISTED')
        ) {
          openAllowlistFlow(err.message);
        }
      });

    return () => {
      mounted = false;
    };
  }, [spotifyToken]);

  // Background polling for active allowlist waitlist tickets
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
      if (isReloadingCleanRef.current) return;
      void fetchAllowlistTicket(allowlistTicket.id)
        .then((latest) => {
          if (!mounted || isReloadingCleanRef.current) return;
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
        ? 2_000
        : 5_000;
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

  const runGeneration = async (resolvedUserId: string, activeDateIso = getLocalDateIso()) => {
    const token = spotifyToken ?? getStoredSpotifyToken();
    if (!token) {
      setSpotifyToken(null);
      setView('gate');
      triggerGateNotice('Conecte sua conta do Spotify para gerar sua recomendação.');
      return;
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
      const rec = await requestRecommendationViaApi(
        {
          source: 'spotify_oauth',
          spotifyAccessToken: token,
          excludedAlbumIds,
          excludedAlbumKeys,
        },
        controller.signal
      );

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
        err instanceof ApiHttpError &&
        (err.status === 403 || err.code === 'SPOTIFY_NOT_ALLOWLISTED')
      ) {
        openAllowlistFlow(err.message);
      } else if (err instanceof ApiHttpError && err.status === 401) {
        clearSpotifyToken();
        setSpotifyToken(null);
        setSpotifyUserId(null);
        triggerGateNotice(
          'Sua sessão do Spotify expirou. Conecte sua conta novamente para continuar.'
        );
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
      const token = spotifyToken ?? getStoredSpotifyToken();
      if (!token) {
        triggerGateNotice('Conecte sua conta do Spotify para gerar sua recomendação.');
        return;
      }

      let accountId = spotifyUserId ?? getStoredSpotifyUserId();
      if (!accountId) {
        try {
          accountId = await fetchAndStoreSpotifyUserId(token);
          if (accountId) setSpotifyUserId(accountId);
        } catch (err) {
          if (err instanceof SpotifyAllowlistError) {
            openAllowlistFlow(err.message);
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

      void runGeneration(quotaAccount, currentTodayIso);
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
        onClose={() => setAllowlistModalOpen(false)}
        onTicketCreated={(ticket) => {
          saveAllowlistTicket(ticket);
          setAllowlistTicket(ticket);
        }}
        onResetTicket={handleClearAllowlistTicket}
        onCompleteAndReload={handleCompleteAllowlistAndReload}
      />

      {(view === 'gate' || (view === 'detail' && !activeRecommendation)) && (
        <RevealGate
          isAuthenticated={Boolean(spotifyToken)}
          isLoading={isLoading}
          resetKey={gateResetKey}
          historyCount={history.length}
          hideGateContent={allowlistModalOpen}
          allowlistTicket={allowlistTicket}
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
