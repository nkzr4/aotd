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
  normalizeText,
  SpotifyAuthHttpError,
} from './spotify';
import { DailyRecommendation, Env, RecommendRequest, SpotifyFinalist } from './types';

const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQ = 24;
const ALLOWED_COVER_HOSTS = new Set([
  'i.scdn.co',
  'mosaic.scdn.co',
  'image-cdn-ak.spotifycdn.com',
  'image-cdn-fa.spotifycdn.com',
]);
const ipHits = new Map<string, number[]>();
const dailyCacheByAccount = new Map<string, DailyRecommendation>();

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
}

function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const hits = (ipHits.get(ip) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS);
  if (hits.length >= RATE_MAX_REQ) {
    ipHits.set(ip, hits);
    return true;
  }
  hits.push(now);
  ipHits.set(ip, hits);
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
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
  };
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

export async function handleRequest(request: Request, env: Env): Promise<Response> {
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
  if (isRateLimited(clientIp)) {
    return jsonResponse(
      { error: 'Muitas requisições em sequência. Aguarde alguns segundos.' },
      429,
      cors
    );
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
      const todayIso = new Date().toISOString().slice(0, 10);
      const cachedToday = getCachedDailyRecommendation(identity.userId, todayIso);
      if (cachedToday) {
        return jsonResponse(cachedToday, 200, cors);
      }

      const oauthProfile = await collectOAuthProfile(
        payload.spotifyAccessToken,
        payload.excludedAlbumIds ?? [],
        payload.excludedAlbumKeys ?? [],
        identity
      );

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

      const proposedVerified = await lookupProposedAlbumsOnSpotify(
        geminiStageA.proposals,
        oauthProfile,
        payload.spotifyAccessToken
      );

      // Merge proposed verified discoveries + familiar unheard albums, deduplicated by albumId & primary artist
      const finalists: SpotifyFinalist[] = [];
      const seenIds = new Set<string>();
      const seenArtists = new Set<string>();

      for (const item of [...proposedVerified, ...familiarAlbums]) {
        const artKey = normalizeText(item.artists[0] ?? item.title);
        if (seenIds.has(item.albumId) || seenArtists.has(artKey)) continue;
        seenIds.add(item.albumId);
        seenArtists.add(artKey);
        finalists.push(item);
        if (finalists.length >= 14) break;
      }

      if (finalists.length < 3) {
        return jsonResponse(
          {
            error:
              'Não encontramos candidatos inéditos suficientes no Spotify para o seu perfil agora. Tente novamente em instantes.',
          },
          422,
          cors
        );
      }

      const geminiStageB = await curateWithGemini(env, oauthProfile, finalists);
      const chosenMainId =
        geminiStageB && finalists.some((f) => f.albumId === geminiStageB.main_album_id)
          ? geminiStageB.main_album_id
          : finalists[0].albumId;
      const chosenMain = finalists.find((f) => f.albumId === chosenMainId) ?? finalists[0];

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
        });

      setCachedDailyRecommendation(oauthProfile.userId, finalRec.date, finalRec);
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
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
};
