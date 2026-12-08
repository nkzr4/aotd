import {
  Browser,
  BrowserContext,
  BrowserContextOptions,
  Locator,
  Page,
  chromium,
} from 'playwright-core';

export class SessionExpiredError extends Error {
  constructor(message = 'Sessão do Spotify for Developers expirada ou não autenticada.') {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

export class SpotifyFormValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpotifyFormValidationError';
  }
}

export class SpotifyDailyLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpotifyDailyLimitError';
  }
}

export interface AllowlistUserRow {
  index: number;
  name: string;
  email: string;
  isProtected: boolean;
}

export interface DashboardController {
  openUsersPage(): Promise<void>;
  listAllowlistUsers(): Promise<AllowlistUserRow[]>;
  removeFirstEligibleUser(protectedEmails: Set<string>): Promise<AllowlistUserRow>;
  addUser(name: string, email: string): Promise<void>;
  close(): Promise<void>;
}

const EMAIL_IN_TEXT = /([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/i;

export class SpotifyDashboardController implements DashboardController {
  private readonly dashboardUsersUrl: string;
  private readonly executablePath?: string;
  private readonly profileDir: string;
  private readonly storageState?: BrowserContextOptions['storageState'];
  private readonly headless: boolean;
  private readonly protectedEmails: Set<string>;
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;

  constructor(options: {
    dashboardUsersUrl: string;
    executablePath?: string;
    profileDir: string;
    storageState?: BrowserContextOptions['storageState'];
    headless: boolean;
    protectedEmails?: Set<string>;
  }) {
    this.dashboardUsersUrl = options.dashboardUsersUrl;
    this.executablePath = options.executablePath?.trim() || undefined;
    this.profileDir = options.profileDir;
    this.storageState = options.storageState;
    this.headless = options.headless;
    this.protectedEmails = options.protectedEmails ?? new Set();
  }

  private async ensurePage(): Promise<Page> {
    if (!this.context) {
      const commonLaunchArgs = ['--no-sandbox', '--disable-blink-features=AutomationControlled'];
      if (this.storageState) {
        this.browser = await chromium.launch({
          ...(this.executablePath ? { executablePath: this.executablePath } : {}),
          headless: this.headless,
          args: commonLaunchArgs,
        });
        this.context = await this.browser.newContext({
          storageState: this.storageState,
          viewport: { width: 1280, height: 900 },
        });
      } else {
        this.context = await chromium.launchPersistentContext(this.profileDir, {
          ...(this.executablePath ? { executablePath: this.executablePath } : {}),
          headless: this.headless,
          viewport: { width: 1280, height: 900 },
          args: commonLaunchArgs,
        });
      }
    }
    if (!this.page || this.page.isClosed()) {
      const existing = this.context.pages();
      this.page = existing[0] ?? (await this.context.newPage());
    }
    return this.page;
  }

  async exportStorageState(): Promise<Awaited<ReturnType<BrowserContext['storageState']>>> {
    await this.ensurePage();
    if (!this.context) {
      throw new Error('Contexto do navegador não inicializado para exportar sessão.');
    }
    return this.context.storageState();
  }

  async openUsersPage(): Promise<void> {
    const page = await this.ensurePage();
    await page.goto(this.dashboardUsersUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 30_000,
    });
    await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => undefined);
    await page.waitForTimeout(800);

    const currentUrl = page.url();
    if (
      currentUrl.includes('accounts.spotify.com') ||
      currentUrl.includes('/login') ||
      currentUrl.includes('authorize')
    ) {
      throw new SessionExpiredError();
    }

    const hasUsersHeadingOrForm = await page
      .locator('table, [role="table"], input[type="email"], h1, h2')
      .filter({ hasText: /user\s*management|users|full\s*name|email/i })
      .first()
      .isVisible()
      .catch(() => false);

    const hasLoginButton = await page
      .getByRole('button', { name: /^log\s*in$/i })
      .or(page.getByRole('link', { name: /^log\s*in$/i }))
      .first()
      .isVisible()
      .catch(() => false);

    if (hasLoginButton && !hasUsersHeadingOrForm) {
      throw new SessionExpiredError();
    }
  }

  private async getRowLocators(page: Page): Promise<Locator> {
    const tableRows = page.locator('table tbody tr');
    if ((await tableRows.count()) > 0) {
      return tableRows;
    }
    return page.locator('[role="row"]').filter({ hasText: '@' });
  }

  async listAllowlistUsers(): Promise<AllowlistUserRow[]> {
    const page = await this.ensurePage();
    const rowsLocator = await this.getRowLocators(page);
    const count = await rowsLocator.count();
    const users: AllowlistUserRow[] = [];

    for (let i = 0; i < count; i += 1) {
      const row = rowsLocator.nth(i);
      const rawText = (await row.innerText().catch(() => '')).trim();
      const emailMatch = EMAIL_IN_TEXT.exec(rawText);
      if (!emailMatch) continue;

      const email = emailMatch[1].trim().toLowerCase();
      let name = '';
      const cells = row.locator('td, [role="cell"]');
      const cellCount = await cells.count();
      if (cellCount >= 2) {
        for (let c = 0; c < cellCount; c += 1) {
          const cellText = (await cells.nth(c).innerText().catch(() => '')).trim();
          if (cellText && !cellText.toLowerCase().includes(email) && !/^(remove|delete|edit|\.\.\.)$/i.test(cellText)) {
            name = cellText.split('\n')[0].trim();
            break;
          }
        }
      }
      if (!name) {
        const lines = rawText
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !l.toLowerCase().includes(email));
        name = lines[0] ?? email;
      }

      users.push({
        index: users.length,
        name,
        email,
        isProtected: this.protectedEmails.has(email),
      });
    }

    return users;
  }

  async removeFirstEligibleUser(protectedEmails: Set<string>): Promise<AllowlistUserRow> {
    const page = await this.ensurePage();
    const users = await this.listAllowlistUsers();
    const target = users.find((u) => !protectedEmails.has(u.email));
    if (!target) {
      throw new Error(
        'Não há usuários elegíveis para remoção (todos os e-mails estão em PROTECTED_EMAILS ou a lista está vazia).'
      );
    }

    const rowsLocator = await this.getRowLocators(page);
    const matchingRow = rowsLocator.filter({ hasText: target.email }).first();
    if ((await matchingRow.count()) === 0) {
      throw new Error(`Linha do usuário ${target.email} não encontrada na tabela.`);
    }

    // Try direct remove/delete button inside the row first
    const directBtn = matchingRow
      .locator(
        'button[aria-label*="remove" i], button[aria-label*="delete" i], button:has-text("Remove"), button:has-text("Delete"), [data-testid*="remove" i], [data-testid*="delete" i]'
      )
      .first();

    if (await directBtn.isVisible().catch(() => false)) {
      await directBtn.click();
    } else {
      // Otherwise open row overflow menu ("..." / more actions) and click Remove/Delete
      const overflowBtn = matchingRow
        .locator(
          'button[aria-haspopup], button[aria-label*="more" i], button[aria-label*="action" i], button[aria-label*="menu" i], button'
        )
        .last();
      await overflowBtn.click();

      const menuRemove = page
        .locator(
          '[role="menu"] button, [role="menu"] [role="menuitem"], [role="listbox"] [role="option"], [data-radix-popper-content-wrapper] button'
        )
        .filter({ hasText: /remove|delete|excluir/i })
        .first();
      await menuRemove.waitFor({ state: 'visible', timeout: 5_000 });
      await menuRemove.click();
    }

    // Confirm modal if Spotify opens a confirmation dialog
    const confirmBtn = page
      .locator('[role="dialog"] button, [role="alertdialog"] button')
      .filter({ hasText: /remove|delete|confirm|yes/i })
      .first();
    if (await confirmBtn.isVisible({ timeout: 1_500 }).catch(() => false)) {
      await confirmBtn.click();
    }

    // Wait until target email disappears from table
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const updated = await this.listAllowlistUsers();
      if (!updated.some((u) => u.email === target.email)) {
        return target;
      }
      await page.waitForTimeout(500);
    }

    throw new Error(`Tempo esgotado aguardando remoção de ${target.email} na página User Management.`);
  }

  private async resolveFormLocators(page: Page): Promise<{
    nameInput: Locator;
    emailInput: Locator;
    addButton: Locator;
  }> {
    const nameInput = page
      .getByLabel(/full\s*name|name/i)
      .or(page.locator('input[placeholder*="name" i], input[name*="name" i]'))
      .or(page.locator('form input[type="text"]'))
      .first();

    const emailInput = page
      .getByLabel(/e-?mail/i)
      .or(page.locator('input[type="email"], input[placeholder*="email" i], input[name*="email" i]'))
      .first();

    const addButton = page
      .getByRole('button', { name: /add\s*user|add/i })
      .or(page.locator('form button[type="submit"]'))
      .first();

    return { nameInput, emailInput, addButton };
  }

  async inspectLocators(): Promise<{
    nameInputVisible: boolean;
    emailInputVisible: boolean;
    addButtonVisible: boolean;
    addButtonDisabled: boolean;
  }> {
    const page = await this.ensurePage();
    const { nameInput, emailInput, addButton } = await this.resolveFormLocators(page);
    return {
      nameInputVisible: await nameInput.isVisible().catch(() => false),
      emailInputVisible: await emailInput.isVisible().catch(() => false),
      addButtonVisible: await addButton.isVisible().catch(() => false),
      addButtonDisabled: await addButton.isDisabled().catch(() => true),
    };
  }

  async addUser(name: string, email: string): Promise<void> {
    const page = await this.ensurePage();
    const normalizedEmail = email.trim().toLowerCase();
    const { nameInput, emailInput, addButton } = await this.resolveFormLocators(page);

    await nameInput.waitFor({ state: 'visible', timeout: 10_000 });
    await emailInput.waitFor({ state: 'visible', timeout: 10_000 });

    await nameInput.fill(name.trim());
    await emailInput.fill(normalizedEmail);
    await addButton.click();

    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const updated = await this.listAllowlistUsers();
      if (updated.some((u) => u.email === normalizedEmail)) {
        return;
      }

      const errorLocator = page
        .locator('[role="alert"], [aria-invalid="true"] ~ *, [class*="error" i]')
        .filter({ hasText: /invalid|valid|already|limit|maximum|email|required|error/i })
        .first();
      if (await errorLocator.isVisible().catch(() => false)) {
        const msg = (await errorLocator.innerText().catch(() => '')).trim();
        if (msg) {
          if (
            /24\s*h|daily|too\s*many|quota|rate\s*limit|maximum\s+number\s+of\s+users\s+added|try\s+again\s+(later|tomorrow)/i.test(
              msg
            )
          ) {
            throw new SpotifyDailyLimitError(
              `O limite diário de 5 novos usuários na allowlist do Spotify foi atingido hoje (${msg}). Tente novamente amanhã após a meia-noite.`
            );
          }
          throw new SpotifyFormValidationError(
            `O Spotify recusou o cadastro (${msg}). Confira se o nome e o e-mail estão corretos.`
          );
        }
      }

      await page.waitForTimeout(500);
    }

    throw new SpotifyFormValidationError(
      'Não foi possível confirmar a inclusão na allowlist do Spotify. Verifique se o e-mail é válido e tente novamente.'
    );
  }

  async close(): Promise<void> {
    if (this.context) {
      await this.context.close().catch(() => undefined);
      this.context = null;
      this.page = null;
    }
    if (this.browser) {
      await this.browser.close().catch(() => undefined);
      this.browser = null;
    }
  }
}
