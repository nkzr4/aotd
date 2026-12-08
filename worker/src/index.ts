import { handleAllowlistRoute } from './allowlist';
import { buildFallbackRecommendation } from './fallback';
import {
  checkGeminiAvailability,
  curateWithGemini,
  GeminiUnavailableError,
  proposeAcclaimedAlbumsWithGemini,
  validateAndAssembleGeminiResult,
} from './gemini';
import {
  collectOAuthProfile,
  fetchFamiliarUnheardAlbums,
  fetchOtherAlbumsByArtist,
  fetchSpotifyIdentity,
  lookupProposedAlbumsOnSpotify,
  normalizeKey,
  normalizeText,
  resolveLocalDateIso,
  SpotifyAuthHttpError,
  UNIVERSAL_ACCLAIMED_SEEDS,
} from './spotify';
import { DailyRecommendation, Env, RecentPlayEntry, RecommendRequest, SpotifyFinalist } from './types';

const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQ = 36;
const POLL_RATE_MAX_REQ = 120;
const MAX_HISTORY_ITEMS = 120;
const ALLOWED_COVER_HOSTS = new Set([
  'i.scdn.co',
  'mosaic.scdn.co',
  'image-cdn-ak.spotifycdn.com',
  'image-cdn-fa.spotifycdn.com',
]);
const ipHits = new Map<string, number[]>();
const pollIpHits = new Map<string, number[]>();
const dailyCacheByAccount = new Map<string, DailyRecommendation>();
const memoryHistoryByAccount = new Map<string, DailyRecommendation[]>();
const memoryRecentPlaysByAccount = new Map<string, RecentPlayEntry[]>();

export function getCachedDailyRecommendation(
  userId: string,
  dateIso: string
): DailyRecommendation | null {
  return dailyCacheByAccount.get(`${userId}::${dateIso}`) ?? null;
}

export function setCachedDailyRecommendation(
  userId: string,
  dateIso: string,
  rec: DailyRecommendation
): void {
  dailyCacheByAccount.set(`${userId}::${dateIso}`, rec);
}

export function isDailyQuotaUsed(userId: string, dateIso: string): boolean {
  return dailyCacheByAccount.has(`${userId}::${dateIso}`);
}

export function resetDailyQuotaForTests(): void {
  dailyCacheByAccount.clear();
  memoryHistoryByAccount.clear();
  memoryRecentPlaysByAccount.clear();
}

async function loadUserRecentPlays(env: Env, userId: string): Promise<RecentPlayEntry[]> {
  if (env.AOTD_STORE) {
    try {
      const parsed = await env.AOTD_STORE.get<RecentPlayEntry[]>(
        `recent_plays:${userId}`,
        'json'
      );
      if (Array.isArray(parsed)) {
        memoryRecentPlaysByAccount.set(userId, parsed);
        return parsed;
      }
    } catch {
      // fallback to memory map
    }
  }
  return memoryRecentPlaysByAccount.get(userId) ?? [];
}

async function saveUserRecentPlays(
  env: Env,
  userId: string,
  plays: RecentPlayEntry[]
): Promise<void> {
  memoryRecentPlaysByAccount.set(userId, plays);
  if (env.AOTD_STORE) {
    try {
      await env.AOTD_STORE.put(`recent_plays:${userId}`, JSON.stringify(plays));
    } catch {
      // ignore KV write errors
    }
  }
}

function sortHistoryNewestFirst(items: DailyRecommendation[]): DailyRecommendation[] {
  return [...items]
    .filter((item) => item && item.id && item.mainAlbum)
    .sort((a, b) => (b.generatedAt ?? '').localeCompare(a.generatedAt ?? ''))
    .slice(0, MAX_HISTORY_ITEMS);
}

async function loadUserHistory(env: Env, userId: string): Promise<DailyRecommendation[]> {
  if (env.AOTD_STORE) {
    try {
      const parsed = await env.AOTD_STORE.get<DailyRecommendation[]>(`history:${userId}`, 'json');
      if (Array.isArray(parsed)) {
        const sorted = sortHistoryNewestFirst(parsed);
        memoryHistoryByAccount.set(userId, sorted);
        return sorted;
      }
    } catch {
      // fallback to memory map
    }
  }
  return sortHistoryNewestFirst(memoryHistoryByAccount.get(userId) ?? []);
}

async function saveUserHistory(
  env: Env,
  userId: string,
  items: DailyRecommendation[]
): Promise<DailyRecommendation[]> {
  const sorted = sortHistoryNewestFirst(items);
  memoryHistoryByAccount.set(userId, sorted);
  if (env.AOTD_STORE) {
    try {
      await env.AOTD_STORE.put(`history:${userId}`, JSON.stringify(sorted));
    } catch {
      // ignore KV write errors so user response still succeeds
    }
  }
  return sorted;
}

async function upsertUserHistoryItem(
  env: Env,
  userId: string,
  rec: DailyRecommendation
): Promise<DailyRecommendation[]> {
  const existing = await loadUserHistory(env, userId);
  const filtered = existing.filter((item) => item.id !== rec.id);
  return saveUserHistory(env, userId, [rec, ...filtered]);
}

async function loadDailyCache(
  env: Env,
  userId: string,
  dateIso: string
): Promise<DailyRecommendation | null> {
  const mem = getCachedDailyRecommendation(userId, dateIso);
  if (mem) return mem;

  if (env.AOTD_STORE) {
    try {
      const stored = await env.AOTD_STORE.get<DailyRecommendation>(
        `daily:${userId}:${dateIso}`,
        'json'
      );
      if (stored && stored.id && stored.mainAlbum) {
        setCachedDailyRecommendation(userId, dateIso, stored);
        return stored;
      }
    } catch {
      // ignore KV read failure
    }
  }
  return null;
}

async function saveDailyCache(
  env: Env,
  userId: string,
  dateIso: string,
  rec: DailyRecommendation
): Promise<void> {
  setCachedDailyRecommendation(userId, dateIso, rec);
  if (env.AOTD_STORE) {
    try {
      await env.AOTD_STORE.put(`daily:${userId}:${dateIso}`, JSON.stringify(rec), {
        expirationTtl: 172_800,
      });
    } catch {
      // ignore KV write errors
    }
  }
}

function isRateLimited(ip: string, isReadOnlyPoll = false): boolean {
  const now = Date.now();
  const bucket = isReadOnlyPoll ? pollIpHits : ipHits;
  const maxReq = isReadOnlyPoll ? POLL_RATE_MAX_REQ : RATE_MAX_REQ;
  const hits = (bucket.get(ip) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS);
  if (hits.length >= maxReq) {
    bucket.set(ip, hits);
    return true;
  }
  hits.push(now);
  bucket.set(ip, hits);
  return false;
}

function parseAllowedOrigins(env: Env): string[] | null {
  const allowedRaw = (env.ALLOWED_ORIGINS ?? '*').trim();
  if (!allowedRaw || allowedRaw === '*') return null;
  const list = allowedRaw.split(',').map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? list : null;
}

export function isOriginAllowed(request: Request, env: Env): boolean {
  const allowedList = parseAllowedOrigins(env);
  if (!allowedList) return true;
  const origin = request.headers.get('Origin');
  if (!origin) return true;
  return allowedList.includes(origin);
}

export function buildCorsHeaders(request: Request, env: Env): Record<string, string> {
  const origin = request.headers.get('Origin') ?? '*';
  const allowedList = parseAllowedOrigins(env);
  let allowOrigin = '*';
  if (allowedList) {
    allowOrigin = allowedList.includes(origin) ? origin : allowedList[0];
  }
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
  };
}

function extractBearerToken(request: Request): string | null {
  const auth = request.headers.get('Authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match?.[1]?.trim() || null;
}

function parseTzOffsetMinutes(raw: unknown): number {
  if (raw === null || raw === undefined || raw === '') return 0;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-840, Math.min(720, Math.trunc(n)));
}

function jsonResponse(
  body: unknown,
  status: number,
  corsHeaders: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders,
    },
  });
}

export async function handleRequest(
  request: Request,
  env: Env,
  ctx?: ExecutionContext
): Promise<Response> {
  const cors = buildCorsHeaders(request, env);

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: cors });
  }

  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method === 'GET' && path === '/api/health') {
    return jsonResponse(
      {
        ok: true,
        geminiConfigured: Boolean(env.GEMINI_API_KEY),
      },
      200,
      cors
    );
  }

  if (request.method === 'GET' && path === '/api/status') {
    const status = await checkGeminiAvailability(env);
    return jsonResponse(status, 200, cors);
  }

  if (request.method === 'GET' && path === '/api/cover') {
    const rawCoverUrl = url.searchParams.get('url')?.trim();
    if (!rawCoverUrl) {
      return jsonResponse({ error: 'Parâmetro url ausente.' }, 400, cors);
    }
    let parsedCoverUrl: URL;
    try {
      parsedCoverUrl = new URL(rawCoverUrl);
    } catch {
      return jsonResponse({ error: 'URL de capa inválida.' }, 400, cors);
    }
    if (
      parsedCoverUrl.protocol !== 'https:' ||
      !ALLOWED_COVER_HOSTS.has(parsedCoverUrl.hostname)
    ) {
      return jsonResponse({ error: 'Host de capa não permitido.' }, 400, cors);
    }

    try {
      const upstream = await fetch(parsedCoverUrl.toString(), {
        signal: AbortSignal.timeout(8000),
      });
      const contentType = upstream.headers.get('Content-Type') ?? '';
      if (!upstream.ok || !contentType.toLowerCase().startsWith('image/')) {
        return jsonResponse({ error: 'Capa indisponível no momento.' }, 502, cors);
      }
      const bytes = await upstream.arrayBuffer();
      return new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Cache-Control': 'public, max-age=86400',
          ...cors,
        },
      });
    } catch {
      return jsonResponse({ error: 'Falha ao carregar capa do Spotify.' }, 502, cors);
    }
  }

  const clientIp = request.headers.get('CF-Connecting-IP') ?? 'local';

  if (path.startsWith('/api/allowlist/daemon/')) {
    const allowlistRes = await handleAllowlistRoute(
      request,
      env,
      cors,
      clientIp,
      isOriginAllowed(request, env),
      ctx
    );
    if (allowlistRes) return allowlistRes;
  }

  const isAllowlistReadPoll =
    request.method === 'GET' &&
    (path === '/api/allowlist/status' || path.startsWith('/api/allowlist/ticket/'));

  if (isRateLimited(clientIp, isAllowlistReadPoll)) {
    return jsonResponse(
      { error: 'Muitas requisições em sequência. Aguarde alguns segundos.' },
      429,
      cors
    );
  }

  if (path.startsWith('/api/allowlist/')) {
    const allowlistRes = await handleAllowlistRoute(
      request,
      env,
      cors,
      clientIp,
      isOriginAllowed(request, env),
      ctx
    );
    if (allowlistRes) return allowlistRes;
  }

  if (request.method === 'GET' && path === '/api/history') {
    if (!isOriginAllowed(request, env)) {
      return jsonResponse({ error: 'Origem não autorizada.' }, 403, cors);
    }
    const token = extractBearerToken(request);
    if (!token) {
      return jsonResponse({ error: 'Token OAuth do Spotify ausente.' }, 401, cors);
    }
    try {
      const identity = await fetchSpotifyIdentity(token);
      const tzOffsetMinutes = parseTzOffsetMinutes(url.searchParams.get('tzOffset'));
      const todayIso = resolveLocalDateIso(new Date(), tzOffsetMinutes);
      const [history, cachedToday] = await Promise.all([
        loadUserHistory(env, identity.userId),
        loadDailyCache(env, identity.userId, todayIso),
      ]);
      const todayInHistory = history.find((item) => item.date === todayIso) ?? null;
      return jsonResponse(
        {
          userId: identity.userId,
          displayName: identity.displayName,
          history,
          todayCached: todayInHistory ?? cachedToday,
        },
        200,
        cors
      );
    } catch (err) {
      if (err instanceof SpotifyAuthHttpError) {
        return jsonResponse({ code: err.code, error: err.message }, err.status, cors);
      }
      return jsonResponse(
        { error: err instanceof Error ? err.message : 'Falha ao carregar histórico.' },
        500,
        cors
      );
    }
  }

  if (request.method === 'DELETE' && path.startsWith('/api/history/')) {
    if (!isOriginAllowed(request, env)) {
      return jsonResponse({ error: 'Origem não autorizada.' }, 403, cors);
    }
    const token = extractBearerToken(request);
    if (!token) {
      return jsonResponse({ error: 'Token OAuth do Spotify ausente.' }, 401, cors);
    }
    const rawId = path.slice('/api/history/'.length);
    const id = decodeURIComponent(rawId).trim();
    if (!id) {
      return jsonResponse({ error: 'ID do histórico inválido.' }, 400, cors);
    }

    try {
      const identity = await fetchSpotifyIdentity(token);
      const tzOffsetMinutes = parseTzOffsetMinutes(url.searchParams.get('tzOffset'));
      const todayIso = resolveLocalDateIso(new Date(), tzOffsetMinutes);
      const existing = await loadUserHistory(env, identity.userId);
      const target = existing.find((item) => item.id === id);

      if (target && target.date === todayIso) {
        await saveDailyCache(env, identity.userId, todayIso, target);
      }

      const updated = await saveUserHistory(
        env,
        identity.userId,
        existing.filter((item) => item.id !== id)
      );
      return jsonResponse({ history: updated }, 200, cors);
    } catch (err) {
      if (err instanceof SpotifyAuthHttpError) {
        return jsonResponse({ code: err.code, error: err.message }, err.status, cors);
      }
      return jsonResponse(
        { error: err instanceof Error ? err.message : 'Falha ao excluir item do histórico.' },
        500,
        cors
      );
    }
  }

  if (request.method === 'POST' && path === '/api/recommend') {
    if (!isOriginAllowed(request, env)) {
      return jsonResponse({ error: 'Origem não autorizada.' }, 403, cors);
    }
    let payload: RecommendRequest;
    try {
      payload = (await request.json()) as RecommendRequest;
    } catch {
      return jsonResponse({ error: 'Corpo JSON inválido.' }, 400, cors);
    }

    if (!payload.spotifyAccessToken) {
      return jsonResponse(
        { error: 'Conecte sua conta do Spotify via OAuth antes de solicitar uma sugestão.' },
        401,
        cors
      );
    }

    try {
      const identity = await fetchSpotifyIdentity(payload.spotifyAccessToken);
      const tzOffsetMinutes = parseTzOffsetMinutes(payload.tzOffsetMinutes);
      const todayIso = resolveLocalDateIso(new Date(), tzOffsetMinutes);
      const cachedToday = await loadDailyCache(env, identity.userId, todayIso);
      if (cachedToday) {
        await upsertUserHistoryItem(env, identity.userId, cachedToday);
        return jsonResponse(cachedToday, 200, cors);
      }

      const [cloudHistory, cachedRecentPlays] = await Promise.all([
        loadUserHistory(env, identity.userId),
        loadUserRecentPlays(env, identity.userId),
      ]);
      const mergedExcludedIds = new Set<string>(payload.excludedAlbumIds ?? []);
      const mergedExcludedKeys = new Set<string>(payload.excludedAlbumKeys ?? []);
      for (const item of cloudHistory) {
        if (item.mainAlbum.spotifyAlbumId) mergedExcludedIds.add(item.mainAlbum.spotifyAlbumId);
        mergedExcludedKeys.add(normalizeKey(item.mainAlbum.artists[0] ?? '', item.mainAlbum.title));
        for (const alt of item.alternatives) {
          if (alt.spotifyAlbumId) mergedExcludedIds.add(alt.spotifyAlbumId);
          mergedExcludedKeys.add(normalizeKey(alt.artists[0] ?? '', alt.title));
        }
      }

      const oauthProfile = await collectOAuthProfile(
        payload.spotifyAccessToken,
        Array.from(mergedExcludedIds),
        Array.from(mergedExcludedKeys),
        identity,
        cachedRecentPlays,
        tzOffsetMinutes
      );
      await saveUserRecentPlays(env, identity.userId, oauthProfile.mergedRecentPlays);

      // Run Stage A (Gemini acclaimed proposals) & familiar unheard albums in parallel
      const [geminiStageA, familiarAlbums] = await Promise.all([
        proposeAcclaimedAlbumsWithGemini(env, oauthProfile),
        fetchFamiliarUnheardAlbums(oauthProfile, payload.spotifyAccessToken),
      ]);

      // Enrich snapshot genres if Spotify omitted genres on some artists
      if (oauthProfile.profileSnapshot.top7dGenres.length === 0 && geminiStageA.inferred7dGenres.length > 0) {
        oauthProfile.profileSnapshot.top7dGenres = geminiStageA.inferred7dGenres.slice(0, 6);
      }
      if (
        oauthProfile.profileSnapshot.topLongTermGenres.length === 0 &&
        geminiStageA.inferredLongGenres.length > 0
      ) {
        oauthProfile.profileSnapshot.topLongTermGenres = geminiStageA.inferredLongGenres.slice(0, 6);
      }

      const tier1Lookup = await lookupProposedAlbumsOnSpotify(
        geminiStageA.proposals,
        oauthProfile,
        payload.spotifyAccessToken
      );

      const unheardPool: SpotifyFinalist[] = [];
      const heardBackupPool: SpotifyFinalist[] = [];
      const seenIds = new Set<string>();
      const seenUnheardArtists = new Set<string>();
      const seenAnyArtists = new Set<string>();

      const pushCandidates = (
        unheardList: SpotifyFinalist[],
        heardList: SpotifyFinalist[]
      ) => {
        for (const item of unheardList) {
          const artKey = normalizeText(item.artists[0] ?? item.title);
          if (seenIds.has(item.albumId) || seenUnheardArtists.has(artKey)) continue;
          seenIds.add(item.albumId);
          seenUnheardArtists.add(artKey);
          seenAnyArtists.add(artKey);
          unheardPool.push(item);
        }
        for (const item of heardList) {
          const artKey = normalizeText(item.artists[0] ?? item.title);
          if (seenIds.has(item.albumId) || seenAnyArtists.has(artKey)) continue;
          seenIds.add(item.albumId);
          seenAnyArtists.add(artKey);
          heardBackupPool.push(item);
        }
      };

      pushCandidates([...tier1Lookup.unheard, ...familiarAlbums], tier1Lookup.heardBackups);

      // Tier 2: Deep-cut Gemini rescue if fewer than 3 distinct unheard finalists were found
      if (unheardPool.length < 3) {
        const extraExcludedTitles = geminiStageA.proposals.map(
          (p) => `${p.artist} - ${p.title}`
        );
        const tier2StageA = await proposeAcclaimedAlbumsWithGemini(env, oauthProfile, {
          deepCutMode: true,
          extraExcludedTitles,
        });
        const tier2Lookup = await lookupProposedAlbumsOnSpotify(
          tier2StageA.proposals,
          oauthProfile,
          payload.spotifyAccessToken
        );
        pushCandidates(tier2Lookup.unheard, tier2Lookup.heardBackups);
      }

      // Tier 3: Universal acclaimed studio seeds rescue so #1 unheard + 2 alternatives are guaranteed
      if (unheardPool.length < 1 || unheardPool.length + heardBackupPool.length < 3) {
        const tier3Lookup = await lookupProposedAlbumsOnSpotify(
          UNIVERSAL_ACCLAIMED_SEEDS,
          oauthProfile,
          payload.spotifyAccessToken
        );
        pushCandidates(tier3Lookup.unheard, tier3Lookup.heardBackups);
      }

      // Build final finalists: prioritize unheardPool strictly, append heardBackupPool only when < 3 unheard
      const finalists: SpotifyFinalist[] = unheardPool.slice(0, 14);
      if (finalists.length < 3) {
        const finalistArtists = new Set(
          finalists.map((f) => normalizeText(f.artists[0] ?? f.title))
        );
        for (const backup of heardBackupPool) {
          const artKey = normalizeText(backup.artists[0] ?? backup.title);
          if (finalistArtists.has(artKey)) continue;
          finalistArtists.add(artKey);
          finalists.push(backup);
          if (finalists.length >= 6) break;
        }
      }

      if (finalists.length === 0) {
        return jsonResponse(
          {
            error:
              'Não encontramos candidatos suficientes no Spotify para o seu perfil agora. Tente novamente em instantes.',
          },
          422,
          cors
        );
      }

      const geminiStageB = await curateWithGemini(env, oauthProfile, finalists);
      const hasUnheard = finalists.some((f) => f.isUnheard);
      const preferredDefaultMain = finalists.find((f) => f.isUnheard) ?? finalists[0];
      const geminiMain =
        geminiStageB &&
        finalists.find(
          (f) => f.albumId === geminiStageB.main_album_id && (!hasUnheard || f.isUnheard)
        );
      const chosenMain = geminiMain ?? preferredDefaultMain;

      const otherAlbums = await fetchOtherAlbumsByArtist(
        chosenMain.primaryArtistId,
        chosenMain.albumId,
        chosenMain.title,
        payload.spotifyAccessToken
      );

      const curated = geminiStageB
        ? validateAndAssembleGeminiResult(geminiStageB, finalists, {
            spotifyUserId: oauthProfile.userId,
            profileSnapshot: oauthProfile.profileSnapshot,
            profileSource: 'spotify_oauth',
            profileLabel: oauthProfile.label,
            otherAlbums,
            dateIso: todayIso,
          })
        : null;

      const finalRec =
        curated ??
        buildFallbackRecommendation(finalists, {
          spotifyUserId: oauthProfile.userId,
          profileSnapshot: oauthProfile.profileSnapshot,
          profileSource: 'spotify_oauth',
          profileLabel: oauthProfile.label,
          otherAlbums,
          dateIso: todayIso,
        });

      await saveDailyCache(env, oauthProfile.userId, finalRec.date, finalRec);
      await upsertUserHistoryItem(env, oauthProfile.userId, finalRec);
      return jsonResponse(finalRec, 200, cors);
    } catch (err) {
      if (err instanceof SpotifyAuthHttpError) {
        return jsonResponse({ code: err.code, error: err.message }, err.status, cors);
      }
      if (err instanceof GeminiUnavailableError) {
        return jsonResponse(
          {
            code: 'GEMINI_UNAVAILABLE',
            error: err.message,
          },
          503,
          cors
        );
      }
      return jsonResponse(
        { error: err instanceof Error ? err.message : 'Falha ao gerar recomendação.' },
        500,
        cors
      );
    }
  }

  return jsonResponse({ error: 'Rota não encontrada.' }, 404, cors);
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleRequest(request, env, ctx);
  },
};
