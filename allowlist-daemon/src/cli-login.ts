import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { loadConfig } from './config';
import { SpotifyDashboardController } from './spotifyDashboard';

async function main(): Promise<void> {
  const config = loadConfig({ requireApiConfig: false });
  const dashboard = new SpotifyDashboardController({
    dashboardUsersUrl: config.dashboardUsersUrl,
    executablePath: config.chromiumExecutablePath,
    profileDir: config.browserProfileDir,
    headless: false,
    protectedEmails: config.protectedEmails,
  });

  console.log('[login] Abrindo Chromium visível com perfil persistente:', config.browserProfileDir);
  console.log('[login] Navegando para:', config.dashboardUsersUrl);

  try {
    await dashboard.openUsersPage().catch(() => undefined);

    const rl = readline.createInterface({ input, output });
    await rl.question(
      '\nFaça login na sua conta do Spotify for Developers no navegador aberto e navegue até User Management.\nQuando terminar, pressione ENTER aqui para validar a sessão...'
    );
    rl.close();

    await dashboard.openUsersPage();
    const users = await dashboard.listAllowlistUsers();
    console.log(`\n[login] Sessão validada com sucesso! Usuários encontrados na allowlist: ${users.length}`);
    for (const user of users) {
      console.log(
        `  #${user.index + 1} ${user.name} <${user.email}>${user.isProtected ? ' [PROTECTED]' : ''}`
      );
    }
  } finally {
    await dashboard.close();
  }
}

void main().catch((err) => {
  console.error('[login] Falha ao validar login:', err);
  process.exit(1);
});
