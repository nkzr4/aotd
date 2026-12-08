const SPOTIFY_AUTH_URL = 'https://accounts.spotify.com/authorize';
const SPOTIFY_TOKEN_URL = 'https://accounts.spotify.com/api/token';
const READ_ONLY_SCOPES = 'user-read-recently-played user-top-read user-library-read';

const VERIFIER_KEY = 'aotd_pkce_verifier_v1';
const STATE_KEY = 'aotd_pkce_state_v1';
const PKCE_BACKUP_KEY = 'aotd_pkce_backup_v1';
const PKCE_TTL_MS = 10 * 60 * 1000;
const TOKEN_KEY = 'aotd_spotify_oauth_token_v1';
const USER_ID_KEY = 'aotd_spotify_user_id_v1';
const USER_NAME_KEY = 'aotd_spotify_user_name_v1';
const TOKEN_REFRESH_MARGIN_MS = 60_000;

export const SPOTIFY_ALLOWLIST_MSG =
  'Esta conta do Spotify não está autorizada na lista de acesso (allowlist) do aplicativo. Peça ao administrador para adicionar o e-mail da sua conta no Spotify Developer Dashboard e tente novamente.';

export const SPOTIFY_SESSION_EXPIRED_MSG =
  'Sua sessão do Spotify expirou. Conecte sua conta novamente para continuar.';

export class SpotifyAllowlistError extends Error {
  readonly code = 'SPOTIFY_NOT_ALLOWLISTED';
  constructor(message = SPOTIFY_ALLOWLIST_MSG) {
    super(message);
    this.name = 'SpotifyAllowlistError';
  }
}

export class SpotifyUnauthorizedError extends Error {
  readonly code = 'SPOTIFY_UNAUTHORIZED';
  constructor(message = SPOTIFY_SESSION_EXPIRED_MSG) {
    super(message);
    this.name = 'SpotifyUnauthorizedError';
  }
}

function isAllowlistErrorText(text: string): boolean {
  return /not\s+registered|developer\.spotify\.com\/dashboard|allowlist|user\s+may\s+not\s+be\s+registered/i.test(
    text
  );
}

interface StoredToken {
  accessToken: string;
  expiresAt: number;
  refreshToken?: string;
}

interface StoredPkceBackup {
  verifier: string;
  state: string;
  expiresAt: number;
}

let inFlightCallbackCode: string | null = null;
let inFlightCallbackPromise: Promise<{
  accessToken: string;
  userId: string | null;
} | null> | null = null;
let inFlightRefreshPromise: Promise<string | null> | null = null;

function getClientId(): string {
  return (import.meta.env.VITE_SPOTIFY_CLIENT_ID ?? '').trim();
}

export function isSpotifyOAuthConfigured(): boolean {
  return getClientId().length > 0;
}

export function getRedirectUri(): string {
  const cleanPath = window.location.pathname.replace(/index\.html$/i, '');
  return `${window.location.origin}${cleanPath || '/'}`;
}

export function hasSpotifyOAuthCallbackParams(): boolean {
  try {
    const url = new URL(window.location.href);
    return url.searchParams.has('code') || url.searchParams.has('error');
  } catch {
    return false;
  }
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function generateCodeVerifier(length = 64): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes).slice(0, 96);
}

export async function generateCodeChallenge(verifier: string): Promise<string> {
  const data = new TextEncoder().encode(verifier);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return toBase64Url(new Uint8Array(digest));
}

function savePkceParams(verifier: string, state: string): void {
  try {
    sessionStorage.setItem(VERIFIER_KEY, verifier);
    sessionStorage.setItem(STATE_KEY, state);
  } catch {
    // ignore storage errors
  }
  try {
    const backup: StoredPkceBackup = {
      verifier,
      state,
      expiresAt: Date.now() + PKCE_TTL_MS,
    };
    localStorage.setItem(PKCE_BACKUP_KEY, JSON.stringify(backup));
  } catch {
    // ignore storage errors
  }
}

function consumePkceParams(): { verifier: string | null; expectedState: string | null } {
  let expectedState: string | null = null;
  let verifier: string | null = null;

  try {
    expectedState = sessionStorage.getItem(STATE_KEY);
    verifier = sessionStorage.getItem(VERIFIER_KEY);
    sessionStorage.removeItem(STATE_KEY);
    sessionStorage.removeItem(VERIFIER_KEY);
  } catch {
    // ignore
  }

  try {
    const rawBackup = localStorage.getItem(PKCE_BACKUP_KEY);
    localStorage.removeItem(PKCE_BACKUP_KEY);
    if ((!expectedState || !verifier) && rawBackup) {
      const parsed = JSON.parse(rawBackup) as StoredPkceBackup;
      if (parsed?.verifier && parsed?.state && Date.now() < parsed.expiresAt) {
        expectedState = parsed.state;
        verifier = parsed.verifier;
      }
    }
  } catch {
    // ignore
  }

  return { verifier, expectedState };
}

function readStoredTokenRecord(): StoredToken | null {
  try {
    const raw = sessionStorage.getItem(TOKEN_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredToken;
    if (!parsed?.accessToken || !Number.isFinite(parsed.expiresAt)) {
      sessionStorage.removeItem(TOKEN_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeStoredTokenRecord(record: StoredToken): void {
  try {
    sessionStorage.setItem(TOKEN_KEY, JSON.stringify(record));
  } catch {
    // ignore
  }
}

export async function startSpotifyOAuth(): Promise<void> {
  const clientId = getClientId();
  if (!clientId) {
    throw new Error('VITE_SPOTIFY_CLIENT_ID não configurado para login OAuth.');
  }

  const verifier = generateCodeVerifier();
  const challenge = await generateCodeChallenge(verifier);
  const state = generateCodeVerifier(24);

  savePkceParams(verifier, state);

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    scope: READ_ONLY_SCOPES,
    redirect_uri: getRedirectUri(),
    state,
    code_challenge_method: 'S256',
    code_challenge: challenge,
    show_dialog: 'true',
  });

  window.location.assign(`${SPOTIFY_AUTH_URL}?${params.toString()}`);
}

export function getStoredSpotifyToken(): string | null {
  const parsed = readStoredTokenRecord();
  if (!parsed) return null;
  if (Date.now() >= parsed.expiresAt - 30_000) {
    if (!parsed.refreshToken) {
      try {
        sessionStorage.removeItem(TOKEN_KEY);
      } catch {
        // ignore
      }
    }
    return null;
  }
  return parsed.accessToken;
}

export function hasStoredSpotifyRefreshToken(): boolean {
  const parsed = readStoredTokenRecord();
  return Boolean(parsed?.refreshToken);
}

export function isStoredSpotifyTokenExpiringSoon(): boolean {
  const parsed = readStoredTokenRecord();
  if (!parsed) return false;
  return Date.now() >= parsed.expiresAt - TOKEN_REFRESH_MARGIN_MS;
}

export function getStoredSpotifyUserId(): string | null {
  try {
    return sessionStorage.getItem(USER_ID_KEY);
  } catch {
    return null;
  }
}

export function getStoredSpotifyDisplayName(): string | null {
  try {
    return sessionStorage.getItem(USER_NAME_KEY);
  } catch {
    return null;
  }
}

async function fetchSpotifyWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  const timerId = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (timedOut) {
      throw new Error('A conexão com o Spotify expirou. Tente novamente.');
    }
    throw err;
  } finally {
    window.clearTimeout(timerId);
  }
}

export async function refreshSpotifyToken(): Promise<string | null> {
  if (inFlightRefreshPromise) {
    return inFlightRefreshPromise;
  }

  const record = readStoredTokenRecord();
  const refreshToken = record?.refreshToken?.trim();
  const clientId = getClientId();
  if (!refreshToken || !clientId) {
    return null;
  }

  inFlightRefreshPromise = (async () => {
    try {
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: clientId,
      });

      const res = await fetchSpotifyWithTimeout(
        SPOTIFY_TOKEN_URL,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: body.toString(),
        },
        12_000
      );

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        if (res.status === 403 || isAllowlistErrorText(errText)) {
          clearSpotifyToken();
          throw new SpotifyAllowlistError(SPOTIFY_ALLOWLIST_MSG);
        }
        if (res.status === 400 || res.status === 401) {
          clearSpotifyToken();
          return null;
        }
        return null;
      }

      const data = (await res.json()) as {
        access_token?: string;
        expires_in?: number;
        refresh_token?: string;
      };
      if (!data.access_token) {
        clearSpotifyToken();
        return null;
      }

      const updated: StoredToken = {
        accessToken: data.access_token,
        expiresAt: Date.now() + Number(data.expires_in ?? 3600) * 1000,
        refreshToken: data.refresh_token?.trim() || refreshToken,
      };
      writeStoredTokenRecord(updated);
      return updated.accessToken;
    } catch (err) {
      if (err instanceof SpotifyAllowlistError) {
        throw err;
      }
      return null;
    } finally {
      inFlightRefreshPromise = null;
    }
  })();

  return inFlightRefreshPromise;
}

export async function ensureValidSpotifyToken(): Promise<string | null> {
  const active = getStoredSpotifyToken();
  if (active && !isStoredSpotifyTokenExpiringSoon()) {
    return active;
  }
  if (hasStoredSpotifyRefreshToken()) {
    const refreshed = await refreshSpotifyToken();
    if (refreshed) return refreshed;
  }
  return getStoredSpotifyToken();
}

export async function fetchAndStoreSpotifyUserId(accessToken: string): Promise<string | null> {
  try {
    const res = await fetchSpotifyWithTimeout(
      'https://api.spotify.com/v1/me',
      {
        headers: { Authorization: `Bearer ${accessToken}` },
      },
      10_000
    );
    if (res.status === 401) {
      clearSpotifyToken();
      throw new SpotifyUnauthorizedError(SPOTIFY_SESSION_EXPIRED_MSG);
    }
    if (res.status === 403) {
      clearSpotifyToken();
      throw new SpotifyAllowlistError(SPOTIFY_ALLOWLIST_MSG);
    }
    if (!res.ok) return null;
    const data = (await res.json()) as { id?: string; display_name?: string };
    const id = data.id?.trim() || null;
    const displayName = data.display_name?.trim() || null;
    if (id) {
      sessionStorage.setItem(USER_ID_KEY, id);
    }
    if (displayName) {
      sessionStorage.setItem(USER_NAME_KEY, displayName);
    }
    return id;
  } catch (err) {
    if (err instanceof SpotifyAllowlistError || err instanceof SpotifyUnauthorizedError) {
      throw err;
    }
    return null;
  }
}

export function clearSpotifyToken(): void {
  try {
    sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(USER_ID_KEY);
    sessionStorage.removeItem(USER_NAME_KEY);
    sessionStorage.removeItem(VERIFIER_KEY);
    sessionStorage.removeItem(STATE_KEY);
  } catch {
    // ignore
  }
  try {
    localStorage.removeItem(PKCE_BACKUP_KEY);
  } catch {
    // ignore
  }
}

export function resetOAuthCallbackStateForTests(): void {
  inFlightCallbackCode = null;
  inFlightCallbackPromise = null;
  inFlightRefreshPromise = null;
}

export async function consumeSpotifyOAuthCallback(): Promise<{
  accessToken: string;
  userId: string | null;
} | null> {
  const url = new URL(window.location.href);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const oauthError = url.searchParams.get('error');

  if (!code && !oauthError) {
    return inFlightCallbackPromise;
  }

  if (code && inFlightCallbackPromise && inFlightCallbackCode === code) {
    return inFlightCallbackPromise;
  }

  const cleanUrl = () => {
    url.searchParams.delete('code');
    url.searchParams.delete('state');
    url.searchParams.delete('error');
    window.history.replaceState({}, document.title, url.pathname + url.search + url.hash);
  };

  if (oauthError) {
    cleanUrl();
    consumePkceParams();
    throw new Error(`Autorização do Spotify cancelada ou negada (${oauthError}).`);
  }

  const { verifier, expectedState } = consumePkceParams();
  cleanUrl();

  if (!code || !verifier || !expectedState || state !== expectedState) {
    throw new Error('Sessão OAuth inválida ou expirada. Tente conectar novamente.');
  }

  const clientId = getClientId();
  if (!clientId) {
    throw new Error('VITE_SPOTIFY_CLIENT_ID não configurado.');
  }

  inFlightCallbackCode = code;
  const run = (async () => {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: getRedirectUri(),
      client_id: clientId,
      code_verifier: verifier,
    });

    const res = await fetchSpotifyWithTimeout(
      SPOTIFY_TOKEN_URL,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      },
      15_000
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      if (res.status === 403 || isAllowlistErrorText(errText)) {
        clearSpotifyToken();
        throw new SpotifyAllowlistError(SPOTIFY_ALLOWLIST_MSG);
      }
      throw new Error(`Falha ao trocar código OAuth do Spotify (HTTP ${res.status}).`);
    }

    const tokenData = (await res.json()) as {
      access_token: string;
      expires_in?: number;
      refresh_token?: string;
    };
    const userId = await fetchAndStoreSpotifyUserId(tokenData.access_token);
    const stored: StoredToken = {
      accessToken: tokenData.access_token,
      expiresAt: Date.now() + Number(tokenData.expires_in ?? 3600) * 1000,
      ...(tokenData.refresh_token ? { refreshToken: tokenData.refresh_token } : {}),
    };
    writeStoredTokenRecord(stored);

    return { accessToken: tokenData.access_token, userId };
  })();

  inFlightCallbackPromise = run;
  try {
    return await run;
  } finally {
    if (inFlightCallbackCode === code) {
      inFlightCallbackCode = null;
      inFlightCallbackPromise = null;
    }
  }
}
