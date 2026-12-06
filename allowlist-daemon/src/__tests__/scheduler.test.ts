import { describe, expect, it, vi } from 'vitest';
import { Mailer } from '../mailer';
import {
  ADD_OFFSET_MS,
  AllowlistScheduler,
  CYCLE_DURATION_MS,
  FAST_TRACK_WAIT_MS,
  REMOVE_OFFSET_MS,
} from '../scheduler';
import {
  AllowlistUserRow,
  DashboardController,
  SessionExpiredError,
  SpotifyDailyLimitError,
  SpotifyFormValidationError,
} from '../spotifyDashboard';
import {
  AllowlistEntry,
  AllowlistWorkerClient,
  ProgressPayload,
} from '../workerClient';

function makeUsers(count: number, emails?: string[]): AllowlistUserRow[] {
  const list: AllowlistUserRow[] = [];
  for (let i = 0; i < count; i += 1) {
    const email = emails?.[i] ?? `old${i + 1}@example.com`;
    list.push({
      index: i,
      name: `Old ${i + 1}`,
      email,
      isProtected: false,
    });
  }
  return list;
}

function makeEntry(overrides: Partial<AllowlistEntry> = {}): AllowlistEntry {
  return {
    id: 'entry-1',
    name: 'Novo Usuário',
    email: 'novo@example.com',
    createdAt: '2026-12-05T12:00:00.000Z',
    startedAt: '2026-12-05T12:00:00.000Z',
    status: 'processing',
    notifyByEmail: false,
    emailSent: false,
    fastTrack: false,
    ...overrides,
  };
}

function createFakeClock(startIso = '2026-12-05T12:00:00.000Z') {
  let currentMs = Date.parse(startIso);
  const events: Array<{ atOffsetMs: number; label: string }> = [];
  const baseMs = currentMs;

  return {
    now: () => currentMs,
    sleep: async (ms: number) => {
      currentMs += ms;
    },
    record: (label: string) => {
      events.push({ atOffsetMs: currentMs - baseMs, label });
    },
    events,
  };
}

function createMocks(options: {
  users?: AllowlistUserRow[];
  entry?: AllowlistEntry | null;
}) {
  let users = options.users ?? makeUsers(5);
  const progressCalls: ProgressPayload[] = [];
  const heartbeatCalls: Array<{ online: boolean; reason?: string; allowlistCount?: number }> = [];

  const dashboard: DashboardController = {
    openUsersPage: vi.fn(async () => undefined),
    listAllowlistUsers: vi.fn(async () => users),
    removeFirstEligibleUser: vi.fn(async (protectedEmails: Set<string>) => {
      const target = users.find((u) => !protectedEmails.has(u.email));
      if (!target) throw new Error('No eligible user');
      users = users.filter((u) => u.email !== target.email);
      return target;
    }),
    addUser: vi.fn(async (name: string, email: string) => {
      users = [
        ...users,
        {
          index: users.length,
          name,
          email: email.toLowerCase(),
          isProtected: false,
        },
      ];
    }),
    close: vi.fn(async () => undefined),
  };

  const entry = options.entry === undefined ? makeEntry() : options.entry;

  const workerClient: AllowlistWorkerClient = {
    poll: vi.fn(async () => ({
      hasPending: Boolean(entry),
      activeEntry: entry,
      queueLength: entry ? 1 : 0,
      daemon: { online: true, lastSeenAt: null },
    })),
    heartbeat: vi.fn(async (payload) => {
      heartbeatCalls.push(payload);
      return { ok: true, queueLength: entry ? 1 : 0, hasPending: Boolean(entry) };
    }),
    claim: vi.fn(async () => ({ entry })),
    progress: vi.fn(async (payload) => {
      progressCalls.push(payload);
      return { ok: true, entry: entry ?? makeEntry() };
    }),
  };

  const mailer: Mailer = {
    isConfigured: () => true,
    sendUserReadyEmail: vi.fn(async () => true),
    sendSessionExpiredAlert: vi.fn(async () => true),
  };

  return {
    dashboard,
    workerClient,
    mailer,
    progressCalls,
    heartbeatCalls,
    getUsers: () => users,
  };
}

describe('AllowlistScheduler', () => {
  it('runs exact 5-min cycle (remove at 4:00, add at 4:40, ready at 5:00), skips protected emails, and does not email online users', async () => {
    const clock = createFakeClock('2026-12-05T12:00:00.000Z');
    const entry = makeEntry({ notifyByEmail: false });
    const users = makeUsers(5, [
      'owner@example.com',
      'oldest@example.com',
      'u3@example.com',
      'u4@example.com',
      'u5@example.com',
    ]);
    const mocks = createMocks({ users, entry });

    vi.spyOn(mocks.dashboard, 'removeFirstEligibleUser').mockImplementation(
      async (protectedSet) => {
        clock.record('removeFirstEligibleUser');
        const target = users.find((u) => !protectedSet.has(u.email))!;
        return target;
      }
    );
    vi.spyOn(mocks.dashboard, 'addUser').mockImplementation(async () => {
      clock.record('addUser');
    });
    vi.spyOn(mocks.workerClient, 'progress').mockImplementation(async (payload) => {
      clock.record(`progress:${payload.status}`);
      mocks.progressCalls.push(payload);
      return { ok: true, entry };
    });

    const scheduler = new AllowlistScheduler({
      dashboard: mocks.dashboard,
      workerClient: mocks.workerClient,
      mailer: mocks.mailer,
      config: {
        protectedEmails: new Set(['owner@example.com']),
        siteUrl: 'https://nkzr4.github.io/album-of-the-day/',
        adminAlertEmail: 'owner@example.com',
        dashboardUsersUrl: 'https://developer.spotify.com/dashboard/cid/users',
      },
      sleep: clock.sleep,
      now: clock.now,
    });

    const result = await scheduler.tick();
    expect(result).toBe('processed');

    expect(mocks.dashboard.removeFirstEligibleUser).toHaveBeenCalledWith(
      new Set(['owner@example.com'])
    );
    await expect(
      (mocks.dashboard.removeFirstEligibleUser as ReturnType<typeof vi.fn>).mock.results[0].value
    ).resolves.toMatchObject({ email: 'oldest@example.com' });

    expect(clock.events).toEqual([
      { atOffsetMs: 0, label: 'progress:processing' },
      { atOffsetMs: REMOVE_OFFSET_MS, label: 'progress:removing_oldest' },
      { atOffsetMs: REMOVE_OFFSET_MS, label: 'removeFirstEligibleUser' },
      { atOffsetMs: ADD_OFFSET_MS, label: 'progress:adding_user' },
      { atOffsetMs: ADD_OFFSET_MS, label: 'addUser' },
      { atOffsetMs: ADD_OFFSET_MS, label: 'progress:adding_user' },
      { atOffsetMs: CYCLE_DURATION_MS, label: 'progress:ready' },
    ]);

    const addedProgress = mocks.progressCalls.find((p) => p.addedAt !== undefined);
    expect(addedProgress).toMatchObject({
      status: 'adding_user',
      addedAt: '2026-12-05T12:04:40.000Z',
    });

    expect(mocks.mailer.sendUserReadyEmail).not.toHaveBeenCalled();
    expect(mocks.progressCalls.at(-1)).toMatchObject({
      status: 'ready',
      emailSent: false,
      allowlistCount: 5,
    });
  });

  it('fast-tracks when < 5 users exist (no eviction, 20s wait) and sends email when notifyByEmail is true', async () => {
    const clock = createFakeClock('2026-12-05T12:00:00.000Z');
    const entry = makeEntry({ notifyByEmail: true });
    const mocks = createMocks({ users: makeUsers(3), entry });

    vi.spyOn(mocks.workerClient, 'progress').mockImplementation(async (payload) => {
      clock.record(`progress:${payload.status}`);
      mocks.progressCalls.push(payload);
      return { ok: true, entry };
    });

    const scheduler = new AllowlistScheduler({
      dashboard: mocks.dashboard,
      workerClient: mocks.workerClient,
      mailer: mocks.mailer,
      config: {
        protectedEmails: new Set(),
        siteUrl: 'https://nkzr4.github.io/album-of-the-day/',
        adminAlertEmail: 'owner@example.com',
        dashboardUsersUrl: 'https://developer.spotify.com/dashboard/cid/users',
      },
      sleep: clock.sleep,
      now: clock.now,
    });

    const result = await scheduler.tick();
    expect(result).toBe('processed');

    expect(mocks.dashboard.removeFirstEligibleUser).not.toHaveBeenCalled();
    expect(mocks.dashboard.addUser).toHaveBeenCalledWith('Novo Usuário', 'novo@example.com');
    expect(mocks.mailer.sendUserReadyEmail).toHaveBeenCalledTimes(1);
    expect(clock.events).toEqual([
      { atOffsetMs: 0, label: 'progress:adding_user' },
      { atOffsetMs: 0, label: 'progress:adding_user' },
      { atOffsetMs: FAST_TRACK_WAIT_MS, label: 'progress:ready' },
    ]);
    expect(mocks.progressCalls.find((p) => p.addedAt !== undefined)).toMatchObject({
      status: 'adding_user',
      addedAt: '2026-12-05T12:00:00.000Z',
      allowlistCount: 4,
    });
    expect(mocks.progressCalls.at(-1)).toMatchObject({
      status: 'ready',
      fastTrack: true,
      emailSent: true,
      allowlistCount: 4,
    });
  });

  it('completes immediately when user email is already in the allowlist', async () => {
    const clock = createFakeClock();
    const entry = makeEntry({ email: 'already@example.com', notifyByEmail: true });
    const mocks = createMocks({
      users: makeUsers(5, ['already@example.com', 'b@e.com', 'c@e.com', 'd@e.com', 'e@e.com']),
      entry,
    });

    const scheduler = new AllowlistScheduler({
      dashboard: mocks.dashboard,
      workerClient: mocks.workerClient,
      mailer: mocks.mailer,
      config: {
        protectedEmails: new Set(),
        siteUrl: 'https://nkzr4.github.io/album-of-the-day/',
        adminAlertEmail: 'owner@example.com',
        dashboardUsersUrl: 'https://developer.spotify.com/dashboard/cid/users',
      },
      sleep: clock.sleep,
      now: clock.now,
    });

    await scheduler.tick();
    expect(mocks.dashboard.removeFirstEligibleUser).not.toHaveBeenCalled();
    expect(mocks.dashboard.addUser).not.toHaveBeenCalled();
    expect(mocks.mailer.sendUserReadyEmail).toHaveBeenCalledTimes(1);
    expect(mocks.progressCalls).toHaveLength(1);
    expect(mocks.progressCalls[0]).toMatchObject({
      status: 'ready',
      emailSent: true,
      alreadyPresent: true,
    });
  });

  it('pauses queue as offline and sends admin alert only once per SessionExpiredError outage', async () => {
    const clock = createFakeClock();
    const entry = makeEntry();
    const mocks = createMocks({ entry });

    vi.spyOn(mocks.dashboard, 'openUsersPage').mockRejectedValue(new SessionExpiredError());

    const scheduler = new AllowlistScheduler({
      dashboard: mocks.dashboard,
      workerClient: mocks.workerClient,
      mailer: mocks.mailer,
      config: {
        protectedEmails: new Set(),
        siteUrl: 'https://nkzr4.github.io/album-of-the-day/',
        adminAlertEmail: 'owner@example.com',
        dashboardUsersUrl: 'https://developer.spotify.com/dashboard/cid/users',
      },
      sleep: clock.sleep,
      now: clock.now,
    });

    const res1 = await scheduler.tick();
    const res2 = await scheduler.tick();
    expect(res1).toBe('session_expired');
    expect(res2).toBe('session_expired');

    expect(mocks.heartbeatCalls).toEqual([
      { online: false, reason: 'session_expired', allowlistCount: undefined },
      { online: false, reason: 'session_expired', allowlistCount: undefined },
    ]);
    expect(mocks.mailer.sendSessionExpiredAlert).toHaveBeenCalledTimes(1);
    expect(mocks.workerClient.progress).not.toHaveBeenCalled();
  });

  it('marks ticket failed on SpotifyFormValidationError so the queue can advance', async () => {
    const clock = createFakeClock();
    const entry = makeEntry({ notifyByEmail: false });
    const mocks = createMocks({ users: makeUsers(2), entry });

    vi.spyOn(mocks.dashboard, 'addUser').mockRejectedValue(
      new SpotifyFormValidationError('E-mail inválido no Spotify.')
    );

    const scheduler = new AllowlistScheduler({
      dashboard: mocks.dashboard,
      workerClient: mocks.workerClient,
      mailer: mocks.mailer,
      config: {
        protectedEmails: new Set(),
        siteUrl: 'https://nkzr4.github.io/album-of-the-day/',
        adminAlertEmail: 'owner@example.com',
        dashboardUsersUrl: 'https://developer.spotify.com/dashboard/cid/users',
      },
      sleep: clock.sleep,
      now: clock.now,
    });

    const result = await scheduler.tick();
    expect(result).toBe('processed');
    expect(mocks.progressCalls.at(-1)).toEqual({
      id: 'entry-1',
      status: 'failed',
      errorMessage: 'E-mail inválido no Spotify.',
    });
    expect(mocks.mailer.sendUserReadyEmail).not.toHaveBeenCalled();
  });

  it('still marks ticket ready and clears queue even if Gmail SMTP fails (e.g. 535 BadCredentials)', async () => {
    const clock = createFakeClock();
    const entry = makeEntry({ email: 'already@example.com', notifyByEmail: true });
    const mocks = createMocks({
      users: makeUsers(5, ['already@example.com', 'b@e.com', 'c@e.com', 'd@e.com', 'e@e.com']),
      entry,
    });

    vi.spyOn(mocks.mailer, 'sendUserReadyEmail').mockRejectedValue(
      new Error('Invalid login: 535-5.7.8 Username and Password not accepted')
    );

    const scheduler = new AllowlistScheduler({
      dashboard: mocks.dashboard,
      workerClient: mocks.workerClient,
      mailer: mocks.mailer,
      config: {
        protectedEmails: new Set(),
        siteUrl: 'https://nkzr4.github.io/album-of-the-day/',
        adminAlertEmail: 'owner@example.com',
        dashboardUsersUrl: 'https://developer.spotify.com/dashboard/cid/users',
      },
      sleep: clock.sleep,
      now: clock.now,
    });

    const result = await scheduler.tick();
    expect(result).toBe('processed');
    expect(mocks.progressCalls.at(-1)).toMatchObject({
      id: 'entry-1',
      status: 'ready',
      emailSent: false,
    });
  });

  it('signals dailyLimitReached when Spotify rejects addition due to 24h/daily limit', async () => {
    const clock = createFakeClock();
    const entry = makeEntry({ notifyByEmail: false });
    const mocks = createMocks({ users: makeUsers(2), entry });

    vi.spyOn(mocks.dashboard, 'addUser').mockRejectedValue(
      new SpotifyDailyLimitError('You have reached the 24h user limit.')
    );

    const scheduler = new AllowlistScheduler({
      dashboard: mocks.dashboard,
      workerClient: mocks.workerClient,
      mailer: mocks.mailer,
      config: {
        protectedEmails: new Set(),
        siteUrl: 'https://nkzr4.github.io/album-of-the-day/',
        adminAlertEmail: 'owner@example.com',
        dashboardUsersUrl: 'https://developer.spotify.com/dashboard/cid/users',
      },
      sleep: clock.sleep,
      now: clock.now,
    });

    const result = await scheduler.tick();
    expect(result).toBe('processed');
    expect(mocks.progressCalls.at(-1)).toMatchObject({
      id: 'entry-1',
      status: 'failed',
      dailyLimitReached: true,
    });
  });
});
