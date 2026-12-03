import {
  GeminiAlbumProposal,
  OAuthProfileData,
  OtherAlbumItem,
  ProfileSnapshot,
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

function buildGenreProfile(
  recentArtists: UserArtistSeed[],
  longTermArtists: UserArtistSeed[]
): {
  weights7d: Record<string, number>;
  weightsLong: Record<string, number>;
  frequentGenrePairs: [string, string][];
  snapshot: ProfileSnapshot;
} {
  const raw7d = new Map<string, number>();
  const rawLong = new Map<string, number>();
  const cooccur = new Map<string, number>();

  const addPairs = (genres: string[], inc: number) => {
    const unique = Array.from(new Set(genres.map((g) => g.toLowerCase().trim()).filter(Boolean))).sort();
    for (let i = 0; i < unique.length; i += 1) {
      for (let j = i + 1; j < unique.length; j += 1) {
        const key = `${unique[i]}|||${unique[j]}`;
        cooccur.set(key, (cooccur.get(key) ?? 0) + inc);
      }
    }
  };

  recentArtists.forEach((a, idx) => {
    const decay = 1 / (1 + 0.1 * idx);
    const w = Math.max(1, a.playCount || 1) * decay;
    for (const g of a.genres) {
      const gl = g.toLowerCase().trim();
      if (gl) raw7d.set(gl, (raw7d.get(gl) ?? 0) + w);
    }
    addPairs(a.genres, Math.min(3, Math.max(1, a.playCount || 1)));
  });

  longTermArtists.forEach((a, idx) => {
    const decay = 1 / (1 + 0.08 * idx);
    const w = (10 + Math.min(20, a.playCount || 0) * 0.25) * decay;
    for (const g of a.genres) {
      const gl = g.toLowerCase().trim();
      if (gl) rawLong.set(gl, (rawLong.get(gl) ?? 0) + w);
    }
    addPairs(a.genres, 1);
  });

  const weights7d = normalizeWeights(raw7d);
  const weightsLong = normalizeWeights(rawLong);

  const combined = new Map<string, number>();
  for (const [g, w] of Object.entries(weights7d)) combined.set(g, (combined.get(g) ?? 0) + 0.6 * w);
  for (const [g, w] of Object.entries(weightsLong)) combined.set(g, (combined.get(g) ?? 0) + 0.4 * w);

  const topCombined = Array.from(combined.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([g]) => g);

  const pairScores = new Map<string, number>();
  for (const [key, cnt] of cooccur.entries()) {
    const [g1, g2] = key.split('|||');
    pairScores.set(key, cnt + (combined.get(g1) ?? 0) + (combined.get(g2) ?? 0));
  }
  for (let i = 0; i < Math.min(5, topCombined.length); i += 1) {
    for (let j = i + 1; j < Math.min(5, topCombined.length); j += 1) {
      const [g1, g2] = [topCombined[i], topCombined[j]].sort();
      const key = `${g1}|||${g2}`;
      if (!pairScores.has(key)) pairScores.set(key, (combined.get(g1) ?? 0) + (combined.get(g2) ?? 0));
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
    frequentGenrePairs,
    snapshot: {
      top7dGenres: Object.keys(weights7d).slice(0, 8),
      topLongTermGenres: Object.keys(weightsLong).slice(0, 8),
      frequentGenrePairs: frequentGenrePairs.slice(0, 5),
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
  preloadedIdentity?: SpotifyIdentity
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

  // 1. Recently played (7-day window)
  const recentCounts = new Map<string, { name: string; id: string; count: number }>();
  let plays7dCount = 0;
  try {
    const recent = await spotifyGet<{
      items?: Array<{
        played_at?: string;
        track?: {
          artists?: Array<{ id?: string; name?: string }>;
          album?: { id?: string; name?: string; artists?: Array<{ name?: string }> };
        };
      }>;
    }>('/me/player/recently-played', userToken, { limit: 50 });

    const cutoff7d = Date.now() - 7 * 24 * 60 * 60 * 1000;
    for (const item of recent.items ?? []) {
      const track = item.track;
      if (!track) continue;
      recordAlbum(track.album);
      const playedMs = item.played_at ? Date.parse(item.played_at) : Date.now();
      const inWindow = !Number.isFinite(playedMs) || playedMs >= cutoff7d;
      if (inWindow) plays7dCount += 1;
      for (const art of track.artists ?? []) {
        if (art.name) knownArtistNames.add(art.name);
        if (inWindow && art.id && art.name) {
          const prev = recentCounts.get(art.id);
          recentCounts.set(art.id, {
            name: art.name,
            id: art.id,
            count: (prev?.count ?? 0) + 1,
          });
        }
      }
    }
  } catch (err) {
    if (err instanceof SpotifyAuthHttpError) throw err;
  }

  // 2. Top artists and tracks across short, medium, long terms
  const topArtistsByRange: Record<string, RawSpotifyArtist[]> = {};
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
      for (const tr of resT.items ?? []) {
        recordAlbum(tr.album);
        for (const art of tr.artists ?? []) {
          if (art.name) knownArtistNames.add(art.name);
        }
        if (range === 'short_term' && plays7dCount < 10) {
          for (const art of tr.artists ?? []) {
            if (art.id && art.name) {
              const prev = recentCounts.get(art.id);
              recentCounts.set(art.id, {
                name: art.name,
                id: art.id,
                count: (prev?.count ?? 0) + 2,
              });
            }
          }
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
  if (sparse7dFallback) {
    (topArtistsByRange.short_term ?? []).slice(0, 12).forEach((art, idx) => {
      if (!recentCounts.has(art.id)) {
        recentCounts.set(art.id, {
          name: art.name,
          id: art.id,
          count: Math.max(1, Math.round(4 - idx * 0.2)),
        });
      }
    });
  }

  const recentIds = Array.from(recentCounts.keys());
  const recentArtistMap = await getArtistsBatch(recentIds, userToken);

  const recentArtists: UserArtistSeed[] = Array.from(recentCounts.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, 10)
    .map((entry) => {
      const artObj = recentArtistMap.get(entry.id);
      return {
        name: entry.name,
        mbid: entry.id,
        genres: (artObj?.genres ?? []).map((g) => g.toLowerCase()),
        playCount: entry.count,
      };
    });

  const longMap = new Map<string, UserArtistSeed>();
  for (const range of ['long_term', 'medium_term'] as const) {
    (topArtistsByRange[range] ?? []).forEach((art, idx) => {
      if (!longMap.has(art.id)) {
        longMap.set(art.id, {
          name: art.name,
          mbid: art.id,
          genres: (art.genres ?? []).map((g) => g.toLowerCase()),
          playCount: Math.max(5, 30 - idx),
        });
      }
    });
  }
  const longTermArtists = Array.from(longMap.values()).slice(0, 15);

  const familiarArtistIds: string[] = [];
  for (const a of [...recentArtists.slice(0, 3), ...longTermArtists.slice(0, 5)]) {
    if (a.mbid && !familiarArtistIds.includes(a.mbid)) {
      familiarArtistIds.push(a.mbid);
    }
    if (familiarArtistIds.length >= 6) break;
  }

  const { weights7d, weightsLong, frequentGenrePairs, snapshot } = buildGenreProfile(
    recentArtists,
    longTermArtists
  );

  return {
    userId,
    label: `Spotify (${displayName})`,
    plays7dCount,
    sparse7dFallback,
    recentArtists,
    longTermArtists,
    familiarArtistIds,
    knownArtistNames: Array.from(knownArtistNames),
    excludedAlbumIds,
    excludedAlbumKeys,
    weights7d,
    weightsLong,
    frequentGenrePairs,
    profileSnapshot: snapshot,
    excludedSampleTitles,
  };
}

export function scoreGenreFusion(
  albumGenres: string[],
  weights7d: Record<string, number>,
  weightsLong: Record<string, number>,
  frequentPairs: [string, string][]
): { score: number; matchedGenres: string[]; isFusion: boolean; note: string } {
  const normalized = Array.from(new Set(albumGenres.map((g) => g.toLowerCase().trim()).filter(Boolean)));
  if (normalized.length === 0) {
    return {
      score: 18,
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
        partial.push(w * 0.55);
      }
    }
    return partial.length > 0 ? [Math.max(...partial)] : [];
  };

  const m7d = collect(weights7d).sort((a, b) => b - a);
  const mLong = collect(weightsLong).sort((a, b) => b - a);

  let s7d = m7d.length > 0 ? 21 * Math.min(1, m7d.slice(0, 2).reduce((a, b) => a + b, 0) / 1.35) : 0;
  let sLong = mLong.length > 0 ? 14 * Math.min(1, mLong.slice(0, 2).reduce((a, b) => a + b, 0) / 1.35) : 0;

  const set = new Set(normalized);
  const fusionMatch = frequentPairs.some(([a, b]) => set.has(a) && set.has(b));
  const matched = normalized.filter((g) => g in weights7d || g in weightsLong);
  const isFusion = fusionMatch || matched.length >= 2;
  if (isFusion) {
    s7d = Math.min(21, s7d + 2.5);
    sLong = Math.min(14, sLong + 1.5);
  }

  const score = Math.min(35, Math.round(s7d + sLong));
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
  if (year === null) return { score: 12, note: 'Ano de lançamento não informado.' };
  const age = Math.max(0, currentYear - year);
  if (age <= 5) return { score: 20, note: `Lançamento recente (${year}) dentro da janela de até 5 anos.` };
  if (age <= 10) return { score: 18, note: `Lançamento contemporâneo (${year}) da última década.` };
  if (age <= 20) return { score: 15, note: `Disco lançado em ${year}, mantendo boa atualidade.` };
  if (age <= 26) return { score: 13, note: `Lançado em ${year}, ponte entre catálogo e contemporâneo.` };
  return { score: 12, note: `Clássico de catálogo (${year}) mantido competitivo pela rubrica.` };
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
    profile.frequentGenrePairs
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
