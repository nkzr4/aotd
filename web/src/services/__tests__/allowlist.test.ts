import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AllowlistTicketView } from '../../types';
import {
  ALLOWLIST_TICKET_KEY,
  clearAllowlistTicket,
  clearRecentAllowlistApproval,
  getRecentAllowlistApproval,
  loadAllowlistTicket,
  markDailyQuotaUsed,
  mergeRemoteWithRecentLocalHistory,
  resetAllLocalAppState,
  saveAllowlistTicket,
  saveRecentAllowlistApproval,
} from '../storage';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function makeTicket(overrides: Partial<AllowlistTicketView> = {}): AllowlistTicketView {
  return {
    id: 'ticket-123',
    name: 'Maria Silva',
    email: 'maria@example.com',
    status: 'queued',
    position: 1,
    queueLength: 1,
    daemonOnline: true,
    notifyByEmail: false,
    emailSent: false,
    fastTrack: false,
    createdAt: '2026-12-05T12:00:00.000Z',
    estimatedReadyAt: '2026-12-05T12:05:00.000Z',
    ...overrides,
  };
}

describe('allowlist frontend storage and apiClient', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('persists, loads, and clears allowlist ticket in localStorage', () => {
    expect(loadAllowlistTicket()).toBeNull();

    const ticket = makeTicket();
    saveAllowlistTicket(ticket);
    expect(loadAllowlistTicket()).toEqual(ticket);

    localStorage.setItem(ALLOWLIST_TICKET_KEY, '{invalid-json');
    expect(loadAllowlistTicket()).toBeNull();

    saveAllowlistTicket(ticket);
    clearAllowlistTicket();
    expect(loadAllowlistTicket()).toBeNull();

    saveAllowlistTicket(ticket);
    markDailyQuotaUsed('user-1', '2026-12-05');
    localStorage.setItem('aotd_history_v1', '[{"id":"1"}]');
    localStorage.setItem('aotd_daily_cache_v1', '{"user-1":{}}');
    resetAllLocalAppState();
    expect(localStorage.getItem('aotd_history_v1')).toBeNull();
    expect(localStorage.getItem('aotd_daily_quota_v1')).toBeNull();
    expect(localStorage.getItem('aotd_daily_cache_v1')).toBeNull();
    expect(localStorage.getItem(ALLOWLIST_TICKET_KEY)).toBeNull();
  });

  it('fetches allowlist status, submits waitlist request, and polls ticket via apiClient', async () => {
    vi.stubEnv('VITE_API_BASE_URL', 'https://worker.example/');
    vi.resetModules();

    const sampleTicket = makeTicket({ position: 2, queueLength: 2 });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            daemonOnline: true,
            queueLength: 1,
            maxQueueSize: 20,
            allowlistCount: 5,
            dailyLimit: 5,
            dailyAddedCount: 2,
            dailyRemaining: 2,
            dailyLimitReached: false,
            dailyResetAt: '2026-12-06T03:00:00.000Z',
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            deduplicated: false,
            ticket: sampleTicket,
          }),
          { status: 201 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ticket: { ...sampleTicket, status: 'ready', position: 0 },
          }),
          { status: 200 }
        )
      );
    vi.stubGlobal('fetch', fetchMock);

    const {
      fetchAllowlistServiceStatus,
      submitAllowlistRequest,
      fetchAllowlistTicket,
    } = await import('../apiClient');

    const status = await fetchAllowlistServiceStatus();
    expect(status).toEqual({
      daemonOnline: true,
      queueLength: 1,
      maxQueueSize: 20,
      allowlistCount: 5,
      dailyLimit: 5,
      dailyAddedCount: 2,
      dailyRemaining: 2,
      dailyLimitReached: false,
      dailyResetAt: '2026-12-06T03:00:00.000Z',
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      expect.stringMatching(/^https:\/\/worker\.example\/api\/allowlist\/status\?_t=\d+$/),
      expect.objectContaining({ method: 'GET', cache: 'no-store' })
    );

    const submitted = await submitAllowlistRequest({
      name: 'Maria Silva',
      email: 'maria@example.com',
      website: '',
    });
    expect(submitted.deduplicated).toBe(false);
    expect(submitted.ticket).toEqual(sampleTicket);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://worker.example/api/allowlist/request',
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const polled = await fetchAllowlistTicket('ticket-123');
    expect(polled.status).toBe('ready');
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      expect.stringMatching(
        /^https:\/\/worker\.example\/api\/allowlist\/ticket\/ticket-123\?_t=\d+$/
      ),
      expect.objectContaining({ method: 'GET', cache: 'no-store' })
    );
  });

  it('throws ApiHttpError with server message and code when waitlist request fails', async () => {
    vi.stubEnv('VITE_API_BASE_URL', 'https://worker.example');
    vi.resetModules();

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: 'WAITLIST_COOLDOWN',
            error: 'Aguarde 5 min antes de solicitar novamente.',
          }),
          { status: 429 }
        )
      )
    );

    const { ApiHttpError, submitAllowlistRequest } = await import('../apiClient');

    await expect(
      submitAllowlistRequest({ name: 'Maria', email: 'maria@example.com' })
    ).rejects.toMatchObject({
      name: 'Error',
      status: 429,
      code: 'WAITLIST_COOLDOWN',
      message: 'Aguarde 5 min antes de solicitar novamente.',
    });
    expect(ApiHttpError).toBeDefined();
  });

  it('clamps countdown with serverNow offset and maxSeconds so 05:01 never appears and free slots start at <= 00:20', async () => {
    const { formatCountdownMmSs, getTicketCountdownMaxSeconds } = await import(
      '../../components/AllowlistModal'
    );

    const serverNowMs = Date.parse('2026-12-05T12:00:00.000Z');
    const localBehindMs = serverNowMs - 3_000;
    const clockOffsetMs = serverNowMs - localBehindMs;
    const fullTargetIso = new Date(serverNowMs + 300_000).toISOString();

    const fullTicket = makeTicket({
      fastTrack: false,
      position: 1,
      estimatedReadyAt: fullTargetIso,
    });
    expect(
      formatCountdownMmSs(
        fullTargetIso,
        localBehindMs,
        clockOffsetMs,
        getTicketCountdownMaxSeconds(fullTicket)
      )
    ).toBe('05:00');
    // Even without clock offset, maxSeconds=300 prevents 05:01
    expect(
      formatCountdownMmSs(
        fullTargetIso,
        localBehindMs,
        0,
        getTicketCountdownMaxSeconds(fullTicket)
      )
    ).toBe('05:00');

    const freeQueuedTicket = makeTicket({
      status: 'queued',
      fastTrack: true,
      position: 1,
      estimatedReadyAt: new Date(serverNowMs + 80_000).toISOString(),
    });
    expect(
      formatCountdownMmSs(
        freeQueuedTicket.estimatedReadyAt,
        localBehindMs,
        clockOffsetMs,
        getTicketCountdownMaxSeconds(freeQueuedTicket)
      )
    ).toBe('01:20');

    const freeAddingTicket = makeTicket({
      status: 'adding_user',
      fastTrack: true,
      position: 1,
      estimatedReadyAt: new Date(serverNowMs + 20_000).toISOString(),
    });
    expect(
      formatCountdownMmSs(
        freeAddingTicket.estimatedReadyAt,
        localBehindMs,
        clockOffsetMs,
        getTicketCountdownMaxSeconds(freeAddingTicket)
      )
    ).toBe('00:20');
  });

  it('works in browsers without AbortSignal.timeout (iOS Safari < 16.4 / alternative WebViews)', async () => {
    vi.stubEnv('VITE_API_BASE_URL', 'https://worker.example');
    vi.resetModules();

    const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, 'timeout');
    Object.defineProperty(AbortSignal, 'timeout', {
      configurable: true,
      value: undefined,
    });

    try {
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValueOnce(new Response(JSON.stringify({ available: true }), { status: 200 }))
          .mockResolvedValueOnce(
            new Response(
              JSON.stringify({ daemonOnline: true, queueLength: 0, maxQueueSize: 20, allowlistCount: 3 }),
              { status: 200 }
            )
          )
      );

      const { checkGeminiServiceStatus, fetchAllowlistServiceStatus } = await import(
        '../apiClient'
      );

      await expect(checkGeminiServiceStatus()).resolves.toEqual({
        available: true,
        reason: undefined,
      });
      await expect(fetchAllowlistServiceStatus()).resolves.toEqual({
        daemonOnline: true,
        queueLength: 0,
        maxQueueSize: 20,
        allowlistCount: 3,
      });
    } finally {
      if (descriptor) {
        Object.defineProperty(AbortSignal, 'timeout', descriptor);
      }
    }
  });

  it('expires stale ready/failed tickets, tracks recent approvals, and merges recent local history safely', () => {
    vi.stubGlobal('sessionStorage', createMemoryStorage());

    const baseNow = Date.parse('2026-12-06T12:00:00.000Z');
    const staleReady = makeTicket({
      status: 'ready',
      completedAt: new Date(baseNow - 7 * 60 * 60 * 1000).toISOString(),
    });
    saveAllowlistTicket(staleReady);
    expect(loadAllowlistTicket(baseNow)).toBeNull();

    const freshReady = makeTicket({
      status: 'ready',
      completedAt: new Date(baseNow - 10 * 60 * 1000).toISOString(),
    });
    saveAllowlistTicket(freshReady);
    expect(loadAllowlistTicket(baseNow)).toEqual(freshReady);

    saveRecentAllowlistApproval('Maria@Example.com', baseNow);
    expect(getRecentAllowlistApproval(baseNow + 30_000)?.email).toBe('maria@example.com');
    expect(getRecentAllowlistApproval(baseNow + 4 * 60 * 1000)).toBeNull();
    clearRecentAllowlistApproval();

    const recentLocalSameUser = {
      id: 'local-fresh',
      date: '2026-12-06',
      generatedAt: new Date(baseNow - 30_000).toISOString(),
      spotifyUserId: 'user-A',
      mainAlbum: { albumId: 'a1' },
    } as any;
    const recentLocalOtherUser = {
      id: 'local-other',
      date: '2026-12-06',
      generatedAt: new Date(baseNow - 10_000).toISOString(),
      spotifyUserId: 'user-B',
      mainAlbum: { albumId: 'a2' },
    } as any;
    const remoteItem = {
      id: 'remote-1',
      date: '2026-12-05',
      generatedAt: new Date(baseNow - 24 * 60 * 60 * 1000).toISOString(),
      spotifyUserId: 'user-A',
      mainAlbum: { albumId: 'a3' },
    } as any;

    const merged = mergeRemoteWithRecentLocalHistory(
      [remoteItem],
      [recentLocalSameUser, recentLocalOtherUser],
      'user-A',
      baseNow
    );
    expect(merged.map((m) => m.id)).toEqual(['local-fresh', 'remote-1']);
  });
});
