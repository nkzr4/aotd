import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_ROOT = path.resolve(__dirname, '..');

export interface DaemonConfig {
  apiBaseUrl: string;
  adminToken: string;
  spotifyClientId: string;
  dashboardUsersUrl: string;
  protectedEmails: Set<string>;
  siteUrl: string;
  gmailUser: string;
  gmailAppPassword: string;
  adminAlertEmail: string;
  chromiumExecutablePath: string;
  browserProfileDir: string;
  headless: boolean;
  pollIntervalMs: number;
  heartbeatIntervalMs: number;
}

function parseBool(raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return defaultValue;
  const v = raw.trim().toLowerCase();
  return v !== 'false' && v !== '0' && v !== 'no';
}

function parsePositiveInt(raw: string | undefined, defaultValue: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return defaultValue;
  return Math.trunc(n);
}

export function loadConfig(options?: { requireApiConfig?: boolean }): DaemonConfig {
  dotenv.config({ path: path.join(DAEMON_ROOT, '.env') });

  const apiBaseUrl = (process.env.API_BASE_URL ?? '').trim().replace(/\/+$/, '');
  const adminToken = (process.env.ALLOWLIST_ADMIN_TOKEN ?? '').trim();
  const spotifyClientId = (process.env.SPOTIFY_CLIENT_ID ?? '').trim();

  const rawDashboardUrl = (process.env.SPOTIFY_DASHBOARD_USERS_URL ?? '').trim();
  const dashboardUsersUrl =
    rawDashboardUrl ||
    (spotifyClientId
      ? `https://developer.spotify.com/dashboard/${spotifyClientId}/users`
      : '');

  const requireApi = options?.requireApiConfig ?? true;
  if (requireApi && (!apiBaseUrl || !adminToken)) {
    throw new Error(
      'API_BASE_URL e ALLOWLIST_ADMIN_TOKEN são obrigatórios no arquivo allowlist-daemon/.env.'
    );
  }
  if (!dashboardUsersUrl) {
    throw new Error(
      'Defina SPOTIFY_CLIENT_ID ou SPOTIFY_DASHBOARD_USERS_URL no arquivo allowlist-daemon/.env.'
    );
  }

  const protectedEmails = new Set(
    (process.env.PROTECTED_EMAILS ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );

  const rawProfileDir = (process.env.BROWSER_PROFILE_DIR ?? '.browser-profile').trim();
  const browserProfileDir = path.isAbsolute(rawProfileDir)
    ? rawProfileDir
    : path.resolve(DAEMON_ROOT, rawProfileDir);

  const gmailUser = (process.env.GMAIL_USER ?? '').trim();
  const gmailAppPassword = (process.env.GMAIL_APP_PASSWORD ?? '').replace(/\s+/g, '');
  const adminAlertEmail = (process.env.ADMIN_ALERT_EMAIL ?? gmailUser).trim();

  return {
    apiBaseUrl,
    adminToken,
    spotifyClientId,
    dashboardUsersUrl,
    protectedEmails,
    siteUrl: (process.env.SITE_URL ?? 'https://nkzr4.github.io/album-of-the-day/').trim(),
    gmailUser,
    gmailAppPassword,
    adminAlertEmail,
    chromiumExecutablePath: (
      process.env.CHROMIUM_EXECUTABLE_PATH ?? '/usr/bin/chromium'
    ).trim(),
    browserProfileDir,
    headless: parseBool(process.env.HEADLESS, true),
    pollIntervalMs: parsePositiveInt(process.env.POLL_INTERVAL_MS, 10_000),
    heartbeatIntervalMs: parsePositiveInt(process.env.HEARTBEAT_INTERVAL_MS, 30_000),
  };
}
