import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import type { BrowserContextOptions } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_ROOT = path.resolve(__dirname, '..');

export type StorageStateOption = BrowserContextOptions['storageState'];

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
  chromiumExecutablePath?: string;
  browserProfileDir: string;
  storageState?: StorageStateOption;
  sessionExportPath: string;
  headless: boolean;
  pollIntervalMs: number;
  heartbeatIntervalMs: number;
  maxRunMs: number;
  idleGraceMs: number;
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

export function parseStorageStateFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  baseDir: string = DAEMON_ROOT
): StorageStateOption | undefined {
  const rawB64 = (env.SPOTIFY_STORAGE_STATE_B64 ?? '').trim();
  if (rawB64) {
    const decoded = Buffer.from(rawB64.replace(/\s+/g, ''), 'base64').toString('utf8');
    return JSON.parse(decoded) as StorageStateOption;
  }

  const rawJson = (env.SPOTIFY_STORAGE_STATE_JSON ?? '').trim();
  if (rawJson) {
    return JSON.parse(rawJson) as StorageStateOption;
  }

  const rawPath = (env.SPOTIFY_STORAGE_STATE_PATH ?? '').trim();
  if (rawPath) {
    return path.isAbsolute(rawPath) ? rawPath : path.resolve(baseDir, rawPath);
  }

  return undefined;
}

function resolveChromiumExecutablePath(env: NodeJS.ProcessEnv): string | undefined {
  if (env.CHROMIUM_EXECUTABLE_PATH !== undefined) {
    const explicit = env.CHROMIUM_EXECUTABLE_PATH.trim();
    return explicit || undefined;
  }
  if (parseBool(env.CI, false)) {
    return undefined;
  }
  return fs.existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined;
}

export function loadConfig(options?: {
  requireApiConfig?: boolean;
  ignoreStorageState?: boolean;
}): DaemonConfig {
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
      'API_BASE_URL e ALLOWLIST_ADMIN_TOKEN são obrigatórios no arquivo allowlist-daemon/.env (ou secrets do GitHub Actions).'
    );
  }
  if (!dashboardUsersUrl) {
    throw new Error(
      'Defina SPOTIFY_CLIENT_ID ou SPOTIFY_DASHBOARD_USERS_URL no arquivo allowlist-daemon/.env (ou secrets do GitHub Actions).'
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

  const rawExportPath = (process.env.SESSION_EXPORT_PATH ?? '.session-b64.txt').trim();
  const sessionExportPath = path.isAbsolute(rawExportPath)
    ? rawExportPath
    : path.resolve(DAEMON_ROOT, rawExportPath);

  const storageState = options?.ignoreStorageState
    ? undefined
    : parseStorageStateFromEnv(process.env, DAEMON_ROOT);

  const gmailUser = (process.env.GMAIL_USER ?? '').trim();
  const gmailAppPassword = (process.env.GMAIL_APP_PASSWORD ?? '').replace(/\s+/g, '');
  const adminAlertEmail = (process.env.ADMIN_ALERT_EMAIL ?? gmailUser).trim();

  return {
    apiBaseUrl,
    adminToken,
    spotifyClientId,
    dashboardUsersUrl,
    protectedEmails,
    siteUrl: (process.env.SITE_URL ?? 'https://nkzr4.github.io/aotd/').trim(),
    gmailUser,
    gmailAppPassword,
    adminAlertEmail,
    chromiumExecutablePath: resolveChromiumExecutablePath(process.env),
    browserProfileDir,
    storageState,
    sessionExportPath,
    headless: parseBool(process.env.HEADLESS, true),
    pollIntervalMs: parsePositiveInt(process.env.POLL_INTERVAL_MS, 10_000),
    heartbeatIntervalMs: parsePositiveInt(process.env.HEARTBEAT_INTERVAL_MS, 30_000),
    maxRunMs: parsePositiveInt(process.env.MAX_RUN_MS, 22 * 60 * 1000),
    idleGraceMs: parsePositiveInt(process.env.IDLE_GRACE_MS, 5_000),
  };
}
