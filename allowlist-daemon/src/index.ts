import { loadConfig } from './config';
import { GmailAllowlistMailer } from './mailer';
import { AllowlistScheduler, SESSION_EXPIRED_BACKOFF_MS } from './scheduler';
import { SessionExpiredError, SpotifyDashboardController } from './spotifyDashboard';
import { HttpWorkerAllowlistClient } from './workerClient';

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  const config = loadConfig({ requireApiConfig: true });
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

  const scheduler = new AllowlistScheduler({
    dashboard,
    workerClient,
    mailer,
    config: {
      protectedEmails: config.protectedEmails,
      siteUrl: config.siteUrl,
      adminAlertEmail: config.adminAlertEmail,
      dashboardUsersUrl: config.dashboardUsersUrl,
    },
  });

  let shuttingDown = false;
  let sessionPaused = false;
  let initialCount: number | undefined;

  try {
    await dashboard.openUsersPage();
    const users = await dashboard.listAllowlistUsers();
    initialCount = users.length;
    console.log(
      `[daemon] Sessão do Spotify for Developers ativa (${users.length} usuários na allowlist).`
    );
  } catch (err) {
    if (err instanceof SessionExpiredError) {
      sessionPaused = true;
      console.warn(
        '[daemon] Sessão do Spotify for Developers expirada. Pausando fila como offline e alertando administrador.'
      );
      await workerClient
        .heartbeat({ online: false, reason: 'session_expired' })
        .catch(() => undefined);
      await mailer
        .sendSessionExpiredAlert({
          adminEmail: config.adminAlertEmail,
          dashboardUrl: config.dashboardUsersUrl,
        })
        .catch(() => undefined);
    } else {
      throw err;
    }
  }

  if (!sessionPaused) {
    await workerClient
      .heartbeat({ online: true, allowlistCount: initialCount })
      .catch((err) => {
        console.warn('[daemon] Falha ao enviar heartbeat inicial:', err);
      });
  }

  const heartbeatTimer = setInterval(() => {
    if (shuttingDown) return;
    const count = scheduler.getLastKnownAllowlistCount() ?? initialCount;
    void workerClient
      .heartbeat(
        sessionPaused
          ? { online: false, reason: 'session_expired', allowlistCount: count }
          : { online: true, allowlistCount: count }
      )
      .catch((err) => {
        console.warn('[daemon] Erro no heartbeat periódico:', err);
      });
  }, config.heartbeatIntervalMs);

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(heartbeatTimer);
    console.log(`[daemon] Recebido ${signal}. Sinalizando offline e encerrando...`);
    const count = scheduler.getLastKnownAllowlistCount() ?? initialCount;
    await workerClient
      .heartbeat({ online: false, reason: 'shutdown', allowlistCount: count })
      .catch(() => undefined);
    await dashboard.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  while (!shuttingDown) {
    try {
      if (sessionPaused) {
        await sleep(SESSION_EXPIRED_BACKOFF_MS);
        if (shuttingDown) break;
        try {
          await dashboard.openUsersPage();
          const users = await dashboard.listAllowlistUsers();
          initialCount = users.length;
          sessionPaused = false;
          await workerClient.heartbeat({ online: true, allowlistCount: users.length });
          console.log('[daemon] Sessão do Spotify for Developers restaurada!');
        } catch (err) {
          if (!(err instanceof SessionExpiredError)) {
            console.error('[daemon] Erro ao verificar sessão:', err);
          }
          continue;
        }
      }

      const result = await scheduler.tick();
      if (result === 'session_expired') {
        sessionPaused = true;
        continue;
      }
      if (result === 'idle') {
        await sleep(config.pollIntervalMs);
      }
    } catch (err) {
      console.error('[daemon] Erro inesperado no ciclo de fila:', err);
      await sleep(config.pollIntervalMs);
    }
  }
}

void main().catch((err) => {
  console.error('[daemon] Falha fatal ao iniciar:', err);
  process.exit(1);
});
