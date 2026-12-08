import { loadConfig } from './config';
import { SessionExpiredError, SpotifyDashboardController } from './spotifyDashboard';

async function main(): Promise<void> {
  const config = loadConfig({ requireApiConfig: false });
  const dashboard = new SpotifyDashboardController({
    dashboardUsersUrl: config.dashboardUsersUrl,
    executablePath: config.chromiumExecutablePath,
    profileDir: config.browserProfileDir,
    storageState: config.storageState,
    headless: config.headless,
    protectedEmails: config.protectedEmails,
  });

  try {
    await dashboard.openUsersPage();
    const users = await dashboard.listAllowlistUsers();
    const locators = await dashboard.inspectLocators();

    console.log('[inspect] Sessão autenticada: SIM');
    console.log(`[inspect] Usuários na allowlist (${users.length}/5):`);
    for (const user of users) {
      console.log(
        `  #${user.index + 1} ${user.name} <${user.email}>${user.isProtected ? ' [PROTECTED]' : ''}`
      );
    }
    console.log('[inspect] Seletores do formulário:', locators);
  } catch (err) {
    if (err instanceof SessionExpiredError) {
      console.error('[inspect] Sessão expirada ou não autenticada. Execute: npm run allowlist:login');
      process.exitCode = 1;
    } else {
      throw err;
    }
  } finally {
    await dashboard.close();
  }
}

void main().catch((err) => {
  console.error('[inspect] Erro ao inspecionar User Management:', err);
  process.exit(1);
});
