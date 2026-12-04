import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deleteRecommendation,
  getLocalDateIso,
  hasUsedDailyQuota,
  loadAnyCachedDailyRecommendation,
  loadCachedDailyRecommendation,
  loadHistory,
  markDailyQuotaUsed,
  saveCachedDailyRecommendation,
  saveRecommendation,
} from '../storage';
import { DailyRecommendation } from '../../types';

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

function makeRec(date: string, spotifyUserId = 'user-1'): DailyRecommendation {
  return {
    id: `${date}__spotify_oauth`,
    date,
    generatedAt: `${date}T12:00:00.000Z`,
    spotifyUserId,
    profileSource: 'spotify_oauth',
    profileLabel: 'Spotify',
    profileSnapshot: {
      top7dGenres: ['jazz'],
      topLongTermGenres: ['electronic'],
      frequentGenrePairs: [['jazz', 'electronic']],
    },
    mainAlbum: {
      albumId: `alb-${date}`,
      title: 'Endlessness',
      artists: ['Nala Sinephro'],
      genres: ['ambient jazz'],
      releaseYear: 2024,
      totalTracks: 10,
      coverUrl: 'https://i.scdn.co/image/main',
      spotifyUrl: 'https://open.spotify.com/album/main',
      spotifyAlbumId: 'main',
      isNewArtist: true,
      criticalSources: 'Pitchfork 8.5/10',
      scores: {
        genreFusionAffinity: 32,
        genreFusionNote: 'Ótima fusão.',
        criticalAcclaim: 28,
        criticalNote: 'Muito elogiado.',
        contemporaneity: 20,
        contemporaneityNote: 'Lançamento recente.',
        novelty: 15,
        noveltyNote: 'Artista inédito.',
        total: 95,
      },
      albumBriefing: 'Briefing do álbum.',
      artistBriefing: 'Briefing do artista.',
      profileConnection: 'Conexão direta.',
      otherAlbums: [],
    },
    alternatives: [
      {
        albumId: 'alt-1',
        title: 'Alt One',
        artists: ['Artist Alt 1'],
        genres: ['jazz'],
        releaseYear: 2025,
        coverUrl: 'https://i.scdn.co/image/alt1',
        spotifyUrl: 'https://open.spotify.com/album/alt1',
        spotifyAlbumId: 'alt1',
        isNewArtist: true,
        criticalSources: 'Metacritic 84',
        scores: { total: 88 },
        rationale: 'Por que está aqui.',
        miniBriefing: 'Mini briefing.',
      },
      {
        albumId: 'alt-2',
        title: 'Alt Two',
        artists: ['Artist Alt 2'],
        genres: ['electronic'],
        releaseYear: 2023,
        coverUrl: 'https://i.scdn.co/image/alt2',
        spotifyUrl: 'https://open.spotify.com/album/alt2',
        spotifyAlbumId: 'alt2',
        isNewArtist: true,
        criticalSources: 'RYM 3.9',
        scores: { total: 85 },
        rationale: 'Segunda alternativa.',
        miniBriefing: 'Outro mini briefing.',
      },
    ],
  };
}

describe('storage daily cache, history deletion, and quota', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
  });

  it('reuses today recommendation cache even after deleting it from history', () => {
    const rec = makeRec('2026-12-03', 'user-1');
    saveRecommendation(rec);
    saveCachedDailyRecommendation('user-1', rec);
    markDailyQuotaUsed('user-1', '2026-12-03');

    const remaining = deleteRecommendation(rec.id, '2026-12-03', 'user-1');
    expect(remaining).toHaveLength(0);
    expect(loadHistory()).toHaveLength(0);

    expect(hasUsedDailyQuota('user-1', '2026-12-03')).toBe(true);
    const cached = loadCachedDailyRecommendation('user-1', '2026-12-03');
    expect(cached?.id).toBe(rec.id);
    expect(cached?.mainAlbum.title).toBe('Endlessness');
  });

  it('backfills daily cache when deleting a same-day item created without prior cache entry', () => {
    const rec = makeRec('2026-12-03', 'user-1');
    saveRecommendation(rec);

    const remaining = deleteRecommendation(rec.id, '2026-12-03', 'user-1');
    expect(remaining).toHaveLength(0);
    expect(hasUsedDailyQuota('user-1', '2026-12-03')).toBe(true);
    expect(loadCachedDailyRecommendation('user-1', '2026-12-03')?.id).toBe(rec.id);
  });

  it('does not return previous-day cache or quota on a new day and isolates accounts', () => {
    const rec = makeRec('2026-12-02', 'user-1');
    saveCachedDailyRecommendation('user-1', rec);
    markDailyQuotaUsed('user-1', '2026-12-02');

    expect(loadCachedDailyRecommendation('user-1', '2026-12-03')).toBeNull();
    expect(hasUsedDailyQuota('user-1', '2026-12-03')).toBe(false);
    expect(loadCachedDailyRecommendation('user-2', '2026-12-02')).toBeNull();
    expect(hasUsedDailyQuota('user-2', '2026-12-02')).toBe(false);
  });

  it('allows recovering today cached recommendation without an active Spotify user session', () => {
    const olderRec = makeRec('2026-12-02', 'user-1');
    const todayRec = makeRec('2026-12-03', 'user-1');
    saveCachedDailyRecommendation('user-1', olderRec);
    saveCachedDailyRecommendation('user-1', todayRec);

    const recovered = loadAnyCachedDailyRecommendation('2026-12-03');
    expect(recovered?.id).toBe(todayRec.id);
    expect(recovered?.mainAlbum.title).toBe('Endlessness');

    expect(loadAnyCachedDailyRecommendation('2026-12-04')).toBeNull();
  });

  it('rolls over local calendar day at 00:00 after a 23:59 recommendation', () => {
    const at2359 = new Date(2026, 11, 4, 23, 59, 59);
    const at0000 = new Date(2026, 11, 5, 0, 0, 0);

    const day1 = getLocalDateIso(at2359);
    const day2 = getLocalDateIso(at0000);

    expect(day1).toBe('2026-12-04');
    expect(day2).toBe('2026-12-05');

    markDailyQuotaUsed('user-1', day1);
    expect(hasUsedDailyQuota('user-1', day1)).toBe(true);
    expect(hasUsedDailyQuota('user-1', day2)).toBe(false);
  });
});
