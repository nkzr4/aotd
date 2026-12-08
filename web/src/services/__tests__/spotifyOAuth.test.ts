import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearSpotifyToken,
  consumeSpotifyOAuthCallback,
  ensureValidSpotifyToken,
  fetchAndStoreSpotifyUserId,
  generateCodeChallenge,
  generateCodeVerifier,
  refreshSpotifyToken,
  resetOAuthCallbackStateForTests,
  SpotifyAllowlistError,
  SpotifyUnauthorizedError,
  startSpotifyOAuth,
  toBase64Url,
} from '../spotifyOAuth';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe('spotifyOAuth PKCE & allowlist handling', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('includes show_dialog=true and S256 PKCE parameters when starting OAuth and clears all session keys on disconnect', async () => {
    const mem = createMemoryStorage();
    vi.stubGlobal('sessionStorage', mem);
    vi.stubEnv('VITE_SPOTIFY_CLIENT_ID', 'client-123');

    const assignMock = vi.fn();
    const originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        origin: 'https://nkzr4.github.io',
        pathname: '/album-of-the-day/',
        assign: assignMock,
      },
    });

    try {
      await startSpotifyOAuth();

      expect(assignMock).toHaveBeenCalledTimes(1);
      const redirectedUrl = new URL(assignMock.mock.calls[0][0] as string);
      expect(redirectedUrl.origin + redirectedUrl.pathname).toBe(
        'https://accounts.spotify.com/authorize'
      );
      expect(redirectedUrl.searchParams.get('show_dialog')).toBe('true');
      expect(redirectedUrl.searchParams.get('code_challenge_method')).toBe('S256');
      expect(redirectedUrl.searchParams.get('client_id')).toBe('client-123');
      expect(mem.getItem('aotd_pkce_verifier_v1')).toBeTruthy();
      expect(mem.getItem('aotd_pkce_state_v1')).toBeTruthy();

      mem.setItem('aotd_spotify_oauth_token_v1', 'tok');
      mem.setItem('aotd_spotify_user_id_v1', 'uid');
      mem.setItem('aotd_spotify_user_name_v1', 'uname');
      clearSpotifyToken();
      expect(mem.getItem('aotd_spotify_oauth_token_v1')).toBeNull();
      expect(mem.getItem('aotd_spotify_user_id_v1')).toBeNull();
      expect(mem.getItem('aotd_spotify_user_name_v1')).toBeNull();
      expect(mem.getItem('aotd_pkce_verifier_v1')).toBeNull();
      expect(mem.getItem('aotd_pkce_state_v1')).toBeNull();
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it('encodes base64url without padding or + / characters', () => {
    const bytes = new Uint8Array([251, 255, 191, 63, 127]);
    const encoded = toBase64Url(bytes);
    expect(encoded).not.toContain('+');
    expect(encoded).not.toContain('/');
    expect(encoded).not.toContain('=');
  });

  it('generates URL-safe verifier and SHA-256 S256 challenge', async () => {
    const verifier = generateCodeVerifier(64);
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(/^[A-Za-z0-9\-_]+$/.test(verifier)).toBe(true);

    const challenge = await generateCodeChallenge(verifier);
    expect(challenge.length).toBe(43);
    expect(/^[A-Za-z0-9\-_]+$/.test(challenge)).toBe(true);
  });

  it('throws SpotifyAllowlistError and clears session tokens when Spotify /v1/me returns 403', async () => {
    const mem = createMemoryStorage();
    mem.setItem('aotd_spotify_oauth_token_v1', JSON.stringify({ accessToken: 'tok', expiresAt: Date.now() + 60_000 }));
    vi.stubGlobal('sessionStorage', mem);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { status: 403, message: 'User not registered' } }), { status: 403 })
    );

    await expect(fetchAndStoreSpotifyUserId('tok')).rejects.toBeInstanceOf(SpotifyAllowlistError);
    expect(mem.getItem('aotd_spotify_oauth_token_v1')).toBeNull();
  });

  it('throws SpotifyUnauthorizedError and clears session tokens when Spotify /v1/me returns 401', async () => {
    const mem = createMemoryStorage();
    mem.setItem('aotd_spotify_oauth_token_v1', JSON.stringify({ accessToken: 'expired-tok', expiresAt: Date.now() + 60_000 }));
    vi.stubGlobal('sessionStorage', mem);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { status: 401, message: 'The access token expired' } }), { status: 401 })
    );

    await expect(fetchAndStoreSpotifyUserId('expired-tok')).rejects.toBeInstanceOf(
      SpotifyUnauthorizedError
    );
    expect(mem.getItem('aotd_spotify_oauth_token_v1')).toBeNull();
  });

  it('recovers PKCE verifier/state from localStorage backup and deduplicates concurrent StrictMode callbacks', async () => {
    resetOAuthCallbackStateForTests();
    const sessionMem = createMemoryStorage();
    const localMem = createMemoryStorage();
    vi.stubGlobal('sessionStorage', sessionMem);
    vi.stubGlobal('localStorage', localMem);
    vi.stubEnv('VITE_SPOTIFY_CLIENT_ID', 'client-123');

    localMem.setItem(
      'aotd_pkce_backup_v1',
      JSON.stringify({
        verifier: 'backup-verifier-123',
        state: 'backup-state-456',
        expiresAt: Date.now() + 60_000,
      })
    );

    const replaceStateMock = vi.fn();
    const originalLocation = window.location;
    const originalHistory = window.history;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        href: 'https://nkzr4.github.io/album-of-the-day/?code=auth-code-1&state=backup-state-456',
        origin: 'https://nkzr4.github.io',
        pathname: '/album-of-the-day/',
      },
    });
    Object.defineProperty(window, 'history', {
      configurable: true,
      value: { replaceState: replaceStateMock },
    });

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: 'fresh-access-tok',
            expires_in: 3600,
            refresh_token: 'fresh-refresh-tok',
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'spotify-user-42', display_name: 'Ana' }), { status: 200 })
      );

    try {
      const [first, second] = await Promise.all([
        consumeSpotifyOAuthCallback(),
        consumeSpotifyOAuthCallback(),
      ]);
      expect(first).toEqual({ accessToken: 'fresh-access-tok', userId: 'spotify-user-42' });
      expect(second).toEqual(first);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(localMem.getItem('aotd_pkce_backup_v1')).toBeNull();
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
      Object.defineProperty(window, 'history', { configurable: true, value: originalHistory });
    }
  });

  it('refreshes expiring Spotify access token using stored refresh_token', async () => {
    resetOAuthCallbackStateForTests();
    const sessionMem = createMemoryStorage();
    vi.stubGlobal('sessionStorage', sessionMem);
    vi.stubEnv('VITE_SPOTIFY_CLIENT_ID', 'client-123');

    sessionMem.setItem(
      'aotd_spotify_oauth_token_v1',
      JSON.stringify({
        accessToken: 'old-access-tok',
        expiresAt: Date.now() - 1000,
        refreshToken: 'stored-refresh-tok',
      })
    );

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          access_token: 'renewed-access-tok',
          expires_in: 3600,
          refresh_token: 'rotated-refresh-tok',
        }),
        { status: 200 }
      )
    );

    const token = await ensureValidSpotifyToken();
    expect(token).toBe('renewed-access-tok');
    const saved = JSON.parse(sessionMem.getItem('aotd_spotify_oauth_token_v1') || '{}');
    expect(saved.accessToken).toBe('renewed-access-tok');
    expect(saved.refreshToken).toBe('rotated-refresh-tok');

    // Refresh returning 403 throws SpotifyAllowlistError and clears session
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('User not registered in the Developer Dashboard', { status: 403 })
    );
    await expect(refreshSpotifyToken()).rejects.toBeInstanceOf(SpotifyAllowlistError);
    expect(sessionMem.getItem('aotd_spotify_oauth_token_v1')).toBeNull();
  });
});
