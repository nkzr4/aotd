import {
  DominantGenreStat,
  GeminiAlbumProposal,
  OAuthProfileData,
  OtherAlbumItem,
  ProfileSnapshot,
  RecentPlayEntry,
  SpotifyFinalist,
  UserArtistSeed,
} from './types';

const SPOTIFY_API_BASE = 'https://api.spotify.com/v1';

const EDITION_NOISE_RE =
  /\s*[\(\[][^\)\]]*\b(?:deluxe|expanded|remaster(?:ed)?|anniversary|special|bonus|explicit|live|edition|version|mono|stereo)\b[^\)\]]*[\)\]]\s*/gi;

const DISALLOWED_TITLE_PATTERNS = [
  /\bgreatest hits\b/i,
  /\bbest of\b/i,
  /\bcomplete collection\b/i,
  /\banthology\b/i,
  /\blive at\b/i,
  /\blive in\b/i,
  /\bunplugged\b/i,
  /\bkaraoke\b/i,
  /\btribute to\b/i,
  /\bsoundtrack\b/i,
  /\boriginal motion picture\b/i,
  /\bremixes\b/i,
];

const SPOTIFY_ALLOWLIST_MSG =
  'Esta conta do Spotify não está autorizada na lista de acesso (allowlist) do aplicativo. Peça ao administrador para adicionar o e-mail da sua conta no Spotify Developer Dashboard e tente novamente.';

export type SpotifyAuthErrorCode = 'SPOTIFY_UNAUTHORIZED' | 'SPOTIFY_NOT_ALLOWLISTED';

export class SpotifyAuthHttpError extends Error {
  status: number;
  code: SpotifyAuthErrorCode;
  constructor(
    message: string,
    status = 401,
    code: SpotifyAuthErrorCode = 'SPOTIFY_UNAUTHORIZED'
  ) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function stripTitleNoise(title: string): string {
  return normalizeText(title.replace(EDITION_NOISE_RE, ' '));
}

export function normalizeKey(artist: string, title: string): string {
  return `${normalizeText(artist)}::${stripTitleNoise(title)}`;
}

export function extractReleaseYear(dateStr: string | undefined): number | null {
  if (!dateStr) return null;
  const match = /^(\d{4})/.exec(dateStr.trim());
  if (!match) return null;
  const y = Number(match[1]);
  return Number.isFinite(y) && y >= 1900 && y <= 2100 ? y : null;
}

export interface SpotifyAlbumLike {
  album_type?: string;
  name?: string;
  total_tracks?: number;
  artists?: Array<{ id?: string; name?: string }>;
}

export function isEligibleSpotifyAlbum(album: SpotifyAlbumLike): boolean {
  if (!album || !album.name) return false;
  if (String(album.album_type ?? '').toLowerCase() !== 'album') return false;
  if (Number(album.total_tracks ?? 0) < 6) return false;
  const artists = album.artists ?? [];
  if (artists.length === 0) return false;
  for (const pattern of DISALLOWED_TITLE_PATTERNS) {
    if (pattern.test(album.name)) return false;
  }
  return true;
}

function tokenOverlapRatio(a: string, b: string): number {
  const ta = new Set(a.split(' ').filter((t) => t.length >= 2));
  const tb = new Set(b.split(' ').filter((t) => t.length >= 2));
  if (ta.size === 0 || tb.size === 0) {
    return a === b ? 1 : 0;
  }
  let shared = 0;
  for (const t of ta) {
    if (tb.has(t)) shared += 1;
  }
  return shared / Math.max(ta.size, tb.size);
}

export function isStrongAlbumMatch(
  proposedArtist: string,
  proposedTitle: string,
  candidateArtists: string[],
  candidateTitle: string
): boolean {
  const pArtist = normalizeText(proposedArtist);
  const pTitle = stripTitleNoise(proposedTitle);
  const cTitle = stripTitleNoise(candidateTitle);
  if (!pArtist || !pTitle || !cTitle) return false;

  const titleMatches =
    cTitle === pTitle ||
    cTitle.includes(pTitle) ||
    pTitle.includes(cTitle) ||
    tokenOverlapRatio(pTitle, cTitle) >= 0.75;
  if (!titleMatches) return false;

  const artistMatches = candidateArtists.some((rawArt) => {
    const cArtist = normalizeText(rawArt);
    if (!cArtist) return false;
    return (
      cArtist === pArtist ||
      cArtist.includes(pArtist) ||
      pArtist.includes(cArtist) ||
      tokenOverlapRatio(pArtist, cArtist) >= 0.75
    );
  });

  return artistMatches;
}

function pickBestCover(images: Array<{ url?: string; width?: number }> | undefined): string {
  if (!Array.isArray(images) || images.length === 0) return '';
  const sorted = [...images].sort((a, b) => Number(b.width ?? 0) - Number(a.width ?? 0));
  return sorted[0]?.url ?? '';
}

export async function spotifyGet<T>(
  path: string,
  token: string,
  params?: Record<string, string | number>
): Promise<T> {
  const url = new URL(`${SPOTIFY_API_BASE}${path}`);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, String(v));
    }
  }

  const res = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  });

  if (res.status === 401) {
    throw new SpotifyAuthHttpError(
      'Token OAuth do Spotify expirado ou inválido.',
      401,
      'SPOTIFY_UNAUTHORIZED'
    );
  }

  if (res.status === 403) {
    throw new SpotifyAuthHttpError(SPOTIFY_ALLOWLIST_MSG, 403, 'SPOTIFY_NOT_ALLOWLISTED');
  }

  if (res.status === 429) {
    const retryAfter = Number(res.headers.get('Retry-After') ?? 1);
    await new Promise((r) => setTimeout(r, Math.min(3000, Math.max(500, retryAfter * 1000))));
    const retry = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (retry.status === 401) {
      throw new SpotifyAuthHttpError(
        'Token OAuth do Spotify expirado ou inválido.',
        401,
        'SPOTIFY_UNAUTHORIZED'
      );
    }
    if (retry.status === 403) {
      throw new SpotifyAuthHttpError(SPOTIFY_ALLOWLIST_MSG, 403, 'SPOTIFY_NOT_ALLOWLISTED');
    }
    if (!retry.ok) {
      throw new Error(`Spotify HTTP ${retry.status}`);
    }
    return (await retry.json()) as T;
  }

  if (!res.ok) {
    throw new Error(`Spotify HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

interface RawSpotifyArtist {
  id: string;
  name: string;
  genres?: string[];
  popularity?: number;
}

interface RawSpotifyAlbum {
  id: string;
  name: string;
  album_type?: string;
  total_tracks?: number;
  release_date?: string;
  popularity?: number;
  images?: Array<{ url?: string; width?: number }>;
  external_urls?: { spotify?: string };
  artists?: Array<{ id?: string; name?: string }>;
}

async function getArtistsBatch(
  artistIds: string[],
  token: string
): Promise<Map<string, RawSpotifyArtist>> {
  const unique = Array.from(new Set(artistIds.filter(Boolean)));
  const out = new Map<string, RawSpotifyArtist>();
  for (let i = 0; i < unique.length; i += 50) {
    const chunk = unique.slice(i, i + 50);
    try {
      const data = await spotifyGet<{ artists?: Array<RawSpotifyArtist | null> }>(
        '/artists',
        token,
        { ids: chunk.join(',') }
      );
      for (const art of data.artists ?? []) {
        if (art && art.id) out.set(art.id, art);
      }
    } catch {
      // ignore partial failures
    }
  }
  return out;
}

/**
 * Resolves the calendar date (`YYYY-MM-DD`) for a given instant and JS `getTimezoneOffset()` value
 * (`UTC - local` in minutes, e.g. +180 for UTC-3).
 */
export function resolveLocalDateIso(now: Date = new Date(), tzOffsetMinutes = 0): string {
  const numeric = Number(tzOffsetMinutes);
  const safeOffset = Number.isFinite(numeric)
    ? Math.max(-840, Math.min(720, Math.trunc(numeric)))
    : 0;
  return new Date(now.getTime() - safeOffset * 60_000).toISOString().slice(0, 10);
}

function extractLocalDateKey(playedAt: string | undefined, tzOffsetMinutes = 0): string | null {
  if (!playedAt) return null;
  const ms = Date.parse(playedAt);
  if (!Number.isFinite(ms)) return null;
  return resolveLocalDateIso(new Date(ms), tzOffsetMinutes);
}

/**
 * Selects all plays belonging to the last `maxActiveDays` distinct calendar days
 * on which the user listened to music (not necessarily consecutive).
 */
export function selectLastNActiveDays(
  plays: RecentPlayEntry[],
  maxActiveDays = 7,
  tzOffsetMinutes = 0
): { selectedPlays: RecentPlayEntry[]; activeDays: string[] } {
  const withDay: Array<{ play: RecentPlayEntry; day: string; ts: number }> = [];
  for (const play of plays) {
    const day = extractLocalDateKey(play.playedAt, tzOffsetMinutes);
    if (!day) continue;
    withDay.push({ play, day, ts: Date.parse(play.playedAt) });
  }
  const distinctDays = Array.from(new Set(withDay.map((w) => w.day))).sort((a, b) =>
    b.localeCompare(a)
  );
  const activeDays = distinctDays.slice(0, Math.max(1, maxActiveDays));
  const activeSet = new Set(activeDays);
  const selectedPlays = withDay
    .filter((w) => activeSet.has(w.day))
    .sort((a, b) => b.ts - a.ts)
    .map((w) => w.play);
  return { selectedPlays, activeDays };
}

/**
 * Merges cached recent plays with fresh Spotify `/recently-played` items,
 * deduplicating by `playedAt::trackId` and retaining up to `maxActiveDays` active days.
 */
export function mergeRecentPlays(
  existing: RecentPlayEntry[],
  fresh: RecentPlayEntry[],
  maxActiveDays = 14,
  maxItems = 300,
  tzOffsetMinutes = 0
): RecentPlayEntry[] {
  const deduped = new Map<string, RecentPlayEntry>();
  for (const item of [...existing, ...fresh]) {
    if (!item?.playedAt || !item?.trackId) continue;
    if (!extractLocalDateKey(item.playedAt, tzOffsetMinutes)) continue;
    const key = `${item.playedAt}::${item.trackId}`;
    if (!deduped.has(key)) {
      deduped.set(key, item);
    }
  }
  const allValid = Array.from(deduped.values());
  const { selectedPlays } = selectLastNActiveDays(allValid, maxActiveDays, tzOffsetMinutes);
  return selectedPlays.slice(0, maxItems);
}

function normalizeWeights(raw: Map<string, number>): Record<string, number> {
  if (raw.size === 0) return {};
  const maxVal = Math.max(...raw.values());
  if (maxVal <= 0) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Array.from(raw.entries()).sort((a, b) => b[1] - a[1])) {
    out[k] = Math.round((v / maxVal) * 10000) / 10000;
  }
  return out;
}

export interface BuildGenreProfileInput {
  plays7d: RecentPlayEntry[];
  activeDaysCount: number;
  artistGenresById: Map<string, string[]>;
  artistNamesById: Map<string, string>;
  mediumTermArtists: RawSpotifyArtist[];
  longTermArtists: RawSpotifyArtist[];
  shortTermArtists: RawSpotifyArtist[];
  shortTermTracks?: Array<{ artists?: Array<{ id?: string; name?: string }> }>;
  sparse7dFallback: boolean;
  tzOffsetMinutes?: number;
}

/**
 * Builds the grounded genre profile:
 * 1. Computes long-term genre baseline first (medium_term 0.45 + long_term 0.55 without skipping overlaps).
 * 2. Aggregates active-day plays by genre (deduplicated per track play) and filters one-off noise.
 * 3. Determines dominant 7d guideline genres by grounded play count, then filters/prioritizes recentArtists.
 */
export function buildGenreProfile(input: BuildGenreProfileInput): {
  weights7d: Record<string, number>;
  weightsLong: Record<string, number>;
  dominant7dGenres: string[];
  dominant7dGenreStats: DominantGenreStat[];
  filteredNoiseGenresCount: number;
  recentArtists: UserArtistSeed[];
  longTermSeeds: UserArtistSeed[];
  frequentGenrePairs: [string, string][];
  snapshot: ProfileSnapshot;
} {
  // 1. Long-term baseline (accumulate both medium_term and long_term without skipping duplicates)
  const rawLong = new Map<string, number>();
  const cooccur = new Map<string, number>();
  const longSeedMap = new Map<string, UserArtistSeed>();

  const addPairs = (genres: string[], inc: number) => {
    const unique = Array.from(
      new Set(genres.map((g) => g.toLowerCase().trim()).filter(Boolean))
    ).sort();
    for (let i = 0; i < unique.length; i += 1) {
      for (let j = i + 1; j < unique.length; j += 1) {
        const key = `${unique[i]}|||${unique[j]}`;
        cooccur.set(key, (cooccur.get(key) ?? 0) + inc);
      }
    }
  };

  for (const [rangeArtists, baseWeight] of [
    [input.longTermArtists, 0.55],
    [input.mediumTermArtists, 0.45],
  ] as const) {
    rangeArtists.forEach((art, idx) => {
      const decay = 1 / (1 + 0.08 * idx);
      const genres = Array.from(
        new Set((art.genres ?? []).map((g) => g.toLowerCase().trim()).filter(Boolean))
      );
      for (const gl of genres) {
        rawLong.set(gl, (rawLong.get(gl) ?? 0) + baseWeight * decay * 10);
      }
      addPairs(genres, 1);
      if (art.id && !longSeedMap.has(art.id)) {
        longSeedMap.set(art.id, {
          name: art.name,
          mbid: art.id,
          genres,
          playCount: Math.max(5, 30 - idx),
        });
      }
    });
  }

  const weightsLong = normalizeWeights(rawLong);
  const longTermSeeds = Array.from(longSeedMap.values()).slice(0, 15);

  const shortTermGenreSet = new Set<string>();
  for (const art of input.shortTermArtists) {
    for (const g of art.genres ?? []) {
      const gl = g.toLowerCase().trim();
      if (gl) shortTermGenreSet.add(gl);
    }
  }

  // 2. Aggregate plays across the last 7 active days by genre (per track play)
  interface GenreAgg {
    plays: number;
    days: Set<string>;
    artists: Set<string>;
  }
  const genreAgg = new Map<string, GenreAgg>();
  const artistPlayMeta = new Map<
    string,
    { id: string; name: string; count: number; days: Set<string> }
  >();
  let totalGenreTrackHits = 0;

  const recordGenreHit = (genre: string, dayKey: string, artistIds: string[], weight = 1) => {
    let agg = genreAgg.get(genre);
    if (!agg) {
      agg = { plays: 0, days: new Set<string>(), artists: new Set<string>() };
      genreAgg.set(genre, agg);
    }
    agg.plays += weight;
    agg.days.add(dayKey);
    for (const aid of artistIds) {
      if (aid) agg.artists.add(aid);
    }
    totalGenreTrackHits += weight;
  };

  for (const play of input.plays7d) {
    const dayKey = extractLocalDateKey(play.playedAt, input.tzOffsetMinutes ?? 0) ?? 'unknown';
    const trackGenres = new Set<string>();
    const trackArtistIds: string[] = [];

    for (const art of play.artists ?? []) {
      if (!art.id) continue;
      trackArtistIds.push(art.id);
      const prev = artistPlayMeta.get(art.id);
      if (prev) {
        prev.count += 1;
        prev.days.add(dayKey);
      } else {
        artistPlayMeta.set(art.id, {
          id: art.id,
          name: art.name || input.artistNamesById.get(art.id) || '',
          count: 1,
          days: new Set([dayKey]),
        });
      }
      for (const g of input.artistGenresById.get(art.id) ?? []) {
        const gl = g.toLowerCase().trim();
        if (gl) trackGenres.add(gl);
      }
    }

    for (const g of trackGenres) {
      recordGenreHit(g, dayKey, trackArtistIds, 1);
    }
    if (trackGenres.size >= 2) {
      addPairs(Array.from(trackGenres), 1);
    }
  }

  if (input.sparse7dFallback) {
    for (const [idx, tr] of (input.shortTermTracks ?? []).slice(0, 20).entries()) {
      const weight = Math.max(1, 3 - Math.floor(idx / 7));
      const trackGenres = new Set<string>();
      const trackArtistIds: string[] = [];
      for (const art of tr.artists ?? []) {
        if (!art.id) continue;
        trackArtistIds.push(art.id);
        const prev = artistPlayMeta.get(art.id);
        if (prev) {
          prev.count += weight;
          prev.days.add('short_term');
        } else {
          artistPlayMeta.set(art.id, {
            id: art.id,
            name: art.name || input.artistNamesById.get(art.id) || '',
            count: weight,
            days: new Set(['short_term']),
          });
        }
        for (const g of input.artistGenresById.get(art.id) ?? []) {
          const gl = g.toLowerCase().trim();
          if (gl) trackGenres.add(gl);
        }
      }
      for (const g of trackGenres) {
        recordGenreHit(g, 'short_term', trackArtistIds, weight);
      }
    }

    input.shortTermArtists.slice(0, 12).forEach((art, idx) => {
      const syntheticCount = Math.max(1, Math.round(4 - idx * 0.2));
      if (art.id && !artistPlayMeta.has(art.id)) {
        artistPlayMeta.set(art.id, {
          id: art.id,
          name: art.name,
          count: syntheticCount,
          days: new Set(['short_term']),
        });
      }
      const decay = 1 / (1 + 0.1 * idx);
      const w = Math.max(1, Math.round(2 * decay));
      for (const g of art.genres ?? []) {
        const gl = g.toLowerCase().trim();
        if (gl) recordGenreHit(gl, 'short_term', art.id ? [art.id] : [], w);
      }
    });
  }

  // 3. Real-affinity noise filter on 7d genres
  const totalDenominator = Math.max(1, totalGenreTrackHits);
  const isNoiseGenre = (g: string, agg: GenreAgg): boolean => {
    const share = agg.plays / totalDenominator;
    const isLowPlay = agg.plays === 1 || (agg.plays <= 2 && share < 0.08);
    if (!isLowPlay) return false;
    if (agg.artists.size > 1) return false;
    if (agg.days.size > 1) return false;
    if ((weightsLong[g] ?? 0) > 0) return false;
    if (shortTermGenreSet.has(g)) return false;
    return true;
  };

  let survivingEntries = Array.from(genreAgg.entries()).filter(([g, agg]) => !isNoiseGenre(g, agg));
  let filteredNoiseGenresCount = genreAgg.size - survivingEntries.length;
  if (survivingEntries.length === 0 && genreAgg.size > 0) {
    // Safety guard: never drop every genre if user had only 1-off plays
    survivingEntries = Array.from(genreAgg.entries());
    filteredNoiseGenresCount = 0;
  }

  // 4. Play-count-first grounded score for surviving genres
  const raw7d = new Map<string, number>();
  const statsList: DominantGenreStat[] = survivingEntries.map(([genre, agg]) => {
    const sharePct = Math.round((agg.plays / totalDenominator) * 1000) / 10;
    const repeatFactor = agg.plays >= 3 ? 1.0 : agg.plays === 2 ? 0.85 : 0.65;
    const consistencyBonus = (agg.days.size >= 2 ? 0.12 : 0) + (agg.artists.size >= 2 ? 0.1 : 0);
    const longWeight = weightsLong[genre] ?? 0;
    const historyBonus = 0.25 * longWeight + (shortTermGenreSet.has(genre) ? 0.08 : 0);
    const groundedScore =
      Math.round(agg.plays * (repeatFactor + consistencyBonus + historyBonus) * 1000) / 1000;
    raw7d.set(genre, groundedScore);
    return {
      genre,
      plays: agg.plays,
      sharePct,
      distinctDays: agg.days.size,
      distinctArtists: agg.artists.size,
      inLongTerm: longWeight > 0,
      groundedScore,
    };
  });

  statsList.sort((a, b) => b.groundedScore - a.groundedScore || b.plays - a.plays);
  const weights7d = normalizeWeights(raw7d);

  // 5. Select dominant guideline genres (ordered by grounded play count)
  const dominant7dGenreStats: DominantGenreStat[] = [];
  if (statsList.length > 0) {
    const topPlays = Math.max(...statsList.map((s) => s.plays));
    dominant7dGenreStats.push(statsList[0]);
    for (const stat of statsList.slice(1)) {
      if (dominant7dGenreStats.length >= 4) break;
      const meetsPlayFloor = stat.plays >= Math.max(2, Math.ceil(topPlays * 0.35));
      const meetsShareFloor = stat.sharePct >= 15;
      if (meetsPlayFloor || meetsShareFloor) {
        dominant7dGenreStats.push(stat);
      }
    }
  }
  const dominant7dGenres = dominant7dGenreStats.map((s) => s.genre);
  const dominantSet = new Set(dominant7dGenres);

  // 6. Filter/prioritize recentArtists using grounded & dominant 7d genres as guideline
  const allRecentSeeds: Array<{ seed: UserArtistSeed; days: number; matchesDominant: boolean; hasSurvivingGenre: boolean }> = [];
  for (const meta of artistPlayMeta.values()) {
    const genres = Array.from(
      new Set(
        (input.artistGenresById.get(meta.id) ?? [])
          .map((g) => g.toLowerCase().trim())
          .filter(Boolean)
      )
    );
    const hasSurvivingGenre = genres.some((g) => g in weights7d);
    const matchesDominant = genres.some((g) => dominantSet.has(g));
    const isIsolatedNoiseArtist =
      genres.length > 0 && !hasSurvivingGenre && meta.count <= 1 && meta.days.size <= 1;
    const isWeakGenreless = genres.length === 0 && meta.count < 2 && meta.days.size < 2;
    if (isIsolatedNoiseArtist || isWeakGenreless) continue;

    allRecentSeeds.push({
      seed: {
        name: meta.name,
        mbid: meta.id,
        genres,
        playCount: meta.count,
      },
      days: meta.days.size,
      matchesDominant,
      hasSurvivingGenre,
    });
  }

  let recentArtists = allRecentSeeds
    .sort((a, b) => {
      if (a.matchesDominant !== b.matchesDominant) return a.matchesDominant ? -1 : 1;
      if (b.seed.playCount !== a.seed.playCount) return b.seed.playCount - a.seed.playCount;
      return b.days - a.days;
    })
    .slice(0, 10)
    .map((entry) => entry.seed);

  if (recentArtists.length === 0 && artistPlayMeta.size > 0) {
    recentArtists = Array.from(artistPlayMeta.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 10)
      .map((meta) => ({
        name: meta.name,
        mbid: meta.id,
        genres: (input.artistGenresById.get(meta.id) ?? []).map((g) => g.toLowerCase()),
        playCount: meta.count,
      }));
  }

  // 7. Build grounded frequentGenrePairs (only genres surviving in weights7d or weightsLong)
  const combined = new Map<string, number>();
  for (const [g, w] of Object.entries(weights7d)) combined.set(g, (combined.get(g) ?? 0) + 0.6 * w);
  for (const [g, w] of Object.entries(weightsLong)) combined.set(g, (combined.get(g) ?? 0) + 0.4 * w);

  const validGenreSet = new Set([...Object.keys(weights7d), ...Object.keys(weightsLong)]);
  const topCombined = Array.from(combined.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([g]) => g);

  const pairScores = new Map<string, number>();
  for (const [key, cnt] of cooccur.entries()) {
    const [g1, g2] = key.split('|||');
    if (!validGenreSet.has(g1) || !validGenreSet.has(g2)) continue;
    pairScores.set(key, cnt + (combined.get(g1) ?? 0) + (combined.get(g2) ?? 0));
  }
  for (let i = 0; i < Math.min(5, topCombined.length); i += 1) {
    for (let j = i + 1; j < Math.min(5, topCombined.length); j += 1) {
      const [g1, g2] = [topCombined[i], topCombined[j]].sort();
      const key = `${g1}|||${g2}`;
      if (!pairScores.has(key)) {
        pairScores.set(key, (combined.get(g1) ?? 0) + (combined.get(g2) ?? 0));
      }
    }
  }

  const frequentGenrePairs: [string, string][] = Array.from(pairScores.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([key]) => {
      const [g1, g2] = key.split('|||');
      return [g1, g2];
    });

  return {
    weights7d,
    weightsLong,
    dominant7dGenres,
    dominant7dGenreStats,
    filteredNoiseGenresCount,
    recentArtists,
    longTermSeeds,
    frequentGenrePairs,
    snapshot: {
      top7dGenres: Object.keys(weights7d).slice(0, 8),
      topLongTermGenres: Object.keys(weightsLong).slice(0, 8),
      frequentGenrePairs: frequentGenrePairs.slice(0, 5),
      activeDaysCount: input.activeDaysCount,
    },
  };
}

export interface SpotifyIdentity {
  userId: string;
  displayName: string;
}

export async function fetchSpotifyIdentity(userToken: string): Promise<SpotifyIdentity> {
  const me = await spotifyGet<{ id?: string; display_name?: string }>('/me', userToken);
  return {
    userId: me.id || me.display_name || 'spotify-user',
    displayName: me.display_name || 'Conta Spotify',
  };
}

export async function collectOAuthProfile(
  userToken: string,
  extraExcludedIds: string[] = [],
  extraExcludedKeys: string[] = [],
  preloadedIdentity?: SpotifyIdentity,
  cachedRecentPlays: RecentPlayEntry[] = [],
  tzOffsetMinutes = 0
): Promise<OAuthProfileData> {
  const excludedAlbumIds = new Set<string>(extraExcludedIds);
  const excludedAlbumKeys = new Set<string>(extraExcludedKeys);
  const knownArtistNames = new Set<string>();
  const excludedSampleTitles: string[] = [];

  const recordAlbum = (
    album: { id?: string; name?: string; artists?: Array<{ name?: string }> } | undefined
  ) => {
    if (!album) return;
    if (album.id) excludedAlbumIds.add(album.id);
    const primary = album.artists?.[0]?.name ?? '';
    if (primary && album.name) {
      const key = normalizeKey(primary, album.name);
      if (!excludedAlbumKeys.has(key) && excludedSampleTitles.length < 35) {
        excludedSampleTitles.push(`${primary} - ${album.name}`);
      }
      excludedAlbumKeys.add(key);
    }
  };

  // Validate token first with /me (reuse preloaded identity when already fetched)
  const { userId, displayName } = preloadedIdentity ?? (await fetchSpotifyIdentity(userToken));

  // 1. Recently played (last 7 active listening days, merged with rolling cache)
  const freshRecentPlays: RecentPlayEntry[] = [];
  try {
    const recent = await spotifyGet<{
      items?: Array<{
        played_at?: string;
        track?: {
          id?: string;
          artists?: Array<{ id?: string; name?: string }>;
          album?: { id?: string; name?: string; artists?: Array<{ name?: string }> };
        };
      }>;
    }>('/me/player/recently-played', userToken, { limit: 50 });

    for (const item of recent.items ?? []) {
      const track = item.track;
      if (!track) continue;
      recordAlbum(track.album);
      for (const art of track.artists ?? []) {
        if (art.name) knownArtistNames.add(art.name);
      }
      if (item.played_at && track.id) {
        freshRecentPlays.push({
          playedAt: item.played_at,
          trackId: track.id,
          artists: (track.artists ?? [])
            .filter((a) => Boolean(a.id))
            .map((a) => ({ id: String(a.id), name: String(a.name ?? '') })),
          album: track.album,
        });
      }
    }
  } catch (err) {
    if (err instanceof SpotifyAuthHttpError) throw err;
  }

  for (const cachedPlay of cachedRecentPlays) {
    recordAlbum(cachedPlay.album);
    for (const art of cachedPlay.artists ?? []) {
      if (art.name) knownArtistNames.add(art.name);
    }
  }

  const mergedRecentPlays = mergeRecentPlays(
    cachedRecentPlays,
    freshRecentPlays,
    14,
    300,
    tzOffsetMinutes
  );
  const { selectedPlays: plays7d, activeDays } = selectLastNActiveDays(
    mergedRecentPlays,
    7,
    tzOffsetMinutes
  );
  const plays7dCount = plays7d.length;
  const activeDaysCount = activeDays.length;

  // 2. Top artists and tracks across short, medium, long terms
  const topArtistsByRange: Record<string, RawSpotifyArtist[]> = {};
  let shortTermTracks: Array<{ artists?: Array<{ id?: string; name?: string }> }> = [];
  for (const range of ['short_term', 'medium_term', 'long_term'] as const) {
    try {
      const res = await spotifyGet<{ items?: RawSpotifyArtist[] }>('/me/top/artists', userToken, {
        time_range: range,
        limit: 25,
      });
      topArtistsByRange[range] = res.items ?? [];
      for (const art of topArtistsByRange[range]) {
        if (art.name) knownArtistNames.add(art.name);
      }
    } catch (err) {
      if (err instanceof SpotifyAuthHttpError) throw err;
      topArtistsByRange[range] = [];
    }

    try {
      const resT = await spotifyGet<{
        items?: Array<{
          artists?: Array<{ id?: string; name?: string }>;
          album?: { id?: string; name?: string; artists?: Array<{ name?: string }> };
        }>;
      }>('/me/top/tracks', userToken, {
        time_range: range,
        limit: 50,
      });
      const tracks = resT.items ?? [];
      if (range === 'short_term') shortTermTracks = tracks;
      for (const tr of tracks) {
        recordAlbum(tr.album);
        for (const art of tr.artists ?? []) {
          if (art.name) knownArtistNames.add(art.name);
        }
      }
    } catch (err) {
      if (err instanceof SpotifyAuthHttpError) throw err;
    }
  }

  // 3. Saved albums (up to 150) & saved tracks (up to 100) for exclusions
  for (let offset = 0; offset < 150; offset += 50) {
    try {
      const saved = await spotifyGet<{
        items?: Array<{ album?: { id?: string; name?: string; artists?: Array<{ name?: string }> } }>;
        next?: string | null;
      }>('/me/albums', userToken, { limit: 50, offset });
      const items = saved.items ?? [];
      for (const item of items) {
        recordAlbum(item.album);
        for (const a of item.album?.artists ?? []) {
          if (a.name) knownArtistNames.add(a.name);
        }
      }
      if (items.length < 50 || !saved.next) break;
    } catch {
      break;
    }
  }

  for (let offset = 0; offset < 100; offset += 50) {
    try {
      const savedTracks = await spotifyGet<{
        items?: Array<{
          track?: {
            artists?: Array<{ name?: string }>;
            album?: { id?: string; name?: string; artists?: Array<{ name?: string }> };
          };
        }>;
        next?: string | null;
      }>('/me/tracks', userToken, { limit: 50, offset });
      const items = savedTracks.items ?? [];
      for (const item of items) {
        recordAlbum(item.track?.album);
        for (const a of item.track?.artists ?? []) {
          if (a.name) knownArtistNames.add(a.name);
        }
      }
      if (items.length < 50 || !savedTracks.next) break;
    } catch {
      break;
    }
  }

  const sparse7dFallback = plays7dCount < 10;

  // Fetch artist metadata for ALL unique artist IDs in plays7d (+ shortTermTracks if sparse) before slicing
  const recentArtistIds = new Set<string>();
  const artistNamesById = new Map<string, string>();
  for (const play of plays7d) {
    for (const art of play.artists ?? []) {
      if (art.id) {
        recentArtistIds.add(art.id);
        if (art.name) artistNamesById.set(art.id, art.name);
      }
    }
  }
  if (sparse7dFallback) {
    for (const tr of shortTermTracks.slice(0, 20)) {
      for (const art of tr.artists ?? []) {
        if (art.id) {
          recentArtistIds.add(art.id);
          if (art.name) artistNamesById.set(art.id, art.name);
        }
      }
    }
  }

  const recentArtistMap = await getArtistsBatch(Array.from(recentArtistIds), userToken);
  const artistGenresById = new Map<string, string[]>();
  for (const [id, artObj] of recentArtistMap.entries()) {
    artistGenresById.set(id, (artObj.genres ?? []).map((g) => g.toLowerCase()));
    if (artObj.name) artistNamesById.set(id, artObj.name);
  }
  for (const art of topArtistsByRange.short_term ?? []) {
    if (art.id && !artistGenresById.has(art.id)) {
      artistGenresById.set(art.id, (art.genres ?? []).map((g) => g.toLowerCase()));
      if (art.name) artistNamesById.set(art.id, art.name);
    }
  }

  const {
    weights7d,
    weightsLong,
    dominant7dGenres,
    dominant7dGenreStats,
    filteredNoiseGenresCount,
    recentArtists,
    longTermSeeds: longTermArtists,
    frequentGenrePairs,
    snapshot,
  } = buildGenreProfile({
    plays7d,
    activeDaysCount,
    artistGenresById,
    artistNamesById,
    mediumTermArtists: topArtistsByRange.medium_term ?? [],
    longTermArtists: topArtistsByRange.long_term ?? [],
    shortTermArtists: topArtistsByRange.short_term ?? [],
    shortTermTracks,
    sparse7dFallback,
    tzOffsetMinutes,
  });

  const familiarArtistIds: string[] = [];
  for (const a of [...recentArtists.slice(0, 3), ...longTermArtists.slice(0, 5)]) {
    if (a.mbid && !familiarArtistIds.includes(a.mbid)) {
      familiarArtistIds.push(a.mbid);
    }
    if (familiarArtistIds.length >= 6) break;
  }

  return {
    userId,
    label: `Spotify (${displayName})`,
    plays7dCount,
    activeDaysCount,
    sparse7dFallback,
    recentArtists,
    longTermArtists,
    familiarArtistIds,
    knownArtistNames: Array.from(knownArtistNames),
    excludedAlbumIds,
    excludedAlbumKeys,
    weights7d,
    weightsLong,
    dominant7dGenres,
    dominant7dGenreStats,
    filteredNoiseGenresCount,
    mergedRecentPlays,
    frequentGenrePairs,
    profileSnapshot: snapshot,
    excludedSampleTitles,
  };
}

export function scoreGenreFusion(
  albumGenres: string[],
  weights7d: Record<string, number>,
  weightsLong: Record<string, number>,
  frequentPairs: [string, string][],
  dominant7dGenres: string[] = []
): { score: number; matchedGenres: string[]; isFusion: boolean; note: string } {
  const normalized = Array.from(
    new Set(albumGenres.map((g) => g.toLowerCase().trim()).filter(Boolean))
  );
  if (normalized.length === 0) {
    return {
      score: 16,
      matchedGenres: [],
      isFusion: false,
      note: 'Alinhamento temático e estético com o perfil.',
    };
  }

  const collect = (weights: Record<string, number>): number[] => {
    const direct = normalized.filter((g) => g in weights).map((g) => weights[g]);
    if (direct.length > 0) return direct;
    const tokens = new Set(normalized.join(' ').split(/\s+/));
    const partial: number[] = [];
    for (const [g, w] of Object.entries(weights)) {
      if (g.split(/\s+/).some((t) => t.length > 3 && tokens.has(t))) {
        partial.push(w * 0.5);
      }
    }
    return partial.length > 0 ? [Math.max(...partial)] : [];
  };

  const m7d = collect(weights7d).sort((a, b) => b - a);
  const mLong = collect(weightsLong).sort((a, b) => b - a);

  let s7d =
    m7d.length > 0 ? 24 * Math.min(1, m7d.slice(0, 2).reduce((a, b) => a + b, 0) / 1.35) : 0;
  let sLong =
    mLong.length > 0 ? 16 * Math.min(1, mLong.slice(0, 2).reduce((a, b) => a + b, 0) / 1.35) : 0;

  const set = new Set(normalized);
  const dominantSet = new Set(dominant7dGenres.map((g) => g.toLowerCase().trim()));
  const matchesDominant = dominantSet.size === 0 || normalized.some((g) => dominantSet.has(g));
  if (!matchesDominant) {
    s7d = Math.min(15, s7d);
  }

  const fusionMatch = frequentPairs.some(([a, b]) => set.has(a) && set.has(b));
  const matched = normalized.filter((g) => g in weights7d || g in weightsLong);
  const isFusion = fusionMatch || matched.length >= 2;
  if (isFusion) {
    s7d = Math.min(matchesDominant ? 24 : 15, s7d + 2.5);
    sLong = Math.min(16, sLong + 1.5);
  }

  const score = Math.min(40, Math.round(s7d + sLong));
  const note =
    fusionMatch && matched.length >= 2
      ? `Fusão direta entre ${matched.slice(0, 2).join(' + ')} presente no seu perfil.`
      : matched.length > 0
        ? `Alinhado com ${matched.slice(0, 3).join(', ')} do seu momento musical.`
        : 'Dialoga com sonoridades adjacentes ao seu histórico.';

  return { score, matchedGenres: matched, isFusion, note };
}

export function scoreContemporaneity(
  year: number | null,
  currentYear: number
): { score: number; note: string } {
  if (year === null) return { score: 9, note: 'Ano de lançamento não informado.' };
  const age = Math.max(0, currentYear - year);
  if (age <= 5) return { score: 15, note: `Lançamento recente (${year}) dentro da janela de até 5 anos.` };
  if (age <= 10) return { score: 14, note: `Lançamento contemporâneo (${year}) da última década.` };
  if (age <= 20) return { score: 11, note: `Disco lançado em ${year}, mantendo boa atualidade.` };
  if (age <= 26) return { score: 10, note: `Lançado em ${year}, ponte entre catálogo e contemporâneo.` };
  return { score: 9, note: `Clássico de catálogo (${year}) mantido competitivo pela rubrica.` };
}

export const UNIVERSAL_ACCLAIMED_SEEDS: GeminiAlbumProposal[] = [
  { artist: 'Nala Sinephro', title: 'Endlessness', year: 2024, angle: 'fusao' },
  { artist: 'Floating Points', title: 'Promises', year: 2021, angle: 'fusao' },
  { artist: 'Yussef Dayes', title: 'Black Classical Music', year: 2023, angle: 'contemporaneo' },
  { artist: 'Cindy Lee', title: 'Diamond Jubilee', year: 2024, angle: 'contemporaneo' },
  { artist: 'Slowdive', title: 'Souvlaki', year: 1993, angle: 'classico' },
  { artist: 'Massive Attack', title: 'Mezzanine', year: 1998, angle: 'classico' },
  { artist: 'Khruangbin', title: 'Con Todo El Mundo', year: 2018, angle: 'fusao' },
  { artist: 'Milton Nascimento', title: 'Clube da Esquina', year: 1972, angle: 'classico' },
  { artist: 'Arthur Verocai', title: 'Arthur Verocai', year: 1972, angle: 'classico' },
  { artist: 'Magdalena Bay', title: 'Imaginal Disk', year: 2024, angle: 'contemporaneo' },
  { artist: 'Little Simz', title: 'Sometimes I Might Be Introvert', year: 2021, angle: 'contemporaneo' },
  { artist: 'Arooj Aftab', title: 'Vulture Prince', year: 2021, angle: 'fusao' },
  { artist: 'BadBadNotGood', title: 'Talk Memory', year: 2021, angle: 'fusao' },
  { artist: 'Portishead', title: 'Dummy', year: 1994, angle: 'classico' },
];

export async function checkSavedAlbumIds(
  albumIds: string[],
  token: string
): Promise<Set<string>> {
  const unique = Array.from(new Set(albumIds.filter(Boolean)));
  const saved = new Set<string>();
  for (let i = 0; i < unique.length; i += 20) {
    const chunk = unique.slice(i, i + 20);
    try {
      const flags = await spotifyGet<boolean[]>('/me/albums/contains', token, {
        ids: chunk.join(','),
      });
      if (Array.isArray(flags)) {
        chunk.forEach((id, idx) => {
          if (flags[idx]) saved.add(id);
        });
      }
    } catch {
      // ignore if user-library-read is temporarily unavailable
    }
  }
  return saved;
}

function buildFinalist(
  alb: RawSpotifyAlbum,
  artistMap: Map<string, RawSpotifyArtist>,
  knownArtistsNorm: Set<string>,
  profile: OAuthProfileData,
  currentYear: number,
  isUnheard = true
): SpotifyFinalist {
  const artistsObj = alb.artists ?? [];
  const artistNames = artistsObj.map((a) => a.name ?? '').filter(Boolean);
  const primaryArtistId = artistsObj[0]?.id ?? '';
  const genresSet: string[] = [];
  let artistPop = 0;

  for (const a of artistsObj) {
    if (!a.id) continue;
    const fullArt = artistMap.get(a.id);
    if (!fullArt) continue;
    artistPop = Math.max(artistPop, Number(fullArt.popularity ?? 0));
    for (const g of fullArt.genres ?? []) {
      const gl = g.toLowerCase();
      if (!genresSet.includes(gl)) genresSet.push(gl);
    }
  }

  const releaseYear = extractReleaseYear(alb.release_date);
  const isNewArtist = !artistsObj.some((a) => knownArtistsNorm.has(normalizeText(a.name ?? '')));
  const genreEval = scoreGenreFusion(
    genresSet,
    profile.weights7d,
    profile.weightsLong,
    profile.frequentGenrePairs,
    profile.dominant7dGenres
  );
  const contempEval = scoreContemporaneity(releaseYear, currentYear);
  const noveltyScore = !isUnheard ? 4 : isNewArtist ? 15 : 8;
  const noveltyNote = !isUnheard
    ? 'Álbum aclamado alinhado ao seu perfil (sugestão alternativa).'
    : isNewArtist
      ? 'Artista inédito no seu perfil — descoberta genuína.'
      : 'Artista conhecido do perfil com álbum de estúdio ainda não ouvido.';

  return {
    albumId: alb.id,
    title: alb.name,
    artists: artistNames,
    primaryArtistId,
    genres: genresSet.slice(0, 5),
    matchedGenres: genreEval.matchedGenres,
    isFusion: genreEval.isFusion,
    releaseYear,
    totalTracks: Number(alb.total_tracks ?? 0),
    coverUrl: pickBestCover(alb.images),
    spotifyUrl: alb.external_urls?.spotify ?? `https://open.spotify.com/album/${alb.id}`,
    popularity: Number(alb.popularity ?? artistPop),
    isNewArtist,
    isUnheard,
    prelimScores: {
      genreFusionAffinity: genreEval.score,
      genreFusionNote: genreEval.note,
      contemporaneity: contempEval.score,
      contemporaneityNote: contempEval.note,
      novelty: noveltyScore,
      noveltyNote,
      prelimTotal: genreEval.score + contempEval.score + noveltyScore,
    },
  };
}

export async function fetchFamiliarUnheardAlbums(
  profile: OAuthProfileData,
  token: string
): Promise<SpotifyFinalist[]> {
  const currentYear = new Date().getUTCFullYear();
  const knownArtistsNorm = new Set(profile.knownArtistNames.map((n) => normalizeText(n)));
  const candidates: RawSpotifyAlbum[] = [];
  const seenKeys = new Set<string>();

  for (const aid of profile.familiarArtistIds.slice(0, 6)) {
    try {
      const res = await spotifyGet<{ items?: RawSpotifyAlbum[] }>(`/artists/${aid}/albums`, token, {
        include_groups: 'album',
        limit: 10,
      });
      for (const alb of res.items ?? []) {
        if (!alb.id || profile.excludedAlbumIds.has(alb.id)) continue;
        if (!isEligibleSpotifyAlbum(alb)) continue;
        const key = normalizeKey(alb.artists?.[0]?.name ?? '', alb.name);
        if (profile.excludedAlbumKeys.has(key) || seenKeys.has(key)) continue;
        seenKeys.add(key);
        candidates.push(alb);
        break; // max 1 unheard album per familiar artist
      }
    } catch {
      // ignore individual artist errors
    }
  }

  const savedIds = await checkSavedAlbumIds(
    candidates.map((c) => c.id),
    token
  );
  const verifiedUnheard = candidates.filter((c) => !savedIds.has(c.id));
  const artistIds = verifiedUnheard
    .flatMap((a) => (a.artists ?? []).map((x) => x.id ?? ''))
    .filter(Boolean);
  const artistMap = await getArtistsBatch(artistIds, token);
  return verifiedUnheard.map((alb) =>
    buildFinalist(alb, artistMap, knownArtistsNorm, profile, currentYear, true)
  );
}

export async function lookupProposedAlbumsOnSpotify(
  proposals: GeminiAlbumProposal[],
  profile: OAuthProfileData,
  token: string
): Promise<{ unheard: SpotifyFinalist[]; heardBackups: SpotifyFinalist[] }> {
  const currentYear = new Date().getUTCFullYear();
  const knownArtistsNorm = new Set(profile.knownArtistNames.map((n) => normalizeText(n)));
  const candidates: RawSpotifyAlbum[] = [];
  const seenIds = new Set<string>();
  const seenKeys = new Set<string>();
  const seenArtists = new Set<string>();

  // Run lookups in chunks of 4 to stay fast inside Worker budget while avoiding 429
  for (let i = 0; i < proposals.length; i += 4) {
    const chunk = proposals.slice(i, i + 4);
    const results = await Promise.all(
      chunk.map(async (prop) => {
        if (!prop.artist || !prop.title) return null;
        const q = `album:${prop.title} artist:${prop.artist}`;
        try {
          const res = await spotifyGet<{ albums?: { items?: RawSpotifyAlbum[] } }>('/search', token, {
            q,
            type: 'album',
            limit: 5,
          });
          let items = res.albums?.items ?? [];
          if (items.length === 0) {
            const fb = await spotifyGet<{ albums?: { items?: RawSpotifyAlbum[] } }>('/search', token, {
              q: `${prop.artist} ${prop.title}`,
              type: 'album',
              limit: 5,
            });
            items = fb.albums?.items ?? [];
          }
          for (const alb of items) {
            if (!alb.id || !isEligibleSpotifyAlbum(alb)) continue;
            const artNames = (alb.artists ?? []).map((a) => a.name ?? '').filter(Boolean);
            if (!isStrongAlbumMatch(prop.artist, prop.title, artNames, alb.name)) continue;
            return alb;
          }
        } catch {
          // ignore single lookup error
        }
        return null;
      })
    );

    for (const alb of results) {
      if (!alb || seenIds.has(alb.id)) continue;
      const primary = alb.artists?.[0]?.name ?? '';
      const key = normalizeKey(primary, alb.name);
      const artNorm = normalizeText(primary);
      if (seenKeys.has(key) || seenArtists.has(artNorm)) {
        continue;
      }
      seenIds.add(alb.id);
      seenKeys.add(key);
      seenArtists.add(artNorm);
      candidates.push(alb);
    }
  }

  const [savedIds, artistMap] = await Promise.all([
    checkSavedAlbumIds(
      candidates.map((a) => a.id),
      token
    ),
    getArtistsBatch(
      candidates.flatMap((a) => (a.artists ?? []).map((x) => x.id ?? '')).filter(Boolean),
      token
    ),
  ]);

  const unheard: SpotifyFinalist[] = [];
  const heardBackups: SpotifyFinalist[] = [];

  for (const alb of candidates) {
    const primary = alb.artists?.[0]?.name ?? '';
    const key = normalizeKey(primary, alb.name);
    const isAlreadyKnown =
      profile.excludedAlbumIds.has(alb.id) ||
      profile.excludedAlbumKeys.has(key) ||
      savedIds.has(alb.id);

    const finalist = buildFinalist(
      alb,
      artistMap,
      knownArtistsNorm,
      profile,
      currentYear,
      !isAlreadyKnown
    );
    if (isAlreadyKnown) {
      heardBackups.push(finalist);
    } else {
      unheard.push(finalist);
    }
  }

  return { unheard, heardBackups };
}

export async function fetchOtherAlbumsByArtist(
  artistId: string,
  excludeAlbumId: string,
  excludeTitle: string,
  token: string
): Promise<OtherAlbumItem[]> {
  if (!artistId) return [];
  try {
    const data = await spotifyGet<{ items?: RawSpotifyAlbum[] }>(
      `/artists/${encodeURIComponent(artistId)}/albums`,
      token,
      { include_groups: 'album', limit: 10 }
    );
    const seen = new Set<string>([stripTitleNoise(excludeTitle)]);
    const out: OtherAlbumItem[] = [];
    for (const item of data.items ?? []) {
      if (!item.id || item.id === excludeAlbumId) continue;
      if (!isEligibleSpotifyAlbum(item)) continue;
      const norm = stripTitleNoise(item.name);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      out.push({
        albumId: item.id,
        title: item.name,
        releaseYear: extractReleaseYear(item.release_date) ?? '—',
        coverUrl: pickBestCover(item.images),
        spotifyUrl: item.external_urls?.spotify ?? `https://open.spotify.com/album/${item.id}`,
      });
      if (out.length >= 3) break;
    }
    return out;
  } catch {
    return [];
  }
}
