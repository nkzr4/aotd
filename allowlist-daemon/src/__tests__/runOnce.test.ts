import { describe, expect, it, vi } from 'vitest';
import { runAllowlistOnce } from '../cli-run-once';
import { parseStorageStateFromEnv } from '../config';
import { Mailer } from '../mailer';
import {
  AllowlistUserRow,
  DashboardController,
  SessionExpiredError,
} from '../spotifyDashboard';
import { AllowlistEntry, AllowlistWorkerClient } from '../workerClient';

function makeUsers(count: number): AllowlistUserRow[] {
  return Array.from({ length: count }, (_, i) => ({
    index: i,
    name: `User ${i + 1}`,
    email: `user${i + 1}@example.com`,
    isProtected: false,
  }));
}

function makeEntry(id: string, email: string): AllowlistEntry {
  return {
    id,
    name: `Name ${id}`,
    email,
    createdAt: '2026-12-07T12:00:00.000Z',
    startedAt: '2026-12-07T12:00:00.000Z',
    status: 'processing',
    notifyByEmail: false,
    emailSent: false,
    fastTrack: true,
  };
}

describe('parseStorageStateFromEnv', () => {
  it('decodes base64 SPOTIFY_STORAGE_STATE_B64 and raw SPOTIFY_STORAGE_STATE_JSON', () => {
    const sample = { cookies: [{ name: 'sp_dc', value: 'abc' }], origins: [] };
    const b64 = Buffer.from(JSON.stringify(sample), 'utf8').toString('base64');

    expect(parseStorageStateFromEnv({ SPOTIFY_STORAGE_STATE_B64: b64 })).toEqual(sample);
    expect(
      parseStorageStateFromEnv({ SPOTIFY_STORAGE_STATE_JSON: JSON.stringify(sample) })
    ).toEqual(sample);
    expect(parseStorageStateFromEnv({})).toBeUndefined();
  });
});

describe('runAllowlistOnce (GitHub Actions one-shot runner)', () => {
  it('exits idle without launching browser when queue is empty', async () => {
    const dashboard: DashboardController = {
      openUsersPage: vi.fn(async () => undefined),
      listAllowlistUsers: vi.fn(async () => makeUsers(3)),
      removeFirstEligibleUser: vi.fn(),
      addUser: vi.fn(),
      close: vi.fn(async () => undefined),
    };
    const workerClient: AllowlistWorkerClient = {
      poll: vi.fn(async () => ({
        hasPending: false,
        activeEntry: null,
        queueLength: 0,
        daemon: { online: true, lastSeenAt: null },
      })),
      heartbeat: vi.fn(async () => ({ ok: true, queueLength: 0, hasPending: false })),
      claim: vi.fn(async () => ({ entry: null })),
      progress: vi.fn(),
    };
    const mailer: Mailer = {
      isConfigured: () => true,
      sendUserReadyEmail: vi.fn(async () => true),
      sendSessionExpiredAlert: vi.fn(async () => true),
    };

    const result = await runAllowlistOnce({
      dashboard,
      workerClient,
      mailer,
      protectedEmails: new Set(),
      siteUrl: 'https://nkzr4.github.io/aotd/',
      adminAlertEmail: 'admin@example.com',
      dashboardUsersUrl: 'https://developer.spotify.com/dashboard/cid/users',
      heartbeatIntervalMs: 0,
      maxRunMs: 600_000,
      idleGraceMs: 0,
    });

    expect(result).toEqual({ status: 'idle', processedCount: 0 });
    expect(dashboard.openUsersPage).not.toHaveBeenCalled();
    expect(workerClient.heartbeat).not.toHaveBeenCalled();
  });

  it('drains multiple queued entries in one run and ends with an online heartbeat', async () => {
    const queue = [makeEntry('e1', 'one@example.com'), makeEntry('e2', 'two@example.com')];
    let users = makeUsers(2);
    let nowMs = Date.parse('2026-12-07T12:00:00.000Z');
    const heartbeats: Array<{ online: boolean; reason?: string; allowlistCount?: number }> = [];

    const dashboard: DashboardController = {
      openUsersPage: vi.fn(async () => undefined),
      listAllowlistUsers: vi.fn(async () => users),
      removeFirstEligibleUser: vi.fn(),
      addUser: vi.fn(async (name, email) => {
        users = [...users, { index: users.length, name, email, isProtected: false }];
      }),
      close: vi.fn(async () => undefined),
    };

    const workerClient: AllowlistWorkerClient = {
      poll: vi.fn(async () => ({
        hasPending: queue.length > 0,
        activeEntry: queue[0] ?? null,
        queueLength: queue.length,
        daemon: { online: true, lastSeenAt: null },
      })),
      heartbeat: vi.fn(async (payload) => {
        heartbeats.push(payload);
        return { ok: true, queueLength: queue.length, hasPending: queue.length > 0 };
      }),
      claim: vi.fn(async () => ({ entry: queue[0] ?? null })),
      progress: vi.fn(async (payload) => {
        const entry = queue[0] ?? makeEntry('done', 'done@example.com');
        if (payload.status === 'ready' || payload.status === 'failed') {
          queue.shift();
        }
        return { ok: true, entry };
      }),
    };

    const mailer: Mailer = {
      isConfigured: () => true,
      sendUserReadyEmail: vi.fn(async () => true),
      sendSessionExpiredAlert: vi.fn(async () => true),
    };

    const result = await runAllowlistOnce({
      dashboard,
      workerClient,
      mailer,
      protectedEmails: new Set(),
      siteUrl: 'https://nkzr4.github.io/aotd/',
      adminAlertEmail: 'admin@example.com',
      dashboardUsersUrl: 'https://developer.spotify.com/dashboard/cid/users',
      heartbeatIntervalMs: 0,
      maxRunMs: 600_000,
      idleGraceMs: 1_000,
      sleep: async (ms) => {
        nowMs += ms;
      },
      now: () => nowMs,
    });

    expect(result).toEqual({ status: 'drained', processedCount: 2, allowlistCount: 4 });
    expect(dashboard.addUser).toHaveBeenCalledTimes(2);
    expect(dashboard.close).toHaveBeenCalledTimes(1);
    expect(heartbeats[0]).toEqual({ online: true, allowlistCount: 2 });
    expect(heartbeats.at(-1)).toEqual({ online: true, allowlistCount: 4 });
  });

  it('reports session_expired and alerts admin when stored Spotify cookies expired', async () => {
    const dashboard: DashboardController = {
      openUsersPage: vi.fn(async () => {
        throw new SessionExpiredError();
      }),
      listAllowlistUsers: vi.fn(),
      removeFirstEligibleUser: vi.fn(),
      addUser: vi.fn(),
      close: vi.fn(async () => undefined),
    };
    const workerClient: AllowlistWorkerClient = {
      poll: vi.fn(async () => ({
        hasPending: true,
        activeEntry: makeEntry('e1', 'one@example.com'),
        queueLength: 1,
        daemon: { online: true, lastSeenAt: null },
      })),
      heartbeat: vi.fn(async () => ({ ok: true, queueLength: 1, hasPending: true })),
      claim: vi.fn(),
      progress: vi.fn(),
    };
    const mailer: Mailer = {
      isConfigured: () => true,
      sendUserReadyEmail: vi.fn(async () => true),
      sendSessionExpiredAlert: vi.fn(async () => true),
    };

    const result = await runAllowlistOnce({
      dashboard,
      workerClient,
      mailer,
      protectedEmails: new Set(),
      siteUrl: 'https://nkzr4.github.io/aotd/',
      adminAlertEmail: 'admin@example.com',
      dashboardUsersUrl: 'https://developer.spotify.com/dashboard/cid/users',
      heartbeatIntervalMs: 0,
      maxRunMs: 600_000,
      idleGraceMs: 0,
    });

    expect(result).toEqual({ status: 'session_expired', processedCount: 0 });
    expect(workerClient.heartbeat).toHaveBeenCalledWith({
      online: false,
      reason: 'session_expired',
    });
    expect(mailer.sendSessionExpiredAlert).toHaveBeenCalledTimes(1);
    expect(dashboard.close).toHaveBeenCalledTimes(1);
  });

  it('validates session and restores online heartbeat when forceSessionCheck is true', async () => {
    const dashboard: DashboardController = {
      openUsersPage: vi.fn(async () => undefined),
      listAllowlistUsers: vi.fn(async () => makeUsers(4)),
      removeFirstEligibleUser: vi.fn(),
      addUser: vi.fn(),
      close: vi.fn(async () => undefined),
    };
    const workerClient: AllowlistWorkerClient = {
      poll: vi.fn(async () => ({
        hasPending: false,
        activeEntry: null,
        queueLength: 0,
        daemon: { online: false, lastSeenAt: null, reason: 'session_expired' },
      })),
      heartbeat: vi.fn(async () => ({ ok: true, queueLength: 0, hasPending: false })),
      claim: vi.fn(async () => ({ entry: null })),
      progress: vi.fn(),
    };
    const mailer: Mailer = {
      isConfigured: () => true,
      sendUserReadyEmail: vi.fn(async () => true),
      sendSessionExpiredAlert: vi.fn(async () => true),
    };

    const result = await runAllowlistOnce({
      dashboard,
      workerClient,
      mailer,
      protectedEmails: new Set(),
      siteUrl: 'https://nkzr4.github.io/aotd/',
      adminAlertEmail: 'admin@example.com',
      dashboardUsersUrl: 'https://developer.spotify.com/dashboard/cid/users',
      heartbeatIntervalMs: 0,
      maxRunMs: 600_000,
      idleGraceMs: 0,
      forceSessionCheck: true,
    });

    expect(result).toEqual({ status: 'idle', processedCount: 0, allowlistCount: 4 });
    expect(workerClient.heartbeat).toHaveBeenCalledWith({
      online: true,
      allowlistCount: 4,
    });
  });
});
