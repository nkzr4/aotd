import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchAndStoreSpotifyUserId,
  generateCodeChallenge,
  generateCodeVerifier,
  SpotifyAllowlistError,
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
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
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
});
