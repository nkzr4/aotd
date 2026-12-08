import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildFallbackRecommendation } from '../fallback';
import {
  checkGeminiAvailability,
  curateWithGemini,
  getModelsToTry,
  proposeAcclaimedAlbumsWithGemini,
  recordGeminiOutage,
  resetGeminiStatusForTests,
  setGeminiRetryDelayForTests,
  validateAndAssembleGeminiResult,
} from '../gemini';
import {
  getCachedDailyRecommendation,
  handleRequest,
  isDailyQuotaUsed,
  resetDailyQuotaForTests,
  setCachedDailyRecommendation,
} from '../index';
import {
  buildGenreProfile,
  isEligibleSpotifyAlbum,
  isStrongAlbumMatch,
  mergeRecentPlays,
  resolveLocalDateIso,
  scoreContemporaneity,
  scoreGenreFusion,
  selectLastNActiveDays,
} from '../spotify';
import { OAuthProfileData, RecentPlayEntry, SpotifyFinalist } from '../types';

function makeFinalist(
  albumId: string,
  artist: string,
  title: string,
  releaseYear: number,
  prelimTotal: number,
  isUnheard = true
): SpotifyFinalist {
  return {
    albumId,
    title,
    artists: [artist],
    primaryArtistId: `art-${artist}`,
    genres: ['electronic', 'nu-jazz'],
    matchedGenres: ['electronic'],
    isFusion: true,
    releaseYear,
    totalTracks: 10,
    coverUrl: `https://i.scdn.co/image/${albumId}`,
    spotifyUrl: `https://open.spotify.com/album/${albumId}`,
    popularity: 68,
    isNewArtist: true,
    isUnheard,
    prelimScores: {
      genreFusionAffinity: 36,
      genreFusionNote: 'Fusão alinhada ao perfil.',
      contemporaneity: releaseYear >= 2020 ? 15 : 9,
      contemporaneityNote: `Lançado em ${releaseYear}.`,
      novelty: 15,
      noveltyNote: 'Artista inédito.',
      prelimTotal,
    },
  };
}

function createMockKv(): KVNamespace {
  const store = new Map<string, string>();
  return {
    get: async (key: string, type?: string) => {
      const val = store.get(key) ?? null;
      if (val === null) return null;
      return type === 'json' ? JSON.parse(val) : val;
    },
    put: async (key: string, value: string) => {
      store.set(key, String(value));
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    list: async () => ({ keys: [], list_complete: true, cacheStatus: null }),
    getWithMetadata: async () => ({ value: null, metadata: null, cacheStatus: null }),
  } as unknown as KVNamespace;
}

describe('worker eligibility, matching, Gemini validator, fallback, and router', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetGeminiStatusForTests();
  });
  it('filters out singles, short EPs, live recordings, and greatest hits', () => {
    expect(
      isEligibleSpotifyAlbum({
        album_type: 'album',
        name: 'Endlessness',
        total_tracks: 10,
        artists: [{ id: '1', name: 'Nala Sinephro' }],
      })
    ).toBe(true);

    expect(
      isEligibleSpotifyAlbum({
        album_type: 'single',
        name: 'Single Track',
        total_tracks: 6,
        artists: [{ id: '1', name: 'Artist' }],
      })
    ).toBe(false);

    expect(
      isEligibleSpotifyAlbum({
        album_type: 'album',
        name: 'Mini EP',
        total_tracks: 5,
        artists: [{ id: '1', name: 'Artist' }],
      })
    ).toBe(false);

    expect(
      isEligibleSpotifyAlbum({
        album_type: 'album',
        name: 'Live at Wembley',
        total_tracks: 14,
        artists: [{ id: '1', name: 'Artist' }],
      })
    ).toBe(false);

    expect(
      isEligibleSpotifyAlbum({
        album_type: 'album',
        name: 'Greatest Hits',
        total_tracks: 18,
        artists: [{ id: '1', name: 'Artist' }],
      })
    ).toBe(false);
  });

  it('rejects generic stock albums and matches authentic artist+title pairs', () => {
    expect(
      isStrongAlbumMatch('Nala Sinephro', 'Endlessness', ['Nala Sinephro'], 'Endlessness')
    ).toBe(true);

    expect(
      isStrongAlbumMatch('Slowdive', 'Souvlaki', ['Slowdive'], 'Souvlaki (Remastered)')
    ).toBe(true);

    // Rejects generic stock album with genre-keyword title
    expect(
      isStrongAlbumMatch(
        'Nala Sinephro',
        'Endlessness',
        ['Jazz Study Orchestra'],
        'Electronic Jazz Rock'
      )
    ).toBe(false);
  });

  it('validates Gemini JSON against finalist IDs and rejects hallucinated IDs', () => {
    const finalists = [
      makeFinalist('alb1', 'Nala Sinephro', 'Endlessness', 2024, 66),
      makeFinalist('alb2', 'Deftones', 'private music', 2025, 64),
      makeFinalist('alb3', 'Slowdive', 'Souvlaki', 1993, 58),
    ];

    const invalid = validateAndAssembleGeminiResult(
      {
        main_album_id: 'invented-id',
        critical_acclaim: 28,
        alternatives: [
          { album_id: 'alb2', critical_acclaim: 25, rationale: 'a', mini_briefing: 'b', critical_sources: 'c' },
          { album_id: 'alb3', critical_acclaim: 25, rationale: 'a', mini_briefing: 'b', critical_sources: 'c' },
        ],
      },
      finalists,
      {
        profileSnapshot: { top7dGenres: ['electronic'], topLongTermGenres: ['nu-jazz'], frequentGenrePairs: [] },
        profileSource: 'spotify_oauth',
        profileLabel: 'Spotify',
        otherAlbums: [],
      }
    );
    expect(invalid).toBeNull();

    const valid = validateAndAssembleGeminiResult(
      {
        main_album_id: 'alb1',
        genre_fusion_affinity: 38,
        critical_acclaim: 29,
        contemporaneity: 15,
        novelty: 15,
        critical_note: 'Aclamado em 2024.',
        critical_sources: 'Pitchfork 8.5/10 · Metacritic 83/100',
        genre_fusion_note: 'Fusão exata.',
        contemporaneity_note: '2024.',
        novelty_note: 'Inédita.',
        album_briefing: 'Briefing rico do álbum.',
        artist_briefing: 'Briefing do artista.',
        profile_connection: 'Conexão clara.',
        alternatives: [
          {
            album_id: 'alb2',
            genre_fusion_affinity: 35,
            critical_acclaim: 26,
            contemporaneity: 15,
            novelty: 15,
            critical_sources: 'Metacritic 90',
            rationale: 'Razão 1',
            mini_briefing: 'Mini 1',
          },
          {
            album_id: 'alb3',
            genre_fusion_affinity: 32,
            critical_acclaim: 27,
            contemporaneity: 9,
            novelty: 15,
            critical_sources: 'Pitchfork 9.3',
            rationale: 'Razão 2',
            mini_briefing: 'Mini 2',
          },
        ],
      },
      finalists,
      {
        profileSnapshot: {
          top7dGenres: ['electronic'],
          topLongTermGenres: ['nu-jazz'],
          frequentGenrePairs: [],
          activeDaysCount: 7,
        },
        profileSource: 'spotify_oauth',
        profileLabel: 'Spotify',
        otherAlbums: [{ albumId: 'other1', title: 'Space 1.8', releaseYear: 2021, spotifyUrl: 'https://open.spotify.com/album/other1' }],
      }
    );

    expect(valid).not.toBeNull();
    expect(valid?.mainAlbum.spotifyAlbumId).toBe('alb1');
    expect(valid?.mainAlbum.scores.total).toBe(97);
    expect(valid?.mainAlbum.scores.genreFusionAffinity).toBe(38);
    expect(valid?.mainAlbum.scores.contemporaneity).toBe(15);
    expect(valid?.profileSnapshot.activeDaysCount).toBe(7);
    expect(valid?.mainAlbum.otherAlbums).toHaveLength(1);
    expect(valid?.alternatives[0].spotifyAlbumId).toBe('alb2');
    expect(valid?.alternatives[1].spotifyAlbumId).toBe('alb3');
  });

  it('builds deterministic fallback preserving real Spotify album IDs and distinct artists', () => {
    const finalists = [
      makeFinalist('alb1', 'Artist A', 'Album 1', 2024, 66),
      makeFinalist('alb1-dup', 'Artist A', 'Album 1B', 2023, 65),
      makeFinalist('alb2', 'Artist B', 'Album 2', 2025, 63),
      makeFinalist('alb3', 'Artist C', 'Classic 1995', 1995, 55),
    ];

    const rec = buildFallbackRecommendation(finalists, {
      profileSnapshot: { top7dGenres: ['electronic'], topLongTermGenres: ['nu-jazz'], frequentGenrePairs: [] },
      profileSource: 'spotify_oauth',
      profileLabel: 'Spotify',
      otherAlbums: [],
    });

    expect(rec.mainAlbum.spotifyAlbumId).toBe('alb1');
    expect(rec.mainAlbum.scores.criticalAcclaim).toBeLessThanOrEqual(15);
    expect(rec.alternatives).toHaveLength(2);
    const artists = new Set([rec.mainAlbum.artists[0], ...rec.alternatives.map((a) => a.artists[0])]);
    expect(artists.size).toBe(3);
  });

  it('returns 401 on /api/recommend when spotifyAccessToken is missing and enforces ALLOWED_ORIGINS', async () => {
    const healthRes = await handleRequest(
      new Request('https://example.com/api/health', {
        headers: { Origin: 'https://user.github.io' },
      }),
      {
        GEMINI_API_KEY: 'gkey',
        ALLOWED_ORIGINS: 'https://user.github.io',
      }
    );
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get('Access-Control-Allow-Origin')).toBe('https://user.github.io');
    const healthJson = (await healthRes.json()) as { ok: boolean; geminiConfigured: boolean };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.geminiConfigured).toBe(true);

    const blockedOriginRes = await handleRequest(
      new Request('https://example.com/api/recommend', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example.com',
        },
        body: JSON.stringify({ source: 'spotify_oauth', spotifyAccessToken: 'tok' }),
      }),
      { ALLOWED_ORIGINS: 'https://user.github.io' }
    );
    expect(blockedOriginRes.status).toBe(403);

    const recRes = await handleRequest(
      new Request('https://example.com/api/recommend', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'spotify_oauth' }),
      }),
      {}
    );
    expect(recRes.status).toBe(401);
  });

  it('caches and reuses the daily recommendation per Spotify user ID and date', () => {
    resetDailyQuotaForTests();
    const finalists = [
      makeFinalist('alb1', 'Artist A', 'Album 1', 2024, 66),
      makeFinalist('alb2', 'Artist B', 'Album 2', 2025, 63),
      makeFinalist('alb3', 'Artist C', 'Classic 1995', 1995, 55),
    ];
    const rec = buildFallbackRecommendation(finalists, {
      spotifyUserId: 'user-123',
      profileSnapshot: { top7dGenres: ['electronic'], topLongTermGenres: ['nu-jazz'], frequentGenrePairs: [] },
      profileSource: 'spotify_oauth',
      profileLabel: 'Spotify',
      otherAlbums: [],
    });

    expect(isDailyQuotaUsed('user-123', '2026-12-03')).toBe(false);
    expect(getCachedDailyRecommendation('user-123', '2026-12-03')).toBeNull();

    setCachedDailyRecommendation('user-123', '2026-12-03', rec);

    expect(isDailyQuotaUsed('user-123', '2026-12-03')).toBe(true);
    expect(getCachedDailyRecommendation('user-123', '2026-12-03')?.id).toBe(rec.id);
    expect(isDailyQuotaUsed('user-456', '2026-12-03')).toBe(false);
    expect(isDailyQuotaUsed('user-123', '2026-12-04')).toBe(false);
  });

  it('reports /api/status unavailable when GEMINI_API_KEY is missing or circuit breaker is tripped', async () => {
    resetGeminiStatusForTests();

    const noKeyRes = await handleRequest(new Request('https://example.com/api/status'), {});
    expect(noKeyRes.status).toBe(200);
    const noKeyJson = (await noKeyRes.json()) as { available: boolean; reason?: string };
    expect(noKeyJson.available).toBe(false);
    expect(noKeyJson.reason).toBe('missing_key');

    recordGeminiOutage(429);
    const breakerRes = await handleRequest(new Request('https://example.com/api/status'), {
      GEMINI_API_KEY: 'fake-key',
    });
    expect(breakerRes.status).toBe(200);
    const breakerJson = (await breakerRes.json()) as { available: boolean; reason?: string };
    expect(breakerJson.available).toBe(false);
    expect(breakerJson.reason).toBe('quota_exceeded');
    resetGeminiStatusForTests();
  });

  it('returns 403 with SPOTIFY_NOT_ALLOWLISTED when Spotify /v1/me rejects unlisted account', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('User may not be registered', { status: 403 })
    );

    const res = await handleRequest(
      new Request('https://example.com/api/recommend', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'spotify_oauth',
          spotifyAccessToken: 'unlisted-token',
        }),
      }),
      { GEMINI_API_KEY: 'gkey' }
    );

    expect(res.status).toBe(403);
    const body = (await res.json()) as { code?: string; error?: string };
    expect(body.code).toBe('SPOTIFY_NOT_ALLOWLISTED');
    expect(body.error).toContain('allowlist');
  });

  it('validates /api/cover hosts and rejects non-Spotify image URLs', async () => {
    const missing = await handleRequest(new Request('https://example.com/api/cover'), {});
    expect(missing.status).toBe(400);

    const untrusted = await handleRequest(
      new Request('https://example.com/api/cover?url=https%3A%2F%2Fevil.com%2Fimg.jpg'),
      {}
    );
    expect(untrusted.status).toBe(400);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'Content-Type': 'image/jpeg' },
      })
    );
    const valid = await handleRequest(
      new Request(
        'https://example.com/api/cover?url=https%3A%2F%2Fi.scdn.co%2Fimage%2Fab67616d0000b273test'
      ),
      {}
    );
    expect(valid.status).toBe(200);
    expect(valid.headers.get('Content-Type')).toBe('image/jpeg');
  });

  it('persists, loads, and deletes per-account cloud history in KV while keeping same-day cache', async () => {
    resetDailyQuotaForTests();
    const kv = createMockKv();
    const todayIso = new Date().toISOString().slice(0, 10);
    const finalists = [
      makeFinalist('alb1', 'Artist A', 'Album 1', 2024, 66),
      makeFinalist('alb2', 'Artist B', 'Album 2', 2025, 63),
      makeFinalist('alb3', 'Artist C', 'Classic 1995', 1995, 55),
    ];
    const rec = buildFallbackRecommendation(finalists, {
      spotifyUserId: 'cloud-user-1',
      profileSnapshot: { top7dGenres: ['jazz'], topLongTermGenres: ['electronic'], frequentGenrePairs: [] },
      profileSource: 'spotify_oauth',
      profileLabel: 'Spotify (Cloud Tester)',
      otherAlbums: [],
    });

    await kv.put(`history:cloud-user-1`, JSON.stringify([rec]));

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const urlStr =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (urlStr.endsWith('/me')) {
        return new Response(JSON.stringify({ id: 'cloud-user-1', display_name: 'Cloud Tester' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('unexpected', { status: 500 });
    });

    const getRes = await handleRequest(
      new Request('https://example.com/api/history', {
        method: 'GET',
        headers: {
          Authorization: 'Bearer mock-token',
          Origin: 'https://nkzr4.github.io',
        },
      }),
      { AOTD_STORE: kv, ALLOWED_ORIGINS: 'https://nkzr4.github.io' }
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('Access-Control-Allow-Methods')).toContain('DELETE');
    const getBody = (await getRes.json()) as {
      userId: string;
      history: Array<{ id: string }>;
      todayCached: { id: string } | null;
    };
    expect(getBody.userId).toBe('cloud-user-1');
    expect(getBody.history).toHaveLength(1);
    expect(getBody.todayCached?.id).toBe(rec.id);

    const delRes = await handleRequest(
      new Request(`https://example.com/api/history/${encodeURIComponent(rec.id)}`, {
        method: 'DELETE',
        headers: {
          Authorization: 'Bearer mock-token',
          Origin: 'https://nkzr4.github.io',
        },
      }),
      { AOTD_STORE: kv, ALLOWED_ORIGINS: 'https://nkzr4.github.io' }
    );
    expect(delRes.status).toBe(200);
    const delBody = (await delRes.json()) as { history: Array<{ id: string }> };
    expect(delBody.history).toHaveLength(0);

    // Same-day cache remains in KV so re-requesting today on another device reuses the album
    const cachedKv = await kv.get(`daily:cloud-user-1:${todayIso}`, 'json');
    expect((cachedKv as { id?: string } | null)?.id).toBe(rec.id);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('strictly enforces unheard main album while allowing non-unheard fallback alternatives', () => {
    const unheardMain = makeFinalist('alb-unheard', 'Artist New', 'Unheard Gem', 2024, 58, true);
    const unheardAlt = makeFinalist('alb-alt-new', 'Artist Two', 'Other New', 2023, 56, true);
    const heardHigherScore = makeFinalist(
      'alb-heard',
      'Artist Heard',
      'Already Heard',
      2025,
      80,
      false
    );

    // Fallback MUST still choose unheardMain even though heardHigherScore has higher prelimTotal
    const fallbackRec = buildFallbackRecommendation([heardHigherScore, unheardAlt, unheardMain], {
      profileSnapshot: { top7dGenres: ['electronic'], topLongTermGenres: ['jazz'], frequentGenrePairs: [] },
      profileSource: 'spotify_oauth',
      profileLabel: 'Spotify',
      otherAlbums: [],
    });
    expect(fallbackRec.mainAlbum.albumId).toBe('alb-unheard');
    expect(fallbackRec.alternatives.map((a) => a.albumId)).toContain('alb-alt-new');
    expect(fallbackRec.alternatives.map((a) => a.albumId)).toContain('alb-heard');

    // Gemini validator rejects picking a non-unheard album as #1 when an unheard finalist exists
    const rejectedMain = validateAndAssembleGeminiResult(
      {
        main_album_id: 'alb-heard',
        critical_acclaim: 28,
        alternatives: [
          { album_id: 'alb-unheard', critical_acclaim: 26, rationale: 'a', mini_briefing: 'b', critical_sources: 'c' },
          { album_id: 'alb-alt-new', critical_acclaim: 25, rationale: 'a', mini_briefing: 'b', critical_sources: 'c' },
        ],
      },
      [heardHigherScore, unheardAlt, unheardMain],
      {
        profileSnapshot: { top7dGenres: ['electronic'], topLongTermGenres: ['jazz'], frequentGenrePairs: [] },
        profileSource: 'spotify_oauth',
        profileLabel: 'Spotify',
        otherAlbums: [],
      }
    );
    expect(rejectedMain).toBeNull();

    // Gemini validator accepts unheard #1 paired with a heard fallback alternative
    const accepted = validateAndAssembleGeminiResult(
      {
        main_album_id: 'alb-unheard',
        critical_acclaim: 28,
        alternatives: [
          { album_id: 'alb-alt-new', critical_acclaim: 26, rationale: 'a', mini_briefing: 'b', critical_sources: 'c' },
          { album_id: 'alb-heard', critical_acclaim: 25, rationale: 'a', mini_briefing: 'b', critical_sources: 'c' },
        ],
      },
      [heardHigherScore, unheardAlt, unheardMain],
      {
        profileSnapshot: { top7dGenres: ['electronic'], topLongTermGenres: ['jazz'], frequentGenrePairs: [] },
        profileSource: 'spotify_oauth',
        profileLabel: 'Spotify',
        otherAlbums: [],
      }
    );
    expect(accepted?.mainAlbum.albumId).toBe('alb-unheard');
    expect(accepted?.alternatives).toHaveLength(2);
  });

  it('selects the last 7 active listening days across non-consecutive months', () => {
    const months = ['2026-01-10', '2026-02-15', '2026-03-04', '2026-05-19', '2026-07-22', '2026-09-01', '2026-11-18'];
    const playsSevenMonths: RecentPlayEntry[] = months.map((day, idx) => ({
      playedAt: `${day}T14:00:00.000Z`,
      trackId: `tr-${idx}`,
      artists: [{ id: `art-${idx}`, name: `Artist ${idx}` }],
    }));

    const res7 = selectLastNActiveDays(playsSevenMonths, 7);
    expect(res7.activeDays).toHaveLength(7);
    expect(res7.selectedPlays).toHaveLength(7);
    expect(res7.activeDays[0]).toBe('2026-11-18');
    expect(res7.activeDays[6]).toBe('2026-01-10');

    const extraOlderPlay: RecentPlayEntry = {
      playedAt: '2025-12-20T10:00:00.000Z',
      trackId: 'tr-old',
      artists: [{ id: 'art-old', name: 'Old Artist' }],
    };
    const res8 = selectLastNActiveDays([extraOlderPlay, ...playsSevenMonths], 7);
    expect(res8.activeDays).toHaveLength(7);
    expect(res8.selectedPlays.some((p) => p.trackId === 'tr-old')).toBe(false);

    const merged = mergeRecentPlays(playsSevenMonths.slice(0, 3), playsSevenMonths.slice(2), 14, 300);
    expect(merged).toHaveLength(7);
  });

  it('grounds 7d dominant genres by play count and filters one-off stray plays', () => {
    const plays7d: RecentPlayEntry[] = [];
    // 10 plays of post-punk / shoegaze across 3 days and 2 artists
    for (let i = 0; i < 6; i += 1) {
      plays7d.push({
        playedAt: `2026-11-0${(i % 3) + 1}T12:0${i}:00.000Z`,
        trackId: `pp-${i}`,
        artists: [{ id: 'a1', name: 'Band One' }],
      });
    }
    for (let i = 0; i < 4; i += 1) {
      plays7d.push({
        playedAt: `2026-11-0${(i % 2) + 2}T15:0${i}:00.000Z`,
        trackId: `sg-${i}`,
        artists: [{ id: 'a2', name: 'Band Two' }],
      });
    }
    // 1 isolated one-off play of sertanejo universitaria sent by a friend, never heard again
    plays7d.push({
      playedAt: '2026-11-03T18:00:00.000Z',
      trackId: 'stray-1',
      artists: [{ id: 'a-stray', name: 'Stray Friend Track' }],
    });

    const profile = buildGenreProfile({
      plays7d,
      activeDaysCount: 3,
      artistGenresById: new Map([
        ['a1', ['post-punk', 'darkwave']],
        ['a2', ['post-punk', 'shoegaze']],
        ['a-stray', ['sertanejo universitario']],
      ]),
      artistNamesById: new Map([
        ['a1', 'Band One'],
        ['a2', 'Band Two'],
        ['a-stray', 'Stray Friend Track'],
      ]),
      mediumTermArtists: [{ id: 'a1', name: 'Band One', genres: ['post-punk'] }],
      longTermArtists: [{ id: 'a2', name: 'Band Two', genres: ['shoegaze', 'dream pop'] }],
      shortTermArtists: [],
      sparse7dFallback: false,
    });

    expect(profile.dominant7dGenres[0]).toBe('post-punk');
    expect(profile.filteredNoiseGenresCount).toBe(1);
    expect(profile.weights7d['sertanejo universitario']).toBeUndefined();
    expect(profile.dominant7dGenres).not.toContain('sertanejo universitario');
    expect(profile.recentArtists.some((a) => a.name === 'Stray Friend Track')).toBe(false);
    expect(
      profile.frequentGenrePairs.some(
        ([g1, g2]) => g1 === 'sertanejo universitario' || g2 === 'sertanejo universitario'
      )
    ).toBe(false);
  });

  it('applies 40/15 scoring caps and rewards albums matching dominant 7d genres', () => {
    const weights7d = { 'post-punk': 1.0, darkwave: 0.55, shoegaze: 0.45 };
    const weightsLong = { 'post-punk': 0.9, 'dream pop': 0.8 };
    const pairs: [string, string][] = [['post-punk', 'darkwave']];
    const dominant = ['post-punk', 'darkwave'];

    const dominantMatch = scoreGenreFusion(
      ['post-punk', 'darkwave'],
      weights7d,
      weightsLong,
      pairs,
      dominant
    );
    const nonDominantMatch = scoreGenreFusion(
      ['shoegaze', 'dream pop'],
      weights7d,
      weightsLong,
      pairs,
      dominant
    );

    expect(dominantMatch.score).toBeGreaterThan(nonDominantMatch.score);
    expect(dominantMatch.score).toBeLessThanOrEqual(40);
    expect(scoreContemporaneity(2025, 2026).score).toBe(15);
    expect(scoreContemporaneity(1993, 2026).score).toBe(9);
  });

  it('resolves local calendar day 00:00-23:59 and resets /api/history todayCached at midnight', async () => {
    resetDailyQuotaForTests();
    const tzOffsetBrt = 180; // UTC-3
    const beforeMidnight = new Date('2026-12-05T02:59:00.000Z'); // 23:59 local on Dec 4
    const atMidnight = new Date('2026-12-05T03:00:00.000Z'); // 00:00 local on Dec 5

    expect(resolveLocalDateIso(beforeMidnight, tzOffsetBrt)).toBe('2026-12-04');
    expect(resolveLocalDateIso(atMidnight, tzOffsetBrt)).toBe('2026-12-05');

    vi.useFakeTimers();
    try {
      vi.setSystemTime(beforeMidnight);
      const kv = createMockKv();
      const finalists = [
        makeFinalist('alb1', 'Artist A', 'Album 1', 2024, 66),
        makeFinalist('alb2', 'Artist B', 'Album 2', 2025, 63),
        makeFinalist('alb3', 'Artist C', 'Classic 1995', 1995, 55),
      ];
      const dec4Rec = buildFallbackRecommendation(finalists, {
        spotifyUserId: 'tz-user',
        profileSnapshot: { top7dGenres: ['jazz'], topLongTermGenres: ['electronic'], frequentGenrePairs: [] },
        profileSource: 'spotify_oauth',
        profileLabel: 'Spotify (TZ)',
        otherAlbums: [],
        dateIso: '2026-12-04',
      });
      await kv.put('daily:tz-user:2026-12-04', JSON.stringify(dec4Rec));

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (urlStr.endsWith('/me')) {
          return new Response(JSON.stringify({ id: 'tz-user', display_name: 'TZ' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('unexpected', { status: 500 });
      });

      const res2359 = await handleRequest(
        new Request('https://example.com/api/history?tzOffset=180', {
          method: 'GET',
          headers: { Authorization: 'Bearer tok', Origin: 'https://nkzr4.github.io' },
        }),
        { AOTD_STORE: kv, ALLOWED_ORIGINS: 'https://nkzr4.github.io' }
      );
      const body2359 = (await res2359.json()) as { todayCached: { date: string } | null };
      expect(body2359.todayCached?.date).toBe('2026-12-04');

      vi.setSystemTime(atMidnight);
      const res0000 = await handleRequest(
        new Request('https://example.com/api/history?tzOffset=180', {
          method: 'GET',
          headers: { Authorization: 'Bearer tok', Origin: 'https://nkzr4.github.io' },
        }),
        { AOTD_STORE: kv, ALLOWED_ORIGINS: 'https://nkzr4.github.io' }
      );
      const body0000 = (await res0000.json()) as { todayCached: { date: string } | null };
      expect(body0000.todayCached).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  function makeOAuthProfile(): OAuthProfileData {
    return {
      userId: 'hybrid-user',
      label: 'Spotify (Hybrid)',
      plays7dCount: 25,
      activeDaysCount: 5,
      sparse7dFallback: false,
      recentArtists: [{ name: 'Nala Sinephro', genres: ['nu-jazz', 'ambient'], playCount: 12 }],
      longTermArtists: [{ name: 'Radiohead', genres: ['art rock', 'electronic'], playCount: 0 }],
      familiarArtistIds: ['a1'],
      knownArtistNames: ['Nala Sinephro', 'Radiohead'],
      excludedAlbumIds: new Set<string>(),
      excludedAlbumKeys: new Set<string>(),
      weights7d: { 'nu-jazz': 1, ambient: 0.7 },
      weightsLong: { 'art rock': 0.9, electronic: 0.8 },
      dominant7dGenres: ['nu-jazz', 'ambient'],
      dominant7dGenreStats: [
        {
          genre: 'nu-jazz',
          plays: 12,
          sharePct: 60,
          distinctDays: 4,
          distinctArtists: 2,
          inLongTerm: false,
          groundedScore: 90,
        },
      ],
      filteredNoiseGenresCount: 0,
      mergedRecentPlays: [],
      frequentGenrePairs: [['nu-jazz', 'electronic']],
      profileSnapshot: {
        top7dGenres: ['nu-jazz', 'ambient'],
        topLongTermGenres: ['art rock', 'electronic'],
        frequentGenrePairs: [['nu-jazz', 'electronic']],
      },
      excludedSampleTitles: [],
    };
  }

  it('routes propose stage to Flash Lite and curate stage to 3.8 -> 3.6 -> Flash Lite', () => {
    resetGeminiStatusForTests();
    const env = { GEMINI_API_KEY: 'test-key' };

    const proposeModels = getModelsToTry(env, 'propose');
    expect(proposeModels[0]).toBe('gemini-3.5-flash-lite');
    expect(proposeModels.indexOf('gemini-3.8-flash')).toBeGreaterThan(0);

    const curateModels = getModelsToTry(env, 'curate');
    expect(curateModels.slice(0, 4)).toEqual([
      'gemini-3.8-flash',
      'gemini-3.6-flash',
      'gemini-3.5-flash-lite',
      'gemini-flash-lite-latest',
    ]);
  });

  it('fails over curateWithGemini on HTTP 429 and cools down exhausted model across subsequent calls', async () => {
    resetGeminiStatusForTests();
    const env = { GEMINI_API_KEY: 'test-key' };
    const profile = makeOAuthProfile();
    const finalists = [
      makeFinalist('alb1', 'Artist A', 'Album 1', 2024, 66),
      makeFinalist('alb2', 'Artist B', 'Album 2', 2025, 63),
      makeFinalist('alb3', 'Artist C', 'Classic 1995', 1995, 55),
    ];

    const calledModels: string[] = [];
    const sampleCuration = {
      main_album_id: 'alb1',
      genre_fusion_note: 'Nota',
      critical_acclaim: 26,
      critical_note: 'Aclamado',
      critical_sources: 'Pitchfork 8.4',
      contemporaneity_note: '2024',
      novelty_note: 'Novo',
      album_briefing: 'Briefing',
      artist_briefing: 'Artista',
      profile_connection: 'Conexao',
      alternatives: [
        { album_id: 'alb2', critical_acclaim: 24, critical_sources: 'RYM', rationale: 'R1', mini_briefing: 'M1' },
        { album_id: 'alb3', critical_acclaim: 25, critical_sources: 'AOTY', rationale: 'R2', mini_briefing: 'M2' },
      ],
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const match = urlStr.match(/\/models\/([^/:]+):/);
      const model = match ? decodeURIComponent(match[1]) : 'unknown';
      calledModels.push(model);

      if (model === 'gemini-3.8-flash') {
        return new Response('quota exceeded', { status: 429 });
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify(sampleCuration) }] } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const first = await curateWithGemini(env, profile, finalists);
    expect(first?.main_album_id).toBe('alb1');
    expect(calledModels).toEqual(['gemini-3.8-flash', 'gemini-3.6-flash']);

    // Second call skips cooled-down gemini-3.8-flash and starts directly on gemini-3.6-flash
    const second = await curateWithGemini(env, profile, finalists);
    expect(second?.main_album_id).toBe('alb1');
    expect(calledModels).toEqual(['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.6-flash']);
  });

  it('falls back all the way to gemini-3.5-flash-lite in curateWithGemini without tripping outage breaker', async () => {
    resetGeminiStatusForTests();
    const env = { GEMINI_API_KEY: 'test-key' };
    const profile = makeOAuthProfile();
    const finalists = [
      makeFinalist('alb1', 'Artist A', 'Album 1', 2024, 66),
      makeFinalist('alb2', 'Artist B', 'Album 2', 2025, 63),
      makeFinalist('alb3', 'Artist C', 'Classic 1995', 1995, 55),
    ];

    const calledModels: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const match = urlStr.match(/\/models\/([^/:]+):/);
      const model = match ? decodeURIComponent(match[1]) : 'unknown';
      calledModels.push(model);

      if (model === 'gemini-3.8-flash' || model === 'gemini-3.6-flash') {
        return new Response('quota exceeded', { status: 429 });
      }
      if (urlStr.includes(':countTokens')) {
        return new Response(JSON.stringify({ totalTokens: 1 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      main_album_id: 'alb1',
                      genre_fusion_note: 'Nota',
                      critical_acclaim: 26,
                      critical_note: 'Aclamado',
                      critical_sources: 'RYM',
                      contemporaneity_note: '2024',
                      novelty_note: 'Novo',
                      album_briefing: 'Briefing',
                      artist_briefing: 'Artista',
                      profile_connection: 'Conexao',
                      alternatives: [
                        { album_id: 'alb2', critical_acclaim: 24, critical_sources: 'RYM', rationale: 'R1', mini_briefing: 'M1' },
                        { album_id: 'alb3', critical_acclaim: 25, critical_sources: 'AOTY', rationale: 'R2', mini_briefing: 'M2' },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const res = await curateWithGemini(env, profile, finalists);
    expect(res?.main_album_id).toBe('alb1');
    expect(calledModels).toEqual(['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite']);

    // Global outage breaker stays un-tripped and checkGeminiAvailability probes Flash Lite first
    const status = await checkGeminiAvailability(env);
    expect(status).toEqual({ available: true });
    expect(calledModels[calledModels.length - 1]).toBe('gemini-3.5-flash-lite');
  });

  it('calls gemini-3.5-flash-lite first in proposeAcclaimedAlbumsWithGemini', async () => {
    resetGeminiStatusForTests();
    const env = { GEMINI_API_KEY: 'test-key' };
    const profile = makeOAuthProfile();

    const calledModels: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const match = urlStr.match(/\/models\/([^/:]+):/);
      const model = match ? decodeURIComponent(match[1]) : 'unknown';
      calledModels.push(model);

      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      inferred_7d_genres: ['nu-jazz'],
                      inferred_long_term_genres: ['art rock'],
                      proposals: [{ artist: 'Nala Sinephro', title: 'Endlessness', year: 2024 }],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const proposed = await proposeAcclaimedAlbumsWithGemini(env, profile);
    expect(proposed.proposals).toHaveLength(1);
    expect(calledModels).toEqual(['gemini-3.5-flash-lite']);
  });

  it('cools down models that return HTTP 503 or time out so subsequent calls skip straight to healthy models', async () => {
    resetGeminiStatusForTests();
    setGeminiRetryDelayForTests(0);
    const env = { GEMINI_API_KEY: 'test-key' };
    const profile = makeOAuthProfile();
    const finalists = [
      makeFinalist('alb1', 'Artist A', 'Album 1', 2024, 66),
      makeFinalist('alb2', 'Artist B', 'Album 2', 2025, 63),
      makeFinalist('alb3', 'Artist C', 'Classic 1995', 1995, 55),
    ];

    const calledModels: string[] = [];
    const sampleCuration = {
      main_album_id: 'alb1',
      genre_fusion_note: 'Nota',
      critical_acclaim: 26,
      critical_note: 'Aclamado',
      critical_sources: 'Pitchfork 8.4',
      contemporaneity_note: '2024',
      novelty_note: 'Novo',
      album_briefing: 'Briefing',
      artist_briefing: 'Artista',
      profile_connection: 'Conexao',
      alternatives: [
        { album_id: 'alb2', critical_acclaim: 24, critical_sources: 'RYM', rationale: 'R1', mini_briefing: 'M1' },
        { album_id: 'alb3', critical_acclaim: 25, critical_sources: 'AOTY', rationale: 'R2', mini_briefing: 'M2' },
      ],
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const match = urlStr.match(/\/models\/([^/:]+):/);
      const model = match ? decodeURIComponent(match[1]) : 'unknown';
      calledModels.push(model);

      if (model === 'gemini-3.8-flash') {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      }
      if (model === 'gemini-3.6-flash') {
        return new Response('high demand', { status: 503 });
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify(sampleCuration) }] } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const first = await curateWithGemini(env, profile, finalists);
    expect(first?.main_album_id).toBe('alb1');
    expect(calledModels).toEqual(['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite']);

    // Second call skips both timed-out 3.8-flash and 503 3.6-flash
    const second = await curateWithGemini(env, profile, finalists);
    expect(second?.main_album_id).toBe('alb1');
    expect(calledModels).toEqual([
      'gemini-3.8-flash',
      'gemini-3.6-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.5-flash-lite',
    ]);
  });

  it('retries fast transient HTTP 503 spikes once (preferring lite models) before failing', async () => {
    resetGeminiStatusForTests();
    setGeminiRetryDelayForTests(0);
    const env = { GEMINI_API_KEY: 'test-key' };
    const profile = makeOAuthProfile();

    const attemptsByModel = new Map<string, number>();
    const calledModels: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const match = urlStr.match(/\/models\/([^/:]+):/);
      const model = match ? decodeURIComponent(match[1]) : 'unknown';
      const attempt = (attemptsByModel.get(model) ?? 0) + 1;
      attemptsByModel.set(model, attempt);
      calledModels.push(model);

      // Fail all models on first pass with 503; succeed on retry of gemini-3.5-flash-lite
      if (attempt === 1) {
        return new Response('This model is currently experiencing high demand.', { status: 503 });
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      inferred_7d_genres: ['nu-jazz'],
                      inferred_long_term_genres: ['art rock'],
                      proposals: [{ artist: 'Nala Sinephro', title: 'Endlessness', year: 2024 }],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const proposed = await proposeAcclaimedAlbumsWithGemini(env, profile);
    expect(proposed.proposals).toHaveLength(1);
    expect(calledModels).toEqual([
      'gemini-3.5-flash-lite',
      'gemini-flash-lite-latest',
      'gemini-3.6-flash',
      'gemini-3.8-flash',
      'gemini-3.5-flash-lite',
    ]);
  });
});
