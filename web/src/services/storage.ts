import { AllowlistTicketView, DailyRecommendation } from '../types';

const HISTORY_KEY = 'aotd_history_v1';
const DAILY_QUOTA_KEY = 'aotd_daily_quota_v1';
const DAILY_CACHE_KEY = 'aotd_daily_cache_v1';
export const ALLOWLIST_TICKET_KEY = 'aotd_allowlist_ticket_v1';

export function getLocalDateIso(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function getLocalTzOffsetMinutes(now: Date = new Date()): number {
  return now.getTimezoneOffset();
}

interface CachedDailyEntry {
  date: string;
  recommendation: DailyRecommendation;
}

export function hasUsedDailyQuota(userId: string, dateIso: string): boolean {
  try {
    const raw = localStorage.getItem(DAILY_QUOTA_KEY);
    if (!raw) return false;
    const map = JSON.parse(raw) as Record<string, string>;
    return map?.[userId] === dateIso;
  } catch {
    return false;
  }
}

export function markDailyQuotaUsed(userId: string, dateIso: string): void {
  try {
    const raw = localStorage.getItem(DAILY_QUOTA_KEY);
    const map = raw ? (JSON.parse(raw) as Record<string, string>) : {};
    map[userId] = dateIso;
    localStorage.setItem(DAILY_QUOTA_KEY, JSON.stringify(map));
  } catch {
    // ignore
  }
}

export function saveCachedDailyRecommendation(userId: string, rec: DailyRecommendation): void {
  try {
    const raw = localStorage.getItem(DAILY_CACHE_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, CachedDailyEntry>) : {};
    const pruned: Record<string, CachedDailyEntry> = {};
    for (const [k, entry] of Object.entries(parsed)) {
      if (entry?.date === rec.date && entry.recommendation?.id && entry.recommendation?.mainAlbum) {
        pruned[k] = entry;
      }
    }
    pruned[userId] = { date: rec.date, recommendation: rec };
    localStorage.setItem(DAILY_CACHE_KEY, JSON.stringify(pruned));
  } catch {
    // ignore
  }
}

export function loadCachedDailyRecommendation(
  userId: string,
  dateIso: string
): DailyRecommendation | null {
  try {
    const raw = localStorage.getItem(DAILY_CACHE_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw) as Record<string, CachedDailyEntry>;
    const direct = map?.[userId];
    if (direct?.date === dateIso && direct.recommendation?.mainAlbum) {
      return direct.recommendation;
    }
    if (userId !== 'spotify-default') {
      const fallback = map?.['spotify-default'];
      if (
        fallback?.date === dateIso &&
        fallback.recommendation?.mainAlbum &&
        (!fallback.recommendation.spotifyUserId || fallback.recommendation.spotifyUserId === userId)
      ) {
        return fallback.recommendation;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function loadAnyCachedDailyRecommendation(dateIso: string): DailyRecommendation | null {
  try {
    const raw = localStorage.getItem(DAILY_CACHE_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw) as Record<string, CachedDailyEntry>;
    const matches = Object.values(map)
      .filter((entry) => entry?.date === dateIso && entry.recommendation?.mainAlbum)
      .map((entry) => entry.recommendation)
      .sort((a, b) => b.generatedAt.localeCompare(a.generatedAt));
    return matches[0] ?? null;
  } catch {
    return null;
  }
}

export function loadHistory(): DailyRecommendation[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as DailyRecommendation[];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => item && item.id && item.mainAlbum)
      .sort((a, b) => b.generatedAt.localeCompare(a.generatedAt));
  } catch {
    return [];
  }
}

export function saveHistoryList(items: DailyRecommendation[]): DailyRecommendation[] {
  const sorted = [...items].sort((a, b) => b.generatedAt.localeCompare(a.generatedAt));
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(sorted));
  } catch {
    // ignore
  }
  return sorted;
}

export function saveRecommendation(rec: DailyRecommendation): DailyRecommendation[] {
  const current = loadHistory().filter((item) => item.id !== rec.id);
  return saveHistoryList([rec, ...current]);
}

export function clearAllPriorAnalysisState(): void {
  try {
    localStorage.removeItem(HISTORY_KEY);
  } catch {
    // ignore
  }
}

export function deleteRecommendation(
  id: string,
  todayIso?: string,
  fallbackUserId?: string
): DailyRecommendation[] {
  const all = loadHistory();
  const target = all.find((item) => item.id === id);
  if (target && todayIso && target.date === todayIso) {
    const cacheKey = target.spotifyUserId ?? fallbackUserId ?? 'spotify-default';
    saveCachedDailyRecommendation(cacheKey, target);
    markDailyQuotaUsed(cacheKey, target.date);
  }

  const remaining = all.filter((item) => item.id !== id);
  if (remaining.length === 0) {
    clearAllPriorAnalysisState();
    return [];
  }
  return saveHistoryList(remaining);
}

export function loadAllowlistTicket(): AllowlistTicketView | null {
  try {
    const raw = localStorage.getItem(ALLOWLIST_TICKET_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AllowlistTicketView;
    if (!parsed?.id || !parsed?.email || !parsed?.status) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveAllowlistTicket(ticket: AllowlistTicketView): void {
  try {
    localStorage.setItem(ALLOWLIST_TICKET_KEY, JSON.stringify(ticket));
  } catch {
    // ignore
  }
}

export function clearAllowlistTicket(): void {
  try {
    localStorage.removeItem(ALLOWLIST_TICKET_KEY);
  } catch {
    // ignore
  }
}

export function resetAllLocalAppState(): void {
  try {
    localStorage.removeItem(HISTORY_KEY);
    localStorage.removeItem(DAILY_QUOTA_KEY);
    localStorage.removeItem(DAILY_CACHE_KEY);
    localStorage.removeItem(ALLOWLIST_TICKET_KEY);
  } catch {
    // ignore
  }
}
