import { loadConfig } from './config';
import { GmailAllowlistMailer, Mailer } from './mailer';
import { AllowlistScheduler } from './scheduler';
import {
  DashboardController,
  SessionExpiredError,
  SpotifyDashboardController,
} from './spotifyDashboard';
import { AllowlistWorkerClient, HttpWorkerAllowlistClient } from './workerClient';

export interface RunOnceResult {
  status: 'idle' | 'drained' | 'session_expired' | 'time_limit';
  processedCount: number;
  allowlistCount?: number;
}

export interface RunOnceDeps {
  dashboard: DashboardController;
  workerClient: AllowlistWorkerClient;
  mailer: Mailer;
  protectedEmails: Set<string>;
  siteUrl: string;
  adminAlertEmail: string;
  dashboardUsersUrl: string;
  heartbeatIntervalMs: number;
  maxRunMs: number;
  idleGraceMs: number;
  forceSessionCheck?: boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export async function runAllowlistOnce(deps: RunOnceDeps): Promise<RunOnceResult> {
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? (() => Date.now());
  const startedAt = now();

  const initialPoll = await deps.workerClient.poll();
  if (!initialPoll.hasPending && !deps.forceSessionCheck) {
    console.log('[runner] Nenhuma solicitação pendente na fila. Encerrando sem abrir navegador.');
    return { status: 'idle', processedCount: 0 };
  }

  const scheduler = new AllowlistScheduler({
    dashboard: deps.dashboard,
    workerClient: deps.workerClient,
    mailer: deps.mailer,
    config: {
      protectedEmails: deps.protectedEmails,
      siteUrl: deps.siteUrl,
      adminAlertEmail: deps.adminAlertEmail,
      dashboardUsersUrl: deps.dashboardUsersUrl,
    },
    sleep,
    now,
  });

  let latestCount: number | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let processedCount = 0;

  try {
    try {
      await deps.dashboard.openUsersPage();
      const users = await deps.dashboard.listAllowlistUsers();
      latestCount = users.length;
      console.log(
        `[runner] Sessão do Spotify for Developers ativa (${users.length}/5 usuários na allowlist).`
      );
    } catch (err) {
      if (err instanceof SessionExpiredError) {
        console.warn(
          '[runner] Sessão do Spotify for Developers expirada. Pausando automação e alertando administrador.'
        );
        await deps.workerClient
          .heartbeat({ online: false, reason: 'session_expired' })
          .catch(() => undefined);
        await deps.mailer
          .sendSessionExpiredAlert({
            adminEmail: deps.adminAlertEmail,
            dashboardUrl: deps.dashboardUsersUrl,
          })
          .catch(() => undefined);
        return { status: 'session_expired', processedCount: 0 };
      }
      throw err;
    }

    await deps.workerClient
      .heartbeat({ online: true, allowlistCount: latestCount })
      .catch((err) => {
        console.warn('[runner] Falha ao enviar heartbeat inicial:', err);
      });

    if (deps.heartbeatIntervalMs > 0) {
      heartbeatTimer = setInterval(() => {
        const count = scheduler.getLastKnownAllowlistCount() ?? latestCount;
        void deps.workerClient
          .heartbeat({ online: true, allowlistCount: count })
          .catch((err) => {
            console.warn('[runner] Erro no heartbeat periódico:', err);
          });
      }, deps.heartbeatIntervalMs);
      heartbeatTimer.unref?.();
    }

    while (now() - startedAt < deps.maxRunMs) {
      const tickResult = await scheduler.tick();
      latestCount = scheduler.getLastKnownAllowlistCount() ?? latestCount;

      if (tickResult === 'session_expired') {
        return {
          status: 'session_expired',
          processedCount,
          allowlistCount: latestCount,
        };
      }

      if (tickResult === 'processed') {
        processedCount += 1;
        console.log(
          `[runner] Solicitação concluída (total nesta execução: ${processedCount}). Verificando próxima...`
        );
        continue;
      }

      // tickResult === 'idle': brief grace wait to catch any request that arrived right as the last item finished
      if (deps.idleGraceMs > 0 && now() - startedAt + deps.idleGraceMs < deps.maxRunMs) {
        await sleep(deps.idleGraceMs);
        const recheck = await deps.workerClient.poll();
        if (recheck.hasPending) {
          continue;
        }
      }

      await deps.workerClient
        .heartbeat({ online: true, allowlistCount: latestCount })
        .catch(() => undefined);

      return {
        status: processedCount > 0 ? 'drained' : 'idle',
        processedCount,
        allowlistCount: latestCount,
      };
    }

    console.log(
      `[runner] Limite máximo de tempo (${Math.round(deps.maxRunMs / 60_000)} min) atingido; encerrando execução atual com segurança.`
    );
    await deps.workerClient
      .heartbeat({ online: true, allowlistCount: latestCount })
      .catch(() => undefined);

    return {
      status: 'time_limit',
      processedCount,
      allowlistCount: latestCount,
    };
  } finally {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
    }
    await deps.dashboard.close();
  }
}

async function main(): Promise<void> {
  const config = loadConfig({ requireApiConfig: true });
  const forceSessionCheck = ['1', 'true', 'yes'].includes(
    (process.env.FORCE_SESSION_CHECK ?? '').trim().toLowerCase()
  );

  const workerClient = new HttpWorkerAllowlistClient(config.apiBaseUrl, config.adminToken);
  const mailer = new GmailAllowlistMailer(config.gmailUser, config.gmailAppPassword);
  const dashboard = new SpotifyDashboardController({
    dashboardUsersUrl: config.dashboardUsersUrl,
    executablePath: config.chromiumExecutablePath,
    profileDir: config.browserProfileDir,
    storageState: config.storageState,
    headless: config.headless,
    protectedEmails: config.protectedEmails,
  });

  const result = await runAllowlistOnce({
    dashboard,
    workerClient,
    mailer,
    protectedEmails: config.protectedEmails,
    siteUrl: config.siteUrl,
    adminAlertEmail: config.adminAlertEmail,
    dashboardUsersUrl: config.dashboardUsersUrl,
    heartbeatIntervalMs: config.heartbeatIntervalMs,
    maxRunMs: config.maxRunMs,
    idleGraceMs: config.idleGraceMs,
    forceSessionCheck,
  });

  console.log('[runner] Finalizado:', JSON.stringify(result));
  if (result.status === 'session_expired') {
    process.exitCode = 1;
  }
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('cli-run-once.ts') || process.argv[1].endsWith('cli-run-once.js'));

if (isEntrypoint) {
  void main().catch((err) => {
    console.error('[runner] Falha fatal na execução:', err);
    process.exit(1);
  });
}
