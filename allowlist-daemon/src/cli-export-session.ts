import fs from 'node:fs';
import { loadConfig } from './config';
import { SessionExpiredError, SpotifyDashboardController } from './spotifyDashboard';

async function main(): Promise<void> {
  const config = loadConfig({ requireApiConfig: false, ignoreStorageState: true });
  const dashboard = new SpotifyDashboardController({
    dashboardUsersUrl: config.dashboardUsersUrl,
    executablePath: config.chromiumExecutablePath,
    profileDir: config.browserProfileDir,
    headless: true,
    protectedEmails: config.protectedEmails,
  });

  try {
    await dashboard.openUsersPage();
    const users = await dashboard.listAllowlistUsers();
    const state = await dashboard.exportStorageState();
    const b64 = Buffer.from(JSON.stringify(state), 'utf8').toString('base64');

    fs.writeFileSync(config.sessionExportPath, `${b64}\n`, { mode: 0o600 });

    console.log(
      `[export-session] Sessão validada (${users.length}/5 usuários na allowlist) e exportada com sucesso!`
    );
    console.log(`[export-session] Arquivo gerado (permissão 0600, ignorado pelo git): ${config.sessionExportPath}`);
    console.log(
      '[export-session] Copie o conteúdo desse arquivo para o Secret SPOTIFY_STORAGE_STATE_B64 em Settings -> Secrets and variables -> Actions no GitHub.'
    );
  } catch (err) {
    if (err instanceof SessionExpiredError) {
      console.error(
        '[export-session] Sessão expirada ou não autenticada. Execute primeiro: npm run allowlist:login'
      );
      process.exitCode = 1;
    } else {
      throw err;
    }
  } finally {
    await dashboard.close();
  }
}

void main().catch((err) => {
  console.error('[export-session] Erro ao exportar sessão:', err);
  process.exit(1);
});
