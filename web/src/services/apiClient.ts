import { DailyRecommendation, ProfileSource } from '../types';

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

export interface ApiRecommendPayload {
  source: ProfileSource;
  spotifyAccessToken: string;
  excludedAlbumIds?: string[];
  excludedAlbumKeys?: string[];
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
    body: JSON.stringify(payload),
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
