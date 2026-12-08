import { Mailer } from './mailer';
import {
  DashboardController,
  SessionExpiredError,
  SpotifyDailyLimitError,
  SpotifyFormValidationError,
} from './spotifyDashboard';
import { AllowlistEntry, AllowlistWorkerClient } from './workerClient';

export const CYCLE_DURATION_MS = 5 * 60 * 1000;
export const REMOVE_OFFSET_MS = 4 * 60 * 1000;
export const ADD_OFFSET_MS = 4 * 60 * 1000 + 40 * 1000;
export const FAST_TRACK_WAIT_MS = 20 * 1000;
export const SESSION_EXPIRED_BACKOFF_MS = 5 * 60 * 1000;

export interface SchedulerConfig {
  protectedEmails: Set<string>;
  siteUrl: string;
  adminAlertEmail: string;
  dashboardUsersUrl: string;
}

export interface SchedulerDeps {
  dashboard: DashboardController;
  workerClient: AllowlistWorkerClient;
  mailer: Mailer;
  config: SchedulerConfig;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export class AllowlistScheduler {
  private readonly dashboard: DashboardController;
  private readonly workerClient: AllowlistWorkerClient;
  private readonly mailer: Mailer;
  private readonly config: SchedulerConfig;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private sessionExpiredAlertSent = false;
  private lastKnownAllowlistCount: number | undefined;

  constructor(deps: SchedulerDeps) {
    this.dashboard = deps.dashboard;
    this.workerClient = deps.workerClient;
    this.mailer = deps.mailer;
    this.config = deps.config;
    this.sleep =
      deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = deps.now ?? (() => Date.now());
  }

  getLastKnownAllowlistCount(): number | undefined {
    return this.lastKnownAllowlistCount;
  }

  private async sleepUntil(targetMs: number): Promise<void> {
    const remaining = targetMs - this.now();
    if (remaining > 0) {
      await this.sleep(remaining);
    }
  }

  async tick(): Promise<'idle' | 'processed' | 'session_expired'> {
    const poll = await this.workerClient.poll();
    if (!poll.hasPending) {
      return 'idle';
    }

    try {
      await this.dashboard.openUsersPage();
      const initialUsers = await this.dashboard.listAllowlistUsers();
      this.lastKnownAllowlistCount = initialUsers.length;
      this.sessionExpiredAlertSent = false;

      const { entry } = await this.workerClient.claim(initialUsers.length);
      if (!entry) {
        return 'idle';
      }

      await this.processEntry(entry, initialUsers);
      return 'processed';
    } catch (err) {
      if (err instanceof SessionExpiredError) {
        await this.handleSessionExpired();
        return 'session_expired';
      }
      throw err;
    }
  }

  private async handleSessionExpired(): Promise<void> {
    await this.workerClient
      .heartbeat({
        online: false,
        reason: 'session_expired',
        allowlistCount: this.lastKnownAllowlistCount,
      })
      .catch(() => undefined);

    if (!this.sessionExpiredAlertSent) {
      this.sessionExpiredAlertSent = true;
      await this.mailer
        .sendSessionExpiredAlert({
          adminEmail: this.config.adminAlertEmail,
          dashboardUrl: this.config.dashboardUsersUrl,
        })
        .catch(() => undefined);
    }
  }

  private async trySendReadyEmail(entry: AllowlistEntry): Promise<boolean> {
    if (!entry.notifyByEmail) return false;
    try {
      return await this.mailer.sendUserReadyEmail({
        name: entry.name,
        email: entry.email,
        siteUrl: this.config.siteUrl,
      });
    } catch (err) {
      console.error(
        `[daemon] Falha ao enviar e-mail de liberação para ${entry.email} (marcando ready mesmo assim):`,
        err
      );
      return false;
    }
  }

  async processEntry(
    entry: AllowlistEntry,
    initialUsers?: Awaited<ReturnType<DashboardController['listAllowlistUsers']>>
  ): Promise<void> {
    try {
      const users = initialUsers ?? (await this.dashboard.listAllowlistUsers());
      this.lastKnownAllowlistCount = users.length;
      const targetEmail = entry.email.trim().toLowerCase();

      // Already present in User Management -> finalize immediately
      if (users.some((u) => u.email === targetEmail)) {
        const emailSent = await this.trySendReadyEmail(entry);
        await this.workerClient.progress({
          id: entry.id,
          status: 'ready',
          allowlistCount: users.length,
          emailSent,
          alreadyPresent: true,
        });
        return;
      }

      if (users.length < 5) {
        const readyMs = this.now() + FAST_TRACK_WAIT_MS;
        await this.workerClient.progress({
          id: entry.id,
          status: 'adding_user',
          fastTrack: true,
          allowlistCount: users.length,
          readyAt: new Date(readyMs).toISOString(),
        });

        await this.dashboard.addUser(entry.name, entry.email);
        const addedAtIso = new Date(this.now()).toISOString();
        const nextCount = Math.min(5, users.length + 1);
        await this.workerClient.progress({
          id: entry.id,
          status: 'adding_user',
          fastTrack: true,
          allowlistCount: nextCount,
          addedAt: addedAtIso,
          readyAt: new Date(readyMs).toISOString(),
        });
        await this.sleepUntil(readyMs);

        this.lastKnownAllowlistCount = nextCount;
        const emailSent = await this.trySendReadyEmail(entry);

        await this.workerClient.progress({
          id: entry.id,
          status: 'ready',
          fastTrack: true,
          allowlistCount: nextCount,
          emailSent,
        });
        return;
      }

      // Full 5-slot rotation: 0:00 -> 4:00 remove #1 -> 4:40 add new -> 5:00 ready
      const parsedStart = entry.startedAt ? Date.parse(entry.startedAt) : Number.NaN;
      const cycleStartMs = Number.isFinite(parsedStart) ? parsedStart : this.now();
      const removeMs = cycleStartMs + REMOVE_OFFSET_MS;
      const addMs = cycleStartMs + ADD_OFFSET_MS;
      const readyMs = cycleStartMs + CYCLE_DURATION_MS;

      await this.workerClient.progress({
        id: entry.id,
        status: 'processing',
        fastTrack: false,
        allowlistCount: users.length,
        removeAt: new Date(removeMs).toISOString(),
        addAt: new Date(addMs).toISOString(),
        readyAt: new Date(readyMs).toISOString(),
      });

      await this.sleepUntil(removeMs);

      await this.workerClient.progress({
        id: entry.id,
        status: 'removing_oldest',
      });

      await this.dashboard.openUsersPage();
      const currentUsers = await this.dashboard.listAllowlistUsers();
      if (currentUsers.length >= 5) {
        await this.dashboard.removeFirstEligibleUser(this.config.protectedEmails);
      }

      await this.sleepUntil(addMs);

      await this.workerClient.progress({
        id: entry.id,
        status: 'adding_user',
      });

      await this.dashboard.addUser(entry.name, entry.email);
      await this.workerClient.progress({
        id: entry.id,
        status: 'adding_user',
        fastTrack: false,
        allowlistCount: 5,
        addedAt: new Date(this.now()).toISOString(),
        readyAt: new Date(readyMs).toISOString(),
      });

      await this.sleepUntil(readyMs);

      this.lastKnownAllowlistCount = 5;
      const emailSent = await this.trySendReadyEmail(entry);

      await this.workerClient.progress({
        id: entry.id,
        status: 'ready',
        fastTrack: false,
        allowlistCount: 5,
        emailSent,
      });
    } catch (err) {
      if (err instanceof SessionExpiredError) {
        throw err;
      }
      if (err instanceof SpotifyDailyLimitError) {
        await this.workerClient.progress({
          id: entry.id,
          status: 'failed',
          dailyLimitReached: true,
          errorMessage:
            'O limite diário de 5 novos usuários na allowlist do Spotify foi atingido hoje. Tente novamente amanhã após a meia-noite.',
        });
        return;
      }
      if (err instanceof SpotifyFormValidationError) {
        await this.workerClient.progress({
          id: entry.id,
          status: 'failed',
          errorMessage: err.message,
        });
        return;
      }
      if (
        err instanceof Error &&
        /não há usuários elegíveis para remoção/i.test(err.message)
      ) {
        await this.workerClient.progress({
          id: entry.id,
          status: 'failed',
          errorMessage:
            'No momento todas as vagas da allowlist estão protegidas pelo administrador. Tente novamente mais tarde.',
        });
        return;
      }
      throw err;
    }
  }
}
