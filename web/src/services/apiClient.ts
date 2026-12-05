import {
  AllowlistServiceStatus,
  AllowlistTicketView,
  DailyRecommendation,
  ProfileSource,
} from '../types';
import { getLocalTzOffsetMinutes } from './storage';

const API_BASE = (import.meta.env.VITE_API_BASE_URL ?? '').trim().replace(/\/+$/, '');

export const SERVICE_UNAVAILABLE_MSG =
  'O serviço está temporariamente indisponível. Tente novamente mais tarde.';

export class ApiHttpError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function isWorkerConfigured(): boolean {
  return API_BASE.length > 0;
}

export function getCoverProxyUrl(coverUrl: string): string | null {
  if (!API_BASE || !coverUrl) return null;
  return `${API_BASE}/api/cover?url=${encodeURIComponent(coverUrl)}`;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort();
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timerId = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } catch (err) {
    if (timedOut) {
      throw new Error(
        'A conexão demorou mais do que o esperado. Verifique sua internet e tente novamente.'
      );
    }
    throw err;
  } finally {
    window.clearTimeout(timerId);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

async function safeReadJson<T>(res: Response): Promise<Partial<T>> {
  const text = await res.text().catch(() => '');
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as Partial<T>;
  } catch {
    return {};
  }
}

export interface ServiceStatusResponse {
  available: boolean;
  reason?: string;
}

export async function checkGeminiServiceStatus(): Promise<ServiceStatusResponse> {
  if (!API_BASE) {
    return { available: false, reason: 'not_configured' };
  }
  try {
    const res = await fetchWithTimeout(`${API_BASE}/api/status`, { method: 'GET' }, 5_000);
    if (!res.ok) {
      return { available: false, reason: `http_${res.status}` };
    }
    const body = await safeReadJson<ServiceStatusResponse>(res);
    return {
      available: Boolean(body.available),
      reason: body.reason,
    };
  } catch {
    return { available: false, reason: 'unreachable' };
  }
}

export interface RemoteHistoryResponse {
  userId: string;
  displayName: string;
  history: DailyRecommendation[];
  todayCached: DailyRecommendation | null;
}

export async function fetchRemoteHistory(
  spotifyAccessToken: string
): Promise<RemoteHistoryResponse> {
  if (!API_BASE) {
    throw new Error('VITE_API_BASE_URL não configurado.');
  }
  const tzOffset = getLocalTzOffsetMinutes();
  const res = await fetchWithTimeout(
    `${API_BASE}/api/history?tzOffset=${encodeURIComponent(String(tzOffset))}`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${spotifyAccessToken}`,
      },
    },
    15_000
  );
  const body = await safeReadJson<RemoteHistoryResponse & { error?: string; code?: string }>(res);
  if (!res.ok) {
    throw new ApiHttpError(
      body.error || `Falha ao carregar histórico remoto (HTTP ${res.status}).`,
      res.status,
      body.code
    );
  }
  return {
    userId: body.userId ?? '',
    displayName: body.displayName ?? '',
    history: Array.isArray(body.history) ? body.history : [],
    todayCached: body.todayCached ?? null,
  };
}

export async function deleteRemoteHistoryItem(
  spotifyAccessToken: string,
  id: string
): Promise<DailyRecommendation[]> {
  if (!API_BASE) {
    throw new Error('VITE_API_BASE_URL não configurado.');
  }
  const tzOffset = getLocalTzOffsetMinutes();
  const res = await fetchWithTimeout(
    `${API_BASE}/api/history/${encodeURIComponent(id)}?tzOffset=${encodeURIComponent(String(tzOffset))}`,
    {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${spotifyAccessToken}`,
      },
    },
    15_000
  );
  const body = await safeReadJson<{
    history?: DailyRecommendation[];
    error?: string;
    code?: string;
  }>(res);
  if (!res.ok) {
    throw new ApiHttpError(
      body.error || `Falha ao excluir item do histórico (HTTP ${res.status}).`,
      res.status,
      body.code
    );
  }
  return Array.isArray(body.history) ? body.history : [];
}

export interface ApiRecommendPayload {
  source: ProfileSource;
  spotifyAccessToken: string;
  excludedAlbumIds?: string[];
  excludedAlbumKeys?: string[];
  tzOffsetMinutes?: number;
}

export async function requestRecommendationViaApi(
  payload: ApiRecommendPayload,
  signal?: AbortSignal
): Promise<DailyRecommendation> {
  if (!API_BASE) {
    throw new Error('VITE_API_BASE_URL não configurado.');
  }
  const res = await fetchWithTimeout(
    `${API_BASE}/api/recommend`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...payload,
        tzOffsetMinutes: payload.tzOffsetMinutes ?? getLocalTzOffsetMinutes(),
      }),
    },
    120_000,
    signal
  );
  const body = await safeReadJson<DailyRecommendation & { error?: string; code?: string }>(res);
  if (!res.ok || !body.mainAlbum) {
    throw new ApiHttpError(
      body.error || `Falha no servidor de curadoria (HTTP ${res.status}).`,
      res.status,
      body.code
    );
  }
  return body as DailyRecommendation;
}

export async function fetchAllowlistServiceStatus(): Promise<AllowlistServiceStatus> {
  if (!API_BASE) {
    throw new Error('VITE_API_BASE_URL não configurado.');
  }
  const res = await fetchWithTimeout(
    `${API_BASE}/api/allowlist/status?_t=${Date.now()}`,
    { method: 'GET', cache: 'no-store' },
    6_000
  );
  const body = await safeReadJson<AllowlistServiceStatus & { error?: string; code?: string }>(res);
  if (!res.ok) {
    throw new ApiHttpError(
      body.error || `Falha ao verificar fila da allowlist (HTTP ${res.status}).`,
      res.status,
      body.code
    );
  }
  return body as AllowlistServiceStatus;
}

export async function submitAllowlistRequest(payload: {
  name: string;
  email: string;
  website?: string;
}): Promise<{ deduplicated: boolean; ticket: AllowlistTicketView }> {
  if (!API_BASE) {
    throw new Error('VITE_API_BASE_URL não configurado.');
  }
  const res = await fetchWithTimeout(
    `${API_BASE}/api/allowlist/request`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    15_000
  );
  const body = await safeReadJson<{
    deduplicated?: boolean;
    ticket?: AllowlistTicketView;
    error?: string;
    code?: string;
  }>(res);
  if (!res.ok || !body.ticket) {
    throw new ApiHttpError(
      body.error || `Não foi possível registrar seu pedido (HTTP ${res.status}).`,
      res.status,
      body.code
    );
  }
  return {
    deduplicated: Boolean(body.deduplicated),
    ticket: body.ticket,
  };
}

export async function fetchAllowlistTicket(ticketId: string): Promise<AllowlistTicketView> {
  if (!API_BASE) {
    throw new Error('VITE_API_BASE_URL não configurado.');
  }
  const res = await fetchWithTimeout(
    `${API_BASE}/api/allowlist/ticket/${encodeURIComponent(ticketId)}?_t=${Date.now()}`,
    { method: 'GET', cache: 'no-store' },
    6_000
  );
  const body = await safeReadJson<{
    ticket?: AllowlistTicketView;
    error?: string;
    code?: string;
  }>(res);
  if (!res.ok || !body.ticket) {
    throw new ApiHttpError(
      body.error || `Não foi possível consultar seu pedido (HTTP ${res.status}).`,
      res.status,
      body.code
    );
  }
  return body.ticket;
}
