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

export interface ServiceStatusResponse {
  available: boolean;
  reason?: string;
}

export async function checkGeminiServiceStatus(): Promise<ServiceStatusResponse> {
  if (!API_BASE) {
    return { available: false, reason: 'not_configured' };
  }
  try {
    const res = await fetch(`${API_BASE}/api/status`, {
      method: 'GET',
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      return { available: false, reason: `http_${res.status}` };
    }
    const body = (await res.json()) as Partial<ServiceStatusResponse>;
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
  const res = await fetch(
    `${API_BASE}/api/history?tzOffset=${encodeURIComponent(String(tzOffset))}`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${spotifyAccessToken}`,
      },
    }
  );
  const body = (await res.json()) as RemoteHistoryResponse & { error?: string; code?: string };
  if (!res.ok) {
    throw new ApiHttpError(
      body.error || `Falha ao carregar histórico remoto (HTTP ${res.status}).`,
      res.status,
      body.code
    );
  }
  return body;
}

export async function deleteRemoteHistoryItem(
  spotifyAccessToken: string,
  id: string
): Promise<DailyRecommendation[]> {
  if (!API_BASE) {
    throw new Error('VITE_API_BASE_URL não configurado.');
  }
  const tzOffset = getLocalTzOffsetMinutes();
  const res = await fetch(
    `${API_BASE}/api/history/${encodeURIComponent(id)}?tzOffset=${encodeURIComponent(String(tzOffset))}`,
    {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${spotifyAccessToken}`,
      },
    }
  );
  const body = (await res.json()) as {
    history?: DailyRecommendation[];
    error?: string;
    code?: string;
  };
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
  payload: ApiRecommendPayload
): Promise<DailyRecommendation> {
  if (!API_BASE) {
    throw new Error('VITE_API_BASE_URL não configurado.');
  }
  const res = await fetch(`${API_BASE}/api/recommend`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...payload,
      tzOffsetMinutes: payload.tzOffsetMinutes ?? getLocalTzOffsetMinutes(),
    }),
  });
  const body = (await res.json()) as DailyRecommendation & { error?: string; code?: string };
  if (!res.ok) {
    throw new ApiHttpError(
      body.error || `Falha no servidor de curadoria (HTTP ${res.status}).`,
      res.status,
      body.code
    );
  }
  return body;
}

export async function fetchAllowlistServiceStatus(): Promise<AllowlistServiceStatus> {
  if (!API_BASE) {
    throw new Error('VITE_API_BASE_URL não configurado.');
  }
  const res = await fetch(`${API_BASE}/api/allowlist/status`, {
    method: 'GET',
    signal: AbortSignal.timeout(5000),
  });
  const body = (await res.json()) as AllowlistServiceStatus & { error?: string; code?: string };
  if (!res.ok) {
    throw new ApiHttpError(
      body.error || `Falha ao verificar fila da allowlist (HTTP ${res.status}).`,
      res.status,
      body.code
    );
  }
  return body;
}

export async function submitAllowlistRequest(payload: {
  name: string;
  email: string;
  website?: string;
}): Promise<{ deduplicated: boolean; ticket: AllowlistTicketView }> {
  if (!API_BASE) {
    throw new Error('VITE_API_BASE_URL não configurado.');
  }
  const res = await fetch(`${API_BASE}/api/allowlist/request`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = (await res.json()) as {
    deduplicated?: boolean;
    ticket?: AllowlistTicketView;
    error?: string;
    code?: string;
  };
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
  const res = await fetch(`${API_BASE}/api/allowlist/ticket/${encodeURIComponent(ticketId)}`, {
    method: 'GET',
    signal: AbortSignal.timeout(5000),
  });
  const body = (await res.json()) as {
    ticket?: AllowlistTicketView;
    error?: string;
    code?: string;
  };
  if (!res.ok || !body.ticket) {
    throw new ApiHttpError(
      body.error || `Não foi possível consultar seu pedido (HTTP ${res.status}).`,
      res.status,
      body.code
    );
  }
  return body.ticket;
}
