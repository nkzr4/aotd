import {
  DailyRecommendation,
  Env,
  GeminiAlbumProposal,
  OAuthProfileData,
  OtherAlbumItem,
  ProfileSnapshot,
  ProfileSource,
  SpotifyFinalist,
} from './types';

interface GeminiProposalsJson {
  proposals?: GeminiAlbumProposal[];
  inferred_7d_genres?: string[];
  inferred_long_term_genres?: string[];
}

interface GeminiCurationJson {
  top_7d_genres?: string[];
  top_long_term_genres?: string[];
  main_album_id: string;
  main_genres?: string[];
  genre_fusion_affinity?: number;
  genre_fusion_note: string;
  critical_acclaim: number;
  critical_note: string;
  critical_sources: string;
  contemporaneity?: number;
  contemporaneity_note: string;
  novelty?: number;
  novelty_note: string;
  album_briefing: string;
  artist_briefing: string;
  profile_connection: string;
  alternatives: Array<{
    album_id: string;
    genres?: string[];
    genre_fusion_affinity?: number;
    critical_acclaim: number;
    contemporaneity?: number;
    novelty?: number;
    critical_sources: string;
    rationale: string;
    mini_briefing: string;
  }>;
}

export class GeminiUnavailableError extends Error {
  status: number;
  reason: string;
  constructor(message = 'Gemini API temporariamente indisponível.', status = 503, reason = 'unavailable') {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

export interface GeminiAvailabilityResult {
  available: boolean;
  reason?: string;
}

export type GeminiTaskStage = 'propose' | 'curate';

const HEALTHY_CACHE_TTL_MS = 60_000;
const UNHEALTHY_CACHE_TTL_MS = 30_000;
const MODEL_QUOTA_COOLDOWN_MS = 15 * 60_000;
const MODEL_NOT_FOUND_COOLDOWN_MS = 60 * 60_000;
const MODEL_UNAVAILABLE_COOLDOWN_MS = 3 * 60_000;
const PRIMARY_ATTEMPT_TIMEOUT_MS = 12_000;
const FINAL_ATTEMPT_TIMEOUT_MS = 20_000;
const DEFAULT_RETRY_DELAY_MS = 1_200;

let cachedStatus: { result: GeminiAvailabilityResult; expiresAt: number } | null = null;
let outageBreaker: { until: number; reason: string } | null = null;
const modelCooldownUntil = new Map<string, number>();
let retryDelayMs = DEFAULT_RETRY_DELAY_MS;

export function setGeminiRetryDelayForTests(ms: number): void {
  retryDelayMs = Math.max(0, ms);
}

export function recordGeminiOutage(httpStatus: number): void {
  const isQuotaOrAuth = httpStatus === 429 || httpStatus === 401 || httpStatus === 403;
  const ttlMs = isQuotaOrAuth ? 5 * 60_000 : 60_000;
  const reason =
    httpStatus === 429
      ? 'quota_exceeded'
      : httpStatus === 401 || httpStatus === 403
        ? 'auth_error'
        : `http_${httpStatus || 'network'}`;
  const until = Date.now() + ttlMs;
  outageBreaker = { until, reason };
  cachedStatus = {
    result: { available: false, reason },
    expiresAt: Math.min(until, Date.now() + UNHEALTHY_CACHE_TTL_MS),
  };
}

export function resetGeminiStatusForTests(): void {
  cachedStatus = null;
  outageBreaker = null;
  modelCooldownUntil.clear();
  retryDelayMs = DEFAULT_RETRY_DELAY_MS;
}

export function getModelsToTry(env: Env, stage: GeminiTaskStage = 'curate'): string[] {
  const base =
    stage === 'propose'
      ? [
          env.GEMINI_PROPOSE_MODEL?.trim() || 'gemini-3.5-flash-lite',
          'gemini-3.5-flash-lite',
          'gemini-flash-lite-latest',
          'gemini-3.6-flash',
          'gemini-3.8-flash',
        ]
      : [
          env.GEMINI_CURATE_MODEL?.trim() || env.GEMINI_MODEL?.trim() || 'gemini-3.8-flash',
          'gemini-3.8-flash',
          'gemini-3.6-flash',
          'gemini-3.5-flash-lite',
          'gemini-flash-lite-latest',
        ];

  const unique = Array.from(new Set(base.filter(Boolean)));
  const now = Date.now();
  const ready = unique.filter((model) => (modelCooldownUntil.get(model) ?? 0) <= now);
  const cooling = unique.filter((model) => (modelCooldownUntil.get(model) ?? 0) > now);
  return [...ready, ...cooling];
}

/**
 * Probes Google AI Studio using countTokens (0 generation tokens consumed) and an
 * in-memory circuit breaker + TTL cache so availability checks stay fast and free.
 */
export async function checkGeminiAvailability(env: Env): Promise<GeminiAvailabilityResult> {
  if (!env.GEMINI_API_KEY) {
    return { available: false, reason: 'missing_key' };
  }

  const now = Date.now();
  if (outageBreaker && now < outageBreaker.until) {
    return { available: false, reason: outageBreaker.reason };
  }
  if (cachedStatus && now < cachedStatus.expiresAt) {
    return cachedStatus.result;
  }

  const probeModels = Array.from(
    new Set([
      env.GEMINI_PROPOSE_MODEL?.trim() || 'gemini-3.5-flash-lite',
      'gemini-3.5-flash-lite',
      env.GEMINI_CURATE_MODEL?.trim() || env.GEMINI_MODEL?.trim() || 'gemini-3.8-flash',
      'gemini-3.6-flash',
      'gemini-flash-lite-latest',
    ])
  );
  let lastReason = 'network_error';

  for (const model of probeModels) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}:countTokens?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: 'ping' }] }] }),
        signal: AbortSignal.timeout(4000),
      });

      if (res.ok) {
        outageBreaker = null;
        const okResult: GeminiAvailabilityResult = { available: true };
        cachedStatus = { result: okResult, expiresAt: Date.now() + HEALTHY_CACHE_TTL_MS };
        return okResult;
      }

      lastReason =
        res.status === 429
          ? 'quota_exceeded'
          : res.status === 401 || res.status === 403
            ? 'auth_error'
            : `http_${res.status}`;
      if (res.status === 401 || res.status === 403) {
        break;
      }
    } catch {
      lastReason = 'network_error';
    }
  }

  const failResult: GeminiAvailabilityResult = { available: false, reason: lastReason };
  cachedStatus = { result: failResult, expiresAt: Date.now() + UNHEALTHY_CACHE_TTL_MS };
  return failResult;
}

async function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function callGeminiJson<T>(
  env: Env,
  prompt: string,
  temperature = 0.65,
  stage: GeminiTaskStage = 'curate'
): Promise<T | null> {
  if (!env.GEMINI_API_KEY) return null;

  const apiKey = env.GEMINI_API_KEY;
  const modelsToTry = getModelsToTry(env, stage);
  let lastHttpStatus = 0;
  let hadValidHttpResponse = false;
  const transient5xxModels: string[] = [];

  const tryModel = async (
    model: string,
    timeoutMs: number,
    collectForRetry: boolean
  ): Promise<T | null> => {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}:generateContent?key=${encodeURIComponent(apiKey)}`;

    let gotOkResponse = false;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: {
            responseMimeType: 'application/json',
            temperature,
          },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!res.ok) {
        lastHttpStatus = res.status;
        if (res.status === 429) {
          modelCooldownUntil.set(model, Date.now() + MODEL_QUOTA_COOLDOWN_MS);
        } else if (res.status === 404) {
          modelCooldownUntil.set(model, Date.now() + MODEL_NOT_FOUND_COOLDOWN_MS);
        } else if (res.status >= 500) {
          modelCooldownUntil.set(model, Date.now() + MODEL_UNAVAILABLE_COOLDOWN_MS);
          if (collectForRetry) {
            transient5xxModels.push(model);
          }
        }
        const errText = await res.text().catch(() => '');
        console.error(`[gemini] model=${model} HTTP ${res.status}: ${errText.slice(0, 240)}`);
        return null;
      }

      gotOkResponse = true;
      modelCooldownUntil.delete(model);
      hadValidHttpResponse = true;
      const body = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const rawText = body.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!rawText) {
        console.error(`[gemini] model=${model} returned empty content`);
        return null;
      }
      return JSON.parse(rawText) as T;
    } catch (err) {
      if (!gotOkResponse) {
        modelCooldownUntil.set(model, Date.now() + MODEL_UNAVAILABLE_COOLDOWN_MS);
      }
      console.error(`[gemini] model=${model} parse/network error:`, err);
      return null;
    }
  };

  for (let i = 0; i < modelsToTry.length; i += 1) {
    const model = modelsToTry[i];
    const isLast = i === modelsToTry.length - 1;
    const result = await tryModel(
      model,
      isLast ? FINAL_ATTEMPT_TIMEOUT_MS : PRIMARY_ATTEMPT_TIMEOUT_MS,
      true
    );
    if (result !== null) return result;
  }

  // One quick retry pass for fast transient 503/5xx spikes (preferring lite models)
  if (!hadValidHttpResponse && transient5xxModels.length > 0) {
    const retryCandidates = [...transient5xxModels]
      .sort((a, b) => Number(b.includes('lite')) - Number(a.includes('lite')))
      .slice(0, 2);
    await sleepMs(retryDelayMs);
    for (let i = 0; i < retryCandidates.length; i += 1) {
      const model = retryCandidates[i];
      const isLast = i === retryCandidates.length - 1;
      const result = await tryModel(
        model,
        isLast ? FINAL_ATTEMPT_TIMEOUT_MS : PRIMARY_ATTEMPT_TIMEOUT_MS,
        false
      );
      if (result !== null) return result;
    }
  }

  if (!hadValidHttpResponse) {
    recordGeminiOutage(lastHttpStatus);
    throw new GeminiUnavailableError(
      'O serviço está temporariamente indisponível. Tente novamente mais tarde.',
      503,
      outageBreaker?.reason ?? 'unavailable'
    );
  }

  return null;
}

export async function proposeAcclaimedAlbumsWithGemini(
  env: Env,
  profile: OAuthProfileData,
  options: { deepCutMode?: boolean; extraExcludedTitles?: string[] } = {}
): Promise<{
  proposals: GeminiAlbumProposal[];
  inferred7dGenres: string[];
  inferredLongGenres: string[];
}> {
  const excludedSample = Array.from(
    new Set([...profile.excludedSampleTitles, ...(options.extraExcludedTitles ?? [])])
  ).slice(0, 60);

  const prompt = [
    'Você é um curador musical especialista do Album of the Day (AOTD).',
    options.deepCutMode
      ? 'O usuário já ouviu os álbuns mais óbvios do estilo. Agora sugira 14 ÁLBUNS DE ESTÚDIO REAIS, MENOS ÓBVIOS (deep cuts, descobertas internacionais, cenas independentes, álbuns cult e lançamentos recentes fora do mainstream imediato) igualmente ACLAMADOS pela crítica/comunidade (Rate Your Music, Album of the Year, Metacritic, Pitchfork, AllMusic) que o usuário NUNCA OUVIU.'
      : 'Analise o perfil real do Spotify abaixo e sugira 14 ÁLBUNS DE ESTÚDIO REAIS, COMPLETOS E ACLAMADOS pela crítica/comunidade (Rate Your Music, Album of the Year, Metacritic, Pitchfork, AllMusic) que o usuário AINDA NÃO OUVIU.',
    '',
    'REGRAS OBRIGATÓRIAS:',
    '1. "Últimos 7 dias" significam os últimos 7 dias ATIVOS de escuta no Spotify (não necessariamente consecutivos). Use `dominant_7d_genres_by_plays` (ordenados por reproduções reais e afinidade fundamentada) como DIRETRIZ PRINCIPAL — ignore faixas isoladas/avulsas que alguém enviou sem recorrência no perfil.',
    '2. Nunca sugira coletâneas (Greatest Hits, Best Of, Anthology), EPs, singles, discos ao vivo (Live at...), trilhas sonoras genéricas, tributos, karaokê ou álbuns genéricos de streaming ("Electronic Jazz Rock", "Lo-fi Study Beats", etc.).',
    '3. Nunca sugira nenhum álbum listado em excluded_albums_sample nem discos óbvios de artistas já muito saturados no perfil — priorize descobertas genuínas de artistas novos (10 a 12 sugestões inéditas) e artistas nunca antes escutados pelo usuário.',
    '4. Equilibre as 14 sugestões assim:',
    '   - ~7 lançamentos contemporâneos aclamados (últimos 5–10 anos) ancorados nos estilos dominantes em `dominant_7d_genres_by_plays`',
    '   - ~4 fusões estilísticas que conectam os gêneros dominantes dos últimos 7 dias ativos (peso 60%) com o histórico de longo prazo (peso 40%)',
    '   - ~3 clássicos essenciais (pré-2000 ou anos 2000) com avaliação crítica altíssima alinhados ao perfil',
    '5. Use nomes EXATOS de artista e título do álbum como aparecem no Spotify.',
    '6. Também preencha inferred_7d_genres e inferred_long_term_genres (5 a 7 estilos em inglês minúsculo cada) com base nos artistas listados.',
    '',
    'Responda EXCLUSIVAMENTE com JSON válido no formato:',
    '{',
    '  "inferred_7d_genres": ["string"],',
    '  "inferred_long_term_genres": ["string"],',
    '  "proposals": [',
    '    { "artist": "string", "title": "string", "year": 2024, "angle": "contemporaneo|fusao|classico" }',
    '  ]',
    '}',
    '',
    'Perfil do usuário:',
    JSON.stringify({
      active_listening_days_count: profile.activeDaysCount,
      dominant_7d_genres_by_plays: profile.dominant7dGenreStats,
      filtered_noise_genres_count: profile.filteredNoiseGenresCount,
      last_7_days_artists: profile.recentArtists.map((a) => ({
        name: a.name,
        plays: a.playCount,
        genres: a.genres,
      })),
      long_term_artists: profile.longTermArtists.map((a) => ({
        name: a.name,
        genres: a.genres,
      })),
      top_7d_genres_spotify: profile.profileSnapshot.top7dGenres,
      top_long_term_genres_spotify: profile.profileSnapshot.topLongTermGenres,
      frequent_genre_pairs: profile.profileSnapshot.frequentGenrePairs,
      excluded_albums_sample: excludedSample,
    }),
  ].join('\n');

  const raw = await callGeminiJson<GeminiProposalsJson>(
    env,
    prompt,
    options.deepCutMode ? 0.9 : 0.75,
    'propose'
  );
  return {
    proposals: Array.isArray(raw?.proposals)
      ? raw.proposals.filter((p) => p && p.artist && p.title).slice(0, 16)
      : [],
    inferred7dGenres: Array.isArray(raw?.inferred_7d_genres)
      ? raw.inferred_7d_genres.map((g) => String(g).toLowerCase().trim()).filter(Boolean)
      : [],
    inferredLongGenres: Array.isArray(raw?.inferred_long_term_genres)
      ? raw.inferred_long_term_genres.map((g) => String(g).toLowerCase().trim()).filter(Boolean)
      : [],
  };
}

function clamp(val: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function validateAndAssembleGeminiResult(
  raw: unknown,
  finalists: SpotifyFinalist[],
  options: {
    spotifyUserId?: string;
    profileSnapshot: ProfileSnapshot;
    profileSource: ProfileSource;
    profileLabel: string;
    otherAlbums: OtherAlbumItem[];
    dateIso?: string;
  }
): DailyRecommendation | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as Partial<GeminiCurationJson>;
  const byId = new Map(finalists.map((f) => [f.albumId, f]));

  const hasUnheardFinalist = finalists.some((f) => f.isUnheard);
  const mainFinalist = data.main_album_id ? byId.get(data.main_album_id) : undefined;
  if (!mainFinalist || (hasUnheardFinalist && !mainFinalist.isUnheard)) return null;

  if (!Array.isArray(data.alternatives) || data.alternatives.length !== 2) return null;
  const altEntries: Array<{
    finalist: SpotifyFinalist;
    item: GeminiCurationJson['alternatives'][number];
  }> = [];

  const usedArtists = new Set<string>([mainFinalist.artists[0]?.toLowerCase() ?? '']);
  for (const altItem of data.alternatives) {
    if (!altItem?.album_id || altItem.album_id === mainFinalist.albumId) return null;
    const finalist = byId.get(altItem.album_id);
    if (!finalist) return null;
    const primaryArtist = finalist.artists[0]?.toLowerCase() ?? '';
    if (usedArtists.has(primaryArtist)) return null;
    usedArtists.add(primaryArtist);
    altEntries.push({ finalist, item: altItem });
  }

  const mainGenreAffinity = clamp(
    data.genre_fusion_affinity,
    0,
    40,
    mainFinalist.prelimScores.genreFusionAffinity
  );
  const mainCrit = clamp(data.critical_acclaim, 0, 30, 15);
  const mainContemp = clamp(
    data.contemporaneity,
    0,
    15,
    mainFinalist.prelimScores.contemporaneity
  );
  const mainNovelty = clamp(data.novelty, 0, 15, mainFinalist.prelimScores.novelty);
  const mainTotal = mainGenreAffinity + mainCrit + mainContemp + mainNovelty;

  const top7dGenres =
    options.profileSnapshot.top7dGenres.length > 0
      ? options.profileSnapshot.top7dGenres
      : (data.top_7d_genres ?? []).map((g) => g.toLowerCase().trim()).filter(Boolean).slice(0, 6);

  const topLongTermGenres =
    options.profileSnapshot.topLongTermGenres.length > 0
      ? options.profileSnapshot.topLongTermGenres
      : (data.top_long_term_genres ?? [])
          .map((g) => g.toLowerCase().trim())
          .filter(Boolean)
          .slice(0, 6);

  const now = new Date();
  const dateStr = options.dateIso ?? now.toISOString().slice(0, 10);

  return {
    id: `aotd-${now.getTime()}`,
    date: dateStr,
    generatedAt: now.toISOString(),
    spotifyUserId: options.spotifyUserId,
    profileSource: options.profileSource,
    profileLabel: options.profileLabel,
    profileSnapshot: {
      top7dGenres,
      topLongTermGenres,
      frequentGenrePairs: options.profileSnapshot.frequentGenrePairs,
      ...(options.profileSnapshot.activeDaysCount !== undefined
        ? { activeDaysCount: options.profileSnapshot.activeDaysCount }
        : {}),
    },
    mainAlbum: {
      albumId: mainFinalist.albumId,
      title: mainFinalist.title,
      artists: mainFinalist.artists,
      genres:
        mainFinalist.genres.length > 0
          ? mainFinalist.genres
          : (data.main_genres ?? []).map((g) => g.toLowerCase().trim()).filter(Boolean).slice(0, 4),
      releaseYear: mainFinalist.releaseYear,
      totalTracks: mainFinalist.totalTracks,
      coverUrl: mainFinalist.coverUrl,
      spotifyUrl: mainFinalist.spotifyUrl,
      spotifyAlbumId: mainFinalist.albumId,
      isNewArtist: mainFinalist.isNewArtist,
      criticalSources:
        String(data.critical_sources ?? '').trim() || 'Recepção crítica & comunidade',
      scores: {
        genreFusionAffinity: mainGenreAffinity,
        genreFusionNote:
          String(data.genre_fusion_note ?? '').trim() || mainFinalist.prelimScores.genreFusionNote,
        criticalAcclaim: mainCrit,
        criticalNote:
          String(data.critical_note ?? '').trim() ||
          'Avaliação calibrada pela recepção crítica e comunitária.',
        contemporaneity: mainContemp,
        contemporaneityNote:
          String(data.contemporaneity_note ?? '').trim() ||
          mainFinalist.prelimScores.contemporaneityNote,
        novelty: mainNovelty,
        noveltyNote:
          String(data.novelty_note ?? '').trim() || mainFinalist.prelimScores.noveltyNote,
        total: mainTotal,
      },
      albumBriefing: String(data.album_briefing ?? '').trim(),
      artistBriefing: String(data.artist_briefing ?? '').trim(),
      profileConnection: String(data.profile_connection ?? '').trim(),
      otherAlbums: options.otherAlbums,
    },
    alternatives: altEntries.map(({ finalist, item }) => {
      const altGenre = clamp(
        item.genre_fusion_affinity,
        0,
        40,
        finalist.prelimScores.genreFusionAffinity
      );
      const altCrit = clamp(item.critical_acclaim, 0, 30, 15);
      const altContemp = clamp(
        item.contemporaneity,
        0,
        15,
        finalist.prelimScores.contemporaneity
      );
      const altNov = clamp(item.novelty, 0, 15, finalist.prelimScores.novelty);
      const altTotal = altGenre + altCrit + altContemp + altNov;

      return {
        albumId: finalist.albumId,
        title: finalist.title,
        artists: finalist.artists,
        genres:
          finalist.genres.length > 0
            ? finalist.genres
            : (item.genres ?? []).map((g) => g.toLowerCase().trim()).filter(Boolean).slice(0, 4),
        releaseYear: finalist.releaseYear,
        coverUrl: finalist.coverUrl,
        spotifyUrl: finalist.spotifyUrl,
        spotifyAlbumId: finalist.albumId,
        isNewArtist: finalist.isNewArtist,
        criticalSources: String(item.critical_sources ?? '').trim() || 'Curadoria editorial',
        scores: { total: altTotal },
        rationale: String(item.rationale ?? '').trim(),
        miniBriefing: String(item.mini_briefing ?? '').trim(),
      };
    }),
  };
}

export async function curateWithGemini(
  env: Env,
  profile: OAuthProfileData,
  finalists: SpotifyFinalist[]
): Promise<GeminiCurationJson | null> {
  if (!env.GEMINI_API_KEY || finalists.length < 3) return null;

  const prompt = [
    'Você é o editor musical do Album of the Day (AOTD) escrevendo em português brasileiro (PT-BR) rico, específico e envolvente (no mesmo nível editorial de resenhas sobre discos como "Endlessness" de Nala Sinephro ou "Souvlaki" do Slowdive).',
    '',
    'MISSÃO:',
    'Avalie os álbuns verificados no Spotify abaixo aplicando a rubrica 0–100 do AOTD e escolha:',
    '- main_album_id (#1 Álbum do Dia): OBRIGATORIAMENTE um álbum com is_unheard: true (estritamente inédito para o usuário), com a maior pontuação combinando afinidade 7d/histórico + aclamação crítica + contemporaneidade + novidade.',
    '- alternatives: exatamente 2 sugestões alternativas de ARTISTAS DISTINTOS do #1 e entre si. Priorize álbuns com is_unheard: true; só use is_unheard: false como último recurso caso não haja finalistas inéditos suficientes de artistas distintos.',
    '',
    'RUBRICA (0–100 pts):',
    '- ATENÇÃO AOS ÚLTIMOS 7 DIAS ATIVOS: "últimos 7 dias" são os últimos 7 dias com atividade real no Spotify (não necessariamente consecutivos). `dominant_7d_genres_by_plays` mostra os estilos realmente mais reproduzidos com afinidade fundamentada (ruídos isolados/avulsos já foram filtrados) — use esses estilos dominantes como DIRETRIZ PRINCIPAL da escolha.',
    '- genre_fusion_affinity (0–40): 60% últimos 7 dias ativos (24 pts) + 40% histórico antigo (16 pts). Dê 35–40 para discos ancorados nos estilos dominantes em `dominant_7d_genres_by_plays` e com fusão direta ou forte conexão com o histórico; álbuns fora dos estilos dominantes não devem passar de ~15 pts na parcela recente.',
    '- critical_acclaim (0–30): 27–30 para discos excepcionalmente aclamados (RYM >= 3.80, Metacritic/AOTY >= 82, Pitchfork >= 8.2/BNM); 22–26 muito bem avaliado; 16–21 sólido. REGRA DE CAUTELA: se você NÃO tiver segurança sobre a recepção crítica de um álbum específico, limite a no máximo 15 pts e não invente notas numéricas específicas.',
    '- contemporaneity (0–15): últimos 5 anos = 15; 6–10 anos = 13–14; 2000–10 anos = 10–12; pré-2000 = 8–10.',
    '- novelty (0–15): is_new_artist true = 12–15 pts; is_new_artist false (artista conhecido, álbum inédito) = 6–10 pts.',
    '',
    'ESTILO EDITORIAL (PT-BR):',
    '- album_briefing: 3 a 4 frases detalhadas sobre sonoridade, instrumentos, produção, conceito e importância na discografia.',
    '- artist_briefing: 2 a 3 frases sobre quem é o artista/banda, origem, trajetória e relevância na cena.',
    '- profile_connection: 2 frases conectando explicitamente os estilos dominantes dos últimos 7 dias ativos com o histórico de longo prazo do usuário (pode citar referências reais do perfil enviado).',
    '- genre_fusion_note, critical_note, contemporaneity_note, novelty_note: explicações curtas e claras de 1 frase para os anéis do breakdown.',
    '- critical_sources: fontes concisas separadas por " · " (ex.: "Pitchfork · Metacritic · RYM" ou notas reais conhecidas sem inventar).',
    '- alternatives[].rationale: 1 frase explicando por que o disco está ali (ex.: clássico pré-2000, álbum inédito de artista querido, fusão).',
    '- alternatives[].mini_briefing: 2 frases ricas sobre sonoridade e contexto do álbum.',
    '- Use APENAS album_id presentes na lista finalists.',
    '',
    'Responda EXCLUSIVAMENTE com JSON válido:',
    '{',
    '  "top_7d_genres": ["string"],',
    '  "top_long_term_genres": ["string"],',
    '  "main_album_id": "string",',
    '  "main_genres": ["string"],',
    '  "genre_fusion_affinity": 0..40,',
    '  "genre_fusion_note": "string",',
    '  "critical_acclaim": 0..30,',
    '  "critical_note": "string",',
    '  "critical_sources": "string",',
    '  "contemporaneity": 0..15,',
    '  "contemporaneity_note": "string",',
    '  "novelty": 0..15,',
    '  "novelty_note": "string",',
    '  "album_briefing": "string",',
    '  "artist_briefing": "string",',
    '  "profile_connection": "string",',
    '  "alternatives": [',
    '    {',
    '      "album_id": "string",',
    '      "genres": ["string"],',
    '      "genre_fusion_affinity": 0..40,',
    '      "critical_acclaim": 0..30,',
    '      "contemporaneity": 0..15,',
    '      "novelty": 0..15,',
    '      "critical_sources": "string",',
    '      "rationale": "string",',
    '      "mini_briefing": "string"',
    '    }',
    '  ]',
    '}',
    '',
    'Dados do perfil e candidatos verificados:',
    JSON.stringify({
      user_profile: {
        active_listening_days_count: profile.activeDaysCount,
        dominant_7d_genres_by_plays: profile.dominant7dGenreStats,
        filtered_noise_genres_count: profile.filteredNoiseGenresCount,
        last_7_days_artists: profile.recentArtists.map((a) => ({
          name: a.name,
          plays: a.playCount,
          genres: a.genres,
        })),
        long_term_artists: profile.longTermArtists.map((a) => ({
          name: a.name,
          genres: a.genres,
        })),
        profile_snapshot: profile.profileSnapshot,
      },
      finalists: finalists.map((f) => ({
        album_id: f.albumId,
        title: f.title,
        artists: f.artists,
        genres: f.genres,
        release_year: f.releaseYear,
        total_tracks: f.totalTracks,
        spotify_popularity: f.popularity,
        is_new_artist: f.isNewArtist,
        is_unheard: f.isUnheard,
        prelim_scores: f.prelimScores,
      })),
    }),
  ].join('\n');

  return callGeminiJson<GeminiCurationJson>(env, prompt, 0.6, 'curate');
}
