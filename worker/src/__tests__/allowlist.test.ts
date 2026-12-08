import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ALLOWLIST_DAEMON_KV_KEY,
  ALLOWLIST_KV_KEY,
  CLOUD_BOOT_OVERHEAD_MS,
  CLOUD_DISPATCH_DEBOUNCE_MS,
  CLOUD_REDISPATCH_STALE_MS,
  CYCLE_DURATION_MS,
  DAILY_ADD_LIMIT,
  DAEMON_OFFLINE_THRESHOLD_MS,
  FAST_TRACK_MS,
  KV_HEARTBEAT_WRITE_INTERVAL_MS,
  MAX_QUEUE_SIZE,
  REENTRY_COOLDOWN_MS,
  resetAllowlistStateForTests,
} from '../allowlist';
import { handleRequest } from '../index';
import { Env } from '../types';

function createTrackedKv() {
  const store = new Map<string, string>();
  const putKeys: string[] = [];
  let putCount = 0;
  let getCount = 0;
  const kv = {
    get: async (key: string, type?: string) => {
      getCount += 1;
      const val = store.get(key) ?? null;
      if (val === null) return null;
      return type === 'json' ? JSON.parse(val) : val;
    },
    put: async (key: string, value: string) => {
      putCount += 1;
      putKeys.push(key);
      store.set(key, String(value));
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    list: async () => ({ keys: [], list_complete: true, cacheStatus: null }),
    getWithMetadata: async () => ({ value: null, metadata: null, cacheStatus: null }),
  } as unknown as KVNamespace;

  return {
    kv,
    getPutCount: () => putCount,
    getPutKeys: () => [...putKeys],
    getGetCount: () => getCount,
    resetCounts: () => {
      putCount = 0;
      getCount = 0;
      putKeys.length = 0;
    },
  };
}

function makeEnv(kv: KVNamespace, token = 'secret-admin-token'): Env {
  return {
    AOTD_STORE: kv,
    ALLOWLIST_ADMIN_TOKEN: token,
    ALLOWED_ORIGINS: 'https://nkzr4.github.io',
  };
}

function makeReq(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    origin?: string;
    ip?: string;
    token?: string;
  } = {}
): Request {
  const headers: Record<string, string> = {};
  if (options.origin !== undefined) {
    headers.Origin = options.origin;
  } else {
    headers.Origin = 'https://nkzr4.github.io';
  }
  if (options.ip) {
    headers['CF-Connecting-IP'] = options.ip;
  }
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  return new Request(`https://worker.example${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

describe('allowlist waitlist worker routes', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-05T12:00:00.000Z'));
    resetAllowlistStateForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('enforces daemon authentication (503 unconfigured, 401 bad token, 200 valid)', async () => {
    const { kv } = createTrackedKv();

    const unconfiguredRes = await handleRequest(
      makeReq('/api/allowlist/daemon/poll', { token: 'anything' }),
      { AOTD_STORE: kv }
    );
    expect(unconfiguredRes.status).toBe(503);

    const noTokenRes = await handleRequest(
      makeReq('/api/allowlist/daemon/poll'),
      makeEnv(kv)
    );
    expect(noTokenRes.status).toBe(401);

    const wrongTokenRes = await handleRequest(
      makeReq('/api/allowlist/daemon/poll', { token: 'wrong-token' }),
      makeEnv(kv)
    );
    expect(wrongTokenRes.status).toBe(401);

    const okRes = await handleRequest(
      makeReq('/api/allowlist/daemon/poll', { token: 'secret-admin-token' }),
      makeEnv(kv)
    );
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as { hasPending: boolean; queueLength: number };
    expect(body.hasPending).toBe(false);
    expect(body.queueLength).toBe(0);
  });

  it('reports daemon online/offline status and expires after 5 minutes without heartbeat', async () => {
    const { kv } = createTrackedKv();
    const env = makeEnv(kv);

    const initial = await handleRequest(makeReq('/api/allowlist/status', { ip: '1.1.1.1' }), env);
    expect(initial.status).toBe(200);
    expect(await initial.json()).toMatchObject({
      daemonOnline: false,
      queueLength: 0,
      maxQueueSize: MAX_QUEUE_SIZE,
    });

    await handleRequest(
      makeReq('/api/allowlist/daemon/heartbeat', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { online: true, allowlistCount: 5 },
      }),
      env
    );

    const onlineRes = await handleRequest(makeReq('/api/allowlist/status', { ip: '1.1.1.1' }), env);
    expect(await onlineRes.json()).toMatchObject({
      daemonOnline: true,
      allowlistCount: 5,
    });

    vi.advanceTimersByTime(DAEMON_OFFLINE_THRESHOLD_MS + 1000);
    const expiredRes = await handleRequest(makeReq('/api/allowlist/status', { ip: '1.1.1.1' }), env);
    expect(await expiredRes.json()).toMatchObject({
      daemonOnline: false,
    });
  });

  it('throttles heartbeat KV writes to every 3 minutes unless state transitions', async () => {
    const tracker = createTrackedKv();
    const env = makeEnv(tracker.kv);

    // 1st heartbeat transitions offline -> online: writes immediately
    await handleRequest(
      makeReq('/api/allowlist/daemon/heartbeat', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { online: true, allowlistCount: 5 },
      }),
      env
    );
    expect(tracker.getPutCount()).toBe(1);

    // 30s later, same state: skipped KV write
    vi.advanceTimersByTime(30_000);
    await handleRequest(
      makeReq('/api/allowlist/daemon/heartbeat', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { online: true, allowlistCount: 5 },
      }),
      env
    );
    expect(tracker.getPutCount()).toBe(1);

    // After 3 minutes elapsed: writes to refresh lastSeenAt in KV
    vi.advanceTimersByTime(KV_HEARTBEAT_WRITE_INTERVAL_MS);
    await handleRequest(
      makeReq('/api/allowlist/daemon/heartbeat', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { online: true, allowlistCount: 5 },
      }),
      env
    );
    expect(tracker.getPutCount()).toBe(2);

    // State transition (allowlistCount changes or online -> false): writes immediately
    vi.advanceTimersByTime(10_000);
    await handleRequest(
      makeReq('/api/allowlist/daemon/heartbeat', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { online: false, reason: 'shutdown', allowlistCount: 5 },
      }),
      env
    );
    expect(tracker.getPutCount()).toBe(3);
  });

  it('validates input, rejects honeypot, deduplicates active email, enforces IP limit and max queue cap', async () => {
    const { kv } = createTrackedKv();
    const env = makeEnv(kv);

    // Honeypot filled
    const hpRes = await handleRequest(
      makeReq('/api/allowlist/request', {
        method: 'POST',
        ip: '2.2.2.2',
        body: { name: 'Bot', email: 'bot@example.com', website: 'https://spam.invalid' },
      }),
      env
    );
    expect(hpRes.status).toBe(400);

    // Invalid email / short name
    const badRes = await handleRequest(
      makeReq('/api/allowlist/request', {
        method: 'POST',
        ip: '2.2.2.2',
        body: { name: 'A', email: 'not-an-email' },
      }),
      env
    );
    expect(badRes.status).toBe(400);

    // Valid submission while daemon offline -> notifyByEmail = true
    const createRes = await handleRequest(
      makeReq('/api/allowlist/request', {
        method: 'POST',
        ip: '2.2.2.2',
        body: { name: '  Maria Silva  ', email: 'Maria@Example.com' },
      }),
      env
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      deduplicated: boolean;
      ticket: { id: string; name: string; email: string; notifyByEmail: boolean; position: number };
    };
    expect(created.deduplicated).toBe(false);
    expect(created.ticket.name).toBe('Maria Silva');
    expect(created.ticket.email).toBe('maria@example.com');
    expect(created.ticket.notifyByEmail).toBe(true);
    expect(created.ticket.position).toBe(1);

    // Deduplication returns same ticket with 200
    const dupRes = await handleRequest(
      makeReq('/api/allowlist/request', {
        method: 'POST',
        ip: '2.2.2.2',
        body: { name: 'Maria', email: 'MARIA@example.com' },
      }),
      env
    );
    expect(dupRes.status).toBe(200);
    const dupBody = (await dupRes.json()) as { deduplicated: boolean; ticket: { id: string } };
    expect(dupBody.deduplicated).toBe(true);
    expect(dupBody.ticket.id).toBe(created.ticket.id);

    // Per-IP limit: 2 more new entries allowed (total 3), 4th from same IP rejected with 429
    for (const idx of [2, 3]) {
      const r = await handleRequest(
        makeReq('/api/allowlist/request', {
          method: 'POST',
          ip: '2.2.2.2',
          body: { name: `User ${idx}`, email: `user${idx}@example.com` },
        }),
        env
      );
      expect(r.status).toBe(201);
    }
    const rateLimitedRes = await handleRequest(
      makeReq('/api/allowlist/request', {
        method: 'POST',
        ip: '2.2.2.2',
        body: { name: 'User 4', email: 'user4@example.com' },
      }),
      env
    );
    expect(rateLimitedRes.status).toBe(429);

    // Fill queue up to DAILY_ADD_LIMIT (5) from distinct IPs, then verify 6th returns 429 WAITLIST_DAILY_LIMIT
    for (let i = 4; i <= DAILY_ADD_LIMIT; i += 1) {
      const r = await handleRequest(
        makeReq('/api/allowlist/request', {
          method: 'POST',
          ip: `10.0.0.${i}`,
          body: { name: `Queue ${i}`, email: `queue${i}@example.com` },
        }),
        env
      );
      expect(r.status).toBe(201);
    }
    const fullRes = await handleRequest(
      makeReq('/api/allowlist/request', {
        method: 'POST',
        ip: '10.0.0.99',
        body: { name: 'Overflow', email: 'overflow@example.com' },
      }),
      env
    );
    expect(fullRes.status).toBe(429);
    expect(await fullRes.json()).toMatchObject({
      code: 'WAITLIST_DAILY_LIMIT',
      dailyLimitReached: true,
      dailyLimit: DAILY_ADD_LIMIT,
    });
  });

  it('tracks notifyByEmail transitions, full 5-min vs fast-track claim, chained ETAs, and re-entry cooldown', async () => {
    const { kv } = createTrackedKv();
    const env = makeEnv(kv);

    // Daemon comes online with 5 users
    await handleRequest(
      makeReq('/api/allowlist/daemon/heartbeat', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { online: true, allowlistCount: 5 },
      }),
      env
    );

    // Two users enter while daemon is online -> notifyByEmail = false, chained ETAs (~5m, ~10m)
    const r1 = await handleRequest(
      makeReq('/api/allowlist/request', {
        method: 'POST',
        ip: '3.3.3.1',
        body: { name: 'User One', email: 'one@example.com' },
      }),
      env
    );
    const t1 = ((await r1.json()) as { ticket: any }).ticket;
    expect(t1.notifyByEmail).toBe(false);
    expect(t1.position).toBe(1);

    const r2 = await handleRequest(
      makeReq('/api/allowlist/request', {
        method: 'POST',
        ip: '3.3.3.2',
        body: { name: 'User Two', email: 'two@example.com' },
      }),
      env
    );
    const t2 = ((await r2.json()) as { ticket: any }).ticket;
    expect(t2.notifyByEmail).toBe(false);
    expect(t2.position).toBe(2);
    expect(Date.parse(t2.estimatedReadyAt) - Date.parse(t1.estimatedReadyAt)).toBe(
      CYCLE_DURATION_MS
    );

    // Claim #1 with 5 users -> full 5-min schedule
    const claim1Res = await handleRequest(
      makeReq('/api/allowlist/daemon/claim', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { allowlistCount: 5 },
      }),
      env
    );
    const claim1 = ((await claim1Res.json()) as { entry: any }).entry;
    expect(claim1.id).toBe(t1.id);
    expect(claim1.fastTrack).toBe(false);
    expect(claim1.removeAt).toBeDefined();
    expect(claim1.addAt).toBeDefined();
    expect(claim1.readyAt).toBeDefined();

    // Progress #1 through removing_oldest -> adding_user -> ready
    await handleRequest(
      makeReq('/api/allowlist/daemon/progress', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { id: t1.id, status: 'removing_oldest' },
      }),
      env
    );
    await handleRequest(
      makeReq('/api/allowlist/daemon/progress', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { id: t1.id, status: 'adding_user' },
      }),
      env
    );
    await handleRequest(
      makeReq('/api/allowlist/daemon/progress', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { id: t1.id, status: 'ready', allowlistCount: 5, emailSent: false },
      }),
      env
    );

    // Check ticket #1 is ready and ticket #2 shifted to position 1
    const check1 = await handleRequest(
      makeReq(`/api/allowlist/ticket/${t1.id}`, { ip: '3.3.3.1' }),
      env
    );
    expect((await check1.json()) as { ticket: any }).toMatchObject({
      ticket: { status: 'ready', position: 0 },
    });

    const check2 = await handleRequest(
      makeReq(`/api/allowlist/ticket/${t2.id}`, { ip: '3.3.3.2' }),
      env
    );
    expect((await check2.json()) as { ticket: any }).toMatchObject({
      ticket: { status: 'queued', position: 1 },
    });

    // Re-entry by #1 within 10-min cooldown is blocked with 429
    const cooldownRes = await handleRequest(
      makeReq('/api/allowlist/request', {
        method: 'POST',
        ip: '3.3.3.9',
        body: { name: 'User One', email: 'one@example.com' },
      }),
      env
    );
    expect(cooldownRes.status).toBe(429);
    expect(await cooldownRes.json()).toMatchObject({ code: 'WAITLIST_COOLDOWN' });

    // Daemon goes offline while #2 is waiting -> #2 becomes notifyByEmail = true
    await handleRequest(
      makeReq('/api/allowlist/daemon/heartbeat', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { online: false, reason: 'session_expired', allowlistCount: 4 },
      }),
      env
    );

    // Daemon comes back online and claims #2 with 4 users -> fastTrack = true and notifyByEmail = true
    await handleRequest(
      makeReq('/api/allowlist/daemon/heartbeat', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { online: true, allowlistCount: 4 },
      }),
      env
    );
    const claim2Res = await handleRequest(
      makeReq('/api/allowlist/daemon/claim', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { allowlistCount: 4 },
      }),
      env
    );
    const claim2 = ((await claim2Res.json()) as { entry: any }).entry;
    expect(claim2.id).toBe(t2.id);
    expect(claim2.fastTrack).toBe(true);
    expect(claim2.notifyByEmail).toBe(true);
    expect(Date.parse(claim2.readyAt) - Date.parse(claim2.startedAt)).toBe(FAST_TRACK_MS);

    // After cooldown expires, User One can re-enter
    vi.advanceTimersByTime(REENTRY_COOLDOWN_MS + 1000);
    await handleRequest(
      makeReq('/api/allowlist/daemon/heartbeat', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { online: true, allowlistCount: 5 },
      }),
      env
    );
    const reentryRes = await handleRequest(
      makeReq('/api/allowlist/request', {
        method: 'POST',
        ip: '3.3.3.9',
        body: { name: 'User One', email: 'one@example.com' },
      }),
      env
    );
    expect(reentryRes.status).toBe(201);
  });

  it('estimates fastTrack immediately for free slots (< 5) and anchors full-slot countdown to createdAt across poll & claim', async () => {
    const { kv } = createTrackedKv();
    const env = makeEnv(kv);

    // Case A: daemon reports allowlistCount = 3 (free slot available)
    await handleRequest(
      makeReq('/api/allowlist/daemon/heartbeat', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { online: true, allowlistCount: 3 },
      }),
      env
    );

    const freeReq = await handleRequest(
      makeReq('/api/allowlist/request', {
        method: 'POST',
        ip: '4.4.4.1',
        body: { name: 'Free Slot User', email: 'free@example.com' },
      }),
      env
    );
    expect(freeReq.status).toBe(201);
    const freeBody = (await freeReq.json()) as { ticket: any };
    expect(freeBody.ticket.fastTrack).toBe(true);
    expect(freeBody.ticket.serverNow).toBe('2026-12-05T12:00:00.000Z');
    expect(
      Date.parse(freeBody.ticket.estimatedReadyAt) - Date.parse(freeBody.ticket.createdAt)
    ).toBe(FAST_TRACK_MS);

    // Clear queue via claim+ready
    await handleRequest(
      makeReq('/api/allowlist/daemon/claim', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { allowlistCount: 3 },
      }),
      env
    );
    await handleRequest(
      makeReq('/api/allowlist/daemon/progress', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { id: freeBody.ticket.id, status: 'ready', allowlistCount: 5 },
      }),
      env
    );

    // Case B: allowlist full (5/5); poll 5s later before claim must NOT push estimatedReadyAt forward,
    // and claim 8s after creation anchors readyAt to createdAt + 5m so timer stays monotonic
    const fullReq = await handleRequest(
      makeReq('/api/allowlist/request', {
        method: 'POST',
        ip: '4.4.4.2',
        body: { name: 'Full Slot User', email: 'full@example.com' },
      }),
      env
    );
    const fullTicket = ((await fullReq.json()) as { ticket: any }).ticket;
    expect(fullTicket.fastTrack).toBe(false);
    const initialEtaMs = Date.parse(fullTicket.estimatedReadyAt);
    expect(initialEtaMs - Date.parse(fullTicket.createdAt)).toBe(CYCLE_DURATION_MS);

    vi.advanceTimersByTime(5_000);
    const pollTicketRes = await handleRequest(
      makeReq(`/api/allowlist/ticket/${fullTicket.id}`, { ip: '4.4.4.2' }),
      env
    );
    const polledTicket = ((await pollTicketRes.json()) as { ticket: any }).ticket;
    expect(Date.parse(polledTicket.estimatedReadyAt)).toBe(initialEtaMs);
    expect(polledTicket.serverNow).toBe('2026-12-05T12:00:05.000Z');

    vi.advanceTimersByTime(3_000);
    const claimRes = await handleRequest(
      makeReq('/api/allowlist/daemon/claim', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { allowlistCount: 5 },
      }),
      env
    );
    const claimed = ((await claimRes.json()) as { entry: any }).entry;
    expect(Date.parse(claimed.readyAt)).toBe(initialEtaMs);
  });

  it('splits daemon heartbeat KV key from queue state, sets Cache-Control no-store, and exposes addedAt', async () => {
    const tracker = createTrackedKv();
    const env = makeEnv(tracker.kv);

    await handleRequest(
      makeReq('/api/allowlist/daemon/heartbeat', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { online: true, allowlistCount: 5 },
      }),
      env
    );
    expect(tracker.getPutKeys()).toEqual([ALLOWLIST_DAEMON_KV_KEY]);
    tracker.resetCounts();

    const createRes = await handleRequest(
      makeReq('/api/allowlist/request', {
        method: 'POST',
        ip: '5.5.5.1',
        body: { name: 'Split Key User', email: 'split@example.com' },
      }),
      env
    );
    expect(createRes.headers.get('Cache-Control')).toContain('no-store');
    expect(tracker.getPutKeys()).toEqual([ALLOWLIST_KV_KEY]);
    const createdTicket = ((await createRes.json()) as { ticket: any }).ticket;
    tracker.resetCounts();

    // Steady-state heartbeat after 3min only writes ALLOWLIST_DAEMON_KV_KEY, never overwrites queue key
    vi.advanceTimersByTime(KV_HEARTBEAT_WRITE_INTERVAL_MS + 1000);
    await handleRequest(
      makeReq('/api/allowlist/daemon/heartbeat', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { online: true, allowlistCount: 5 },
      }),
      env
    );
    expect(tracker.getPutKeys()).toEqual([ALLOWLIST_DAEMON_KV_KEY]);

    // Progress with addedAt is exposed on GET /api/allowlist/ticket/:id with Cache-Control: no-store
    const addedAtIso = '2026-12-05T12:04:42.000Z';
    await handleRequest(
      makeReq('/api/allowlist/daemon/progress', {
        method: 'POST',
        token: 'secret-admin-token',
        body: {
          id: createdTicket.id,
          status: 'adding_user',
          addedAt: addedAtIso,
        },
      }),
      env
    );
    const pollRes = await handleRequest(
      makeReq(`/api/allowlist/ticket/${createdTicket.id}`, { ip: '5.5.5.1' }),
      env
    );
    expect(pollRes.headers.get('Cache-Control')).toContain('no-store');
    const pollBody = (await pollRes.json()) as { ticket: any };
    expect(pollBody.ticket.addedAt).toBe(addedAtIso);
    expect(pollBody.ticket.status).toBe('adding_user');
  });

  it('pre-exhausts ALLOWLIST_INITIAL_EXHAUSTED_DATE, blocks requests, and resets automatically at local midnight (UTC-3)', async () => {
    const { kv } = createTrackedKv();
    const env: Env = {
      ...makeEnv(kv),
      ALLOWLIST_TZ_OFFSET_MINUTES: '-180',
      ALLOWLIST_INITIAL_EXHAUSTED_DATE: '2026-12-05',
    };

    // 2026-12-05 23:59:00 UTC-3 = 2026-12-06 02:59:00 UTC
    vi.setSystemTime(new Date('2026-12-06T02:59:00.000Z'));

    const statusBefore = await handleRequest(
      makeReq('/api/allowlist/status', { ip: '6.6.6.1' }),
      env
    );
    expect(await statusBefore.json()).toMatchObject({
      dailyLimit: 5,
      dailyAddedCount: 5,
      dailyRemaining: 0,
      dailyLimitReached: true,
      dailyResetAt: '2026-12-06T03:00:00.000Z',
    });

    const blockedReq = await handleRequest(
      makeReq('/api/allowlist/request', {
        method: 'POST',
        ip: '6.6.6.1',
        body: { name: 'Late User', email: 'late@example.com' },
      }),
      env
    );
    expect(blockedReq.status).toBe(429);
    expect(await blockedReq.json()).toMatchObject({
      code: 'WAITLIST_DAILY_LIMIT',
      dailyLimitReached: true,
      dailyResetAt: '2026-12-06T03:00:00.000Z',
    });

    // Advance 61s -> 2026-12-06 00:00:01 UTC-3 (midnight reset)
    vi.advanceTimersByTime(61_000);

    const statusAfter = await handleRequest(
      makeReq('/api/allowlist/status', { ip: '6.6.6.1' }),
      env
    );
    expect(await statusAfter.json()).toMatchObject({
      dailyLimit: 5,
      dailyAddedCount: 0,
      dailyRemaining: 5,
      dailyLimitReached: false,
      dailyResetAt: '2026-12-07T03:00:00.000Z',
    });

    const allowedReq = await handleRequest(
      makeReq('/api/allowlist/request', {
        method: 'POST',
        ip: '6.6.6.1',
        body: { name: 'Next Day User', email: 'nextday@example.com' },
      }),
      env
    );
    expect(allowedReq.status).toBe(201);
  });

  it('counts addedAt+ready once, skips alreadyPresent, and pauses daemon poll/claim when dailyLimitReached is signaled', async () => {
    const { kv } = createTrackedKv();
    const env = makeEnv(kv);

    // 1. New user added (addedAt + ready) -> counts exactly 1 (not 2)
    const r1 = await handleRequest(
      makeReq('/api/allowlist/request', {
        method: 'POST',
        ip: '7.7.7.1',
        body: { name: 'User A', email: 'usera@example.com' },
      }),
      env
    );
    const t1 = ((await r1.json()) as { ticket: any }).ticket;
    await handleRequest(
      makeReq('/api/allowlist/daemon/progress', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { id: t1.id, status: 'adding_user', addedAt: '2026-12-05T12:01:00.000Z' },
      }),
      env
    );
    await handleRequest(
      makeReq('/api/allowlist/daemon/progress', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { id: t1.id, status: 'ready' },
      }),
      env
    );

    const status1 = await (
      await handleRequest(makeReq('/api/allowlist/status', { ip: '7.7.7.1' }), env)
    ).json();
    expect(status1).toMatchObject({ dailyAddedCount: 1, dailyRemaining: 4 });

    // 2. Already-present user -> does NOT increment dailyAddedCount
    const r2 = await handleRequest(
      makeReq('/api/allowlist/request', {
        method: 'POST',
        ip: '7.7.7.2',
        body: { name: 'User B', email: 'userb@example.com' },
      }),
      env
    );
    const t2 = ((await r2.json()) as { ticket: any }).ticket;
    await handleRequest(
      makeReq('/api/allowlist/daemon/progress', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { id: t2.id, status: 'ready', alreadyPresent: true },
      }),
      env
    );

    const status2 = await (
      await handleRequest(makeReq('/api/allowlist/status', { ip: '7.7.7.2' }), env)
    ).json();
    expect(status2).toMatchObject({ dailyAddedCount: 1, dailyRemaining: 4 });

    // 3. Daemon hits Spotify daily limit on next entry -> dailyAddedCount becomes 5 and poll/claim pause
    const r3 = await handleRequest(
      makeReq('/api/allowlist/request', {
        method: 'POST',
        ip: '7.7.7.3',
        body: { name: 'User C', email: 'userc@example.com' },
      }),
      env
    );
    const t3 = ((await r3.json()) as { ticket: any }).ticket;
    await handleRequest(
      makeReq('/api/allowlist/daemon/progress', {
        method: 'POST',
        token: 'secret-admin-token',
        body: {
          id: t3.id,
          status: 'failed',
          dailyLimitReached: true,
          errorMessage: 'Limite diário atingido.',
        },
      }),
      env
    );

    const status3 = await (
      await handleRequest(makeReq('/api/allowlist/status', { ip: '7.7.7.3' }), env)
    ).json();
    expect(status3).toMatchObject({
      dailyAddedCount: 5,
      dailyRemaining: 0,
      dailyLimitReached: true,
    });

    const pollPaused = await (
      await handleRequest(
        makeReq('/api/allowlist/daemon/poll', { token: 'secret-admin-token' }),
        env
      )
    ).json();
    expect(pollPaused).toMatchObject({ hasPending: false, dailyLimitReached: true });

    const claimPaused = await (
      await handleRequest(
        makeReq('/api/allowlist/daemon/claim', { method: 'POST', token: 'secret-admin-token' }),
        env
      )
    ).json();
    expect(claimPaused).toMatchObject({ entry: null, dailyLimitReached: true });
  });

  it('supports GitHub Actions cloud dispatch mode: online without heartbeat, dispatches via waitUntil, absorbs 90s cold start, self-heals stale tickets, and pauses on session_expired', async () => {
    const { kv } = createTrackedKv();
    const env: Env = {
      ...makeEnv(kv),
      GITHUB_DISPATCH_TOKEN: 'ghp_test_token',
      GITHUB_REPO: 'nkzr4/aotd',
      GITHUB_WORKFLOW_FILE: 'allowlist-runner.yml',
      GITHUB_WORKFLOW_REF: 'main',
    };

    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    // 1. Even with zero prior heartbeats, cloud dispatch mode reports daemonOnline: true
    const statusInitial = await (
      await handleRequest(makeReq('/api/allowlist/status', { ip: '9.9.9.1' }), env)
    ).json();
    expect(statusInitial).toMatchObject({ daemonOnline: true, queueLength: 0 });

    // 2. Submitting a request dispatches GitHub Actions via ctx.waitUntil
    const waitUntilPromises: Promise<unknown>[] = [];
    const mockCtx = {
      waitUntil: (p: Promise<unknown>) => {
        waitUntilPromises.push(p);
      },
      passThroughOnException: () => undefined,
    } as unknown as ExecutionContext;

    const req1Res = await handleRequest(
      makeReq('/api/allowlist/request', {
        method: 'POST',
        ip: '9.9.9.1',
        body: { name: 'Ana Cloud', email: 'ana.cloud@example.com' },
      }),
      env,
      mockCtx
    );
    expect(req1Res.status).toBe(201);
    const body1 = (await req1Res.json()) as { ticket: any };
    expect(body1.ticket.daemonOnline).toBe(true);
    expect(body1.ticket.notifyByEmail).toBe(false);
    expect(waitUntilPromises).toHaveLength(1);
    await Promise.all(waitUntilPromises);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.github.com/repos/nkzr4/aotd/actions/workflows/allowlist-runner.yml/dispatches',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer ghp_test_token',
        }),
        body: JSON.stringify({ ref: 'main' }),
      })
    );

    // 3. Second request within debounce window (45s) does NOT spam GitHub API
    vi.advanceTimersByTime(10_000);
    const req2Res = await handleRequest(
      makeReq('/api/allowlist/request', {
        method: 'POST',
        ip: '9.9.9.2',
        body: { name: 'Bruno Cloud', email: 'bruno.cloud@example.com' },
      }),
      env
    );
    expect(req2Res.status).toBe(201);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 4. After 90s cold start (<= 150s), claim STILL anchors 5-min full rotation to createdAt
    vi.advanceTimersByTime(80_000); // total 90s since Ana's createdAt
    const claim1 = (await (
      await handleRequest(
        makeReq('/api/allowlist/daemon/claim', {
          method: 'POST',
          token: 'secret-admin-token',
          body: { allowlistCount: 5 },
        }),
        env
      )
    ).json()) as { entry: any };
    expect(claim1.entry.startedAt).toBe(body1.ticket.createdAt);
    expect(Date.parse(claim1.entry.readyAt) - Date.parse(body1.ticket.createdAt)).toBe(
      CYCLE_DURATION_MS
    );

    // 5. Free slot (< 5) adds ~60s cloud boot overhead while queued
    vi.advanceTimersByTime(CLOUD_DISPATCH_DEBOUNCE_MS);
    await handleRequest(
      makeReq('/api/allowlist/daemon/progress', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { id: body1.ticket.id, status: 'ready', allowlistCount: 3 },
      }),
      env
    );
    const body2Ticket = (await req2Res.json()) as { ticket: any };
    await handleRequest(
      makeReq('/api/allowlist/daemon/progress', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { id: body2Ticket.ticket.id, status: 'ready', allowlistCount: 3 },
      }),
      env
    );

    // Advance past runner-warm window so runner is cold again
    vi.advanceTimersByTime(CLOUD_REDISPATCH_STALE_MS + 10_000);
    const req3Res = await handleRequest(
      makeReq('/api/allowlist/request', {
        method: 'POST',
        ip: '9.9.9.3',
        body: { name: 'Carla Fast', email: 'carla.fast@example.com' },
      }),
      env
    );
    const body3 = (await req3Res.json()) as { ticket: any };
    expect(body3.ticket.fastTrack).toBe(true);
    const expectedMs =
      Date.parse(body3.ticket.estimatedReadyAt) - Date.parse(body3.ticket.createdAt);
    expect(expectedMs).toBe(FAST_TRACK_MS + CLOUD_BOOT_OVERHEAD_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 6. Self-healing re-dispatch on ticket poll if still queued after >120s
    vi.advanceTimersByTime(CLOUD_REDISPATCH_STALE_MS + 5_000);
    await handleRequest(
      makeReq(`/api/allowlist/ticket/${body3.ticket.id}`, { ip: '9.9.9.3' }),
      env
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // 7. session_expired heartbeat pauses cloud mode & skips dispatches until recovered
    await handleRequest(
      makeReq('/api/allowlist/daemon/heartbeat', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { online: false, reason: 'session_expired' },
      }),
      env
    );

    const statusExpired = await (
      await handleRequest(makeReq('/api/allowlist/status', { ip: '9.9.9.4' }), env)
    ).json();
    expect(statusExpired).toMatchObject({ daemonOnline: false });

    const pollExpired = await (
      await handleRequest(
        makeReq('/api/allowlist/daemon/poll', { token: 'secret-admin-token' }),
        env
      )
    ).json();
    expect(pollExpired).toMatchObject({ sessionExpired: true });

    vi.advanceTimersByTime(CLOUD_DISPATCH_DEBOUNCE_MS + 5_000);
    const req4Res = await handleRequest(
      makeReq('/api/allowlist/request', {
        method: 'POST',
        ip: '9.9.9.4',
        body: { name: 'Diego Offline', email: 'diego.offline@example.com' },
      }),
      env
    );
    const body4 = (await req4Res.json()) as { ticket: any };
    expect(body4.ticket.daemonOnline).toBe(false);
    expect(body4.ticket.notifyByEmail).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3); // no dispatch while session_expired

    // Healthy heartbeat restores cloud mode
    await handleRequest(
      makeReq('/api/allowlist/daemon/heartbeat', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { online: true, allowlistCount: 3 },
      }),
      env
    );
    const statusRecovered = await (
      await handleRequest(makeReq('/api/allowlist/status', { ip: '9.9.9.4' }), env)
    ).json();
    expect(statusRecovered).toMatchObject({ daemonOnline: true });
  });

  it('prevents concurrent duplicate claims while runner is active and self-heals stuck processing entries', async () => {
    const { kv } = createTrackedKv();
    const env: Env = {
      ...makeEnv(kv),
      GITHUB_DISPATCH_TOKEN: 'ghp_test_token',
      GITHUB_REPO: 'nkzr4/album-of-the-day',
    };
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }));

    // Runner online heartbeat + user joins queue
    await handleRequest(
      makeReq('/api/allowlist/daemon/heartbeat', {
        method: 'POST',
        token: 'secret-admin-token',
        body: { online: true, allowlistCount: 5 },
      }),
      env
    );
    const reqRes = await handleRequest(
      makeReq('/api/allowlist/request', {
        method: 'POST',
        ip: '10.0.0.1',
        body: { name: 'Lucas Costa', email: 'lucas@example.com' },
      }),
      env
    );
    const { ticket } = (await reqRes.json()) as { ticket: { id: string } };
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // First runner claims head -> transitions to processing
    const claim1 = await (
      await handleRequest(
        makeReq('/api/allowlist/daemon/claim', {
          method: 'POST',
          token: 'secret-admin-token',
          body: { allowlistCount: 5 },
        }),
        env
      )
    ).json() as { entry: { id: string; status: string } | null };
    expect(claim1.entry?.id).toBe(ticket.id);
    expect(claim1.entry?.status).toBe('processing');

    // Second concurrent runner calls claim 10s later while Runner 1 is still recently active -> rejected
    vi.advanceTimersByTime(10_000);
    const claim2 = await (
      await handleRequest(
        makeReq('/api/allowlist/daemon/claim', {
          method: 'POST',
          token: 'secret-admin-token',
          body: { allowlistCount: 5 },
        }),
        env
      )
    ).json() as { entry: unknown; alreadyClaimed?: boolean };
    expect(claim2.entry).toBeNull();
    expect(claim2.alreadyClaimed).toBe(true);

    // Runner 1 crashes/goes silent past CLOUD_REDISPATCH_STALE_MS -> ticket poll triggers self-heal dispatch
    vi.advanceTimersByTime(CLOUD_REDISPATCH_STALE_MS + 5_000);
    await handleRequest(makeReq(`/api/allowlist/ticket/${ticket.id}`, { ip: '10.0.0.1' }), env);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // New runner can now reclaim the stale processing entry
    const claim3 = await (
      await handleRequest(
        makeReq('/api/allowlist/daemon/claim', {
          method: 'POST',
          token: 'secret-admin-token',
          body: { allowlistCount: 5 },
        }),
        env
      )
    ).json() as { entry: { id: string; notifyByEmail: boolean } | null };
    expect(claim3.entry?.id).toBe(ticket.id);
    expect(claim3.entry?.notifyByEmail).toBe(true);
  });
});
