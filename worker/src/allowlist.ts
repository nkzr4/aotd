import {
  AllowlistDailyQuota,
  AllowlistEntry,
  AllowlistState,
  AllowlistTicketStatus,
  AllowlistTicketView,
  DaemonHeartbeat,
  Env,
} from './types';

export const ALLOWLIST_KV_KEY = 'allowlist:state';
export const ALLOWLIST_DAEMON_KV_KEY = 'allowlist:daemon';
export const MAX_QUEUE_SIZE = 20;
export const DAILY_ADD_LIMIT = 5;
export const DEFAULT_TZ_OFFSET_MINUTES = -180;
export const CYCLE_DURATION_MS = 5 * 60 * 1000;
export const REMOVE_OFFSET_MS = 4 * 60 * 1000;
export const ADD_OFFSET_MS = 4 * 60 * 1000 + 40 * 1000;
export const FAST_TRACK_MS = 20 * 1000;
export const CLOUD_BOOT_OVERHEAD_MS = 60 * 1000;
export const ANCHOR_TO_CREATED_MAX_DELAY_MS = 150 * 1000;
export const CLOUD_DISPATCH_DEBOUNCE_MS = 45 * 1000;
export const CLOUD_REDISPATCH_STALE_MS = 120 * 1000;
export const RUNNER_ACTIVE_RECENT_MS = 45 * 1000;
export const DEFAULT_GITHUB_WORKFLOW_FILE = 'allowlist-runner.yml';
export const DEFAULT_GITHUB_WORKFLOW_REF = 'main';
export const REENTRY_COOLDOWN_MS = 10 * 60 * 1000;
export const DAEMON_OFFLINE_THRESHOLD_MS = 5 * 60 * 1000;
export const KV_HEARTBEAT_WRITE_INTERVAL_MS = 3 * 60 * 1000;
export const WAITLIST_IP_WINDOW_MS = 60 * 60 * 1000;
export const WAITLIST_IP_MAX_NEW = 3;
export const MAX_RECENT_HISTORY = 50;

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

let memoryState: AllowlistState | null = null;
let lastKvHeartbeatWriteMs = 0;
let lastCloudDispatchMs = 0;
const waitlistIpHits = new Map<string, number[]>();

export function resolveAllowlistTzOffsetMinutes(env: Env): number {
  const raw = env.ALLOWLIST_TZ_OFFSET_MINUTES?.trim();
  if (!raw) return DEFAULT_TZ_OFFSET_MINUTES;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_TZ_OFFSET_MINUTES;
  return Math.max(-720, Math.min(840, Math.trunc(parsed)));
}

export function getAllowlistDayIso(nowMs: number, tzOffsetMinutes: number): string {
  return new Date(nowMs + tzOffsetMinutes * 60_000).toISOString().slice(0, 10);
}

export function getNextMidnightResetIso(nowMs: number, tzOffsetMinutes: number): string {
  const shifted = new Date(nowMs + tzOffsetMinutes * 60_000);
  const nextMidnightShiftedMs = Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate() + 1,
    0,
    0,
    0,
    0
  );
  return new Date(nextMidnightShiftedMs - tzOffsetMinutes * 60_000).toISOString();
}

export function normalizeDailyQuotaForDay(
  quota: AllowlistDailyQuota | undefined,
  todayIso: string,
  env: Env
): AllowlistDailyQuota {
  let count =
    quota && quota.date === todayIso && Number.isFinite(quota.count)
      ? Math.max(0, Math.min(DAILY_ADD_LIMIT, Math.trunc(quota.count)))
      : 0;
  if (env.ALLOWLIST_INITIAL_EXHAUSTED_DATE?.trim() === todayIso) {
    count = Math.max(count, DAILY_ADD_LIMIT);
  }
  return { date: todayIso, count };
}

export function computeDailyQuotaView(
  state: AllowlistState,
  nowMs: number,
  tzOffsetMinutes: number
): {
  dailyLimit: number;
  dailyAddedCount: number;
  dailyRemaining: number;
  dailyLimitReached: boolean;
  dailyResetAt: string;
} {
  const dailyAddedCount = state.dailyQuota.count;
  const dailyRemaining = Math.max(0, DAILY_ADD_LIMIT - dailyAddedCount - state.queue.length);
  return {
    dailyLimit: DAILY_ADD_LIMIT,
    dailyAddedCount,
    dailyRemaining,
    dailyLimitReached: dailyRemaining <= 0,
    dailyResetAt: getNextMidnightResetIso(nowMs, tzOffsetMinutes),
  };
}

function defaultAllowlistState(todayIso: string, env: Env): AllowlistState {
  return {
    queue: [],
    recent: [],
    daemon: {
      online: false,
      lastSeenAt: null,
    },
    dailyQuota: normalizeDailyQuotaForDay(undefined, todayIso, env),
  };
}

function cloneState(state: AllowlistState): AllowlistState {
  return {
    queue: state.queue.map((item) => ({ ...item })),
    recent: state.recent.map((item) => ({ ...item })),
    daemon: { ...state.daemon },
    dailyQuota: { ...state.dailyQuota },
  };
}

export function resetAllowlistStateForTests(): void {
  memoryState = null;
  lastKvHeartbeatWriteMs = 0;
  lastCloudDispatchMs = 0;
  waitlistIpHits.clear();
}

interface StoredQueueState {
  queue?: AllowlistEntry[];
  recent?: AllowlistEntry[];
  daemon?: DaemonHeartbeat;
  dailyQuota?: AllowlistDailyQuota;
}

export async function loadAllowlistState(
  env: Env,
  nowMs: number = Date.now()
): Promise<AllowlistState> {
  const tzOffsetMinutes = resolveAllowlistTzOffsetMinutes(env);
  const todayIso = getAllowlistDayIso(nowMs, tzOffsetMinutes);

  if (env.AOTD_STORE) {
    try {
      const [storedQueue, storedDaemon] = await Promise.all([
        env.AOTD_STORE.get<StoredQueueState>(ALLOWLIST_KV_KEY, 'json'),
        env.AOTD_STORE.get<DaemonHeartbeat>(ALLOWLIST_DAEMON_KV_KEY, 'json'),
      ]);
      const fallback = memoryState ?? defaultAllowlistState(todayIso, env);
      const queue = Array.isArray(storedQueue?.queue) ? storedQueue.queue : fallback.queue;
      const recent = Array.isArray(storedQueue?.recent) ? storedQueue.recent : fallback.recent;
      const daemon =
        storedDaemon && typeof storedDaemon.online === 'boolean'
          ? storedDaemon
          : storedQueue?.daemon && typeof storedQueue.daemon.online === 'boolean'
            ? storedQueue.daemon
            : fallback.daemon;
      const dailyQuota = normalizeDailyQuotaForDay(
        storedQueue?.dailyQuota ?? memoryState?.dailyQuota,
        todayIso,
        env
      );
      const normalized: AllowlistState = {
        queue,
        recent,
        daemon,
        dailyQuota,
      };
      memoryState = cloneState(normalized);
      return normalized;
    } catch {
      // fallback to memoryState
    }
  }
  if (memoryState) {
    const cloned = cloneState(memoryState);
    cloned.dailyQuota = normalizeDailyQuotaForDay(cloned.dailyQuota, todayIso, env);
    memoryState = cloneState(cloned);
    return cloned;
  }
  return defaultAllowlistState(todayIso, env);
}

export async function saveAllowlistState(
  env: Env,
  state: AllowlistState,
  options?: { persistQueueKv?: boolean; persistDaemonKv?: boolean; nowMs?: number }
): Promise<void> {
  memoryState = cloneState(state);
  if (!env.AOTD_STORE) return;

  const persistQueueKv = options?.persistQueueKv ?? false;
  const persistDaemonKv = options?.persistDaemonKv ?? false;
  const ops: Array<Promise<void>> = [];

  if (persistQueueKv) {
    ops.push(
      env.AOTD_STORE.put(
        ALLOWLIST_KV_KEY,
        JSON.stringify({
          queue: state.queue,
          recent: state.recent,
          dailyQuota: state.dailyQuota,
        })
      )
    );
  }
  if (persistDaemonKv) {
    ops.push(
      env.AOTD_STORE.put(ALLOWLIST_DAEMON_KV_KEY, JSON.stringify(state.daemon)).then(() => {
        lastKvHeartbeatWriteMs = options?.nowMs ?? Date.now();
      })
    );
  }

  if (ops.length > 0) {
    try {
      await Promise.all(ops);
    } catch {
      // ignore KV write error
    }
  }
}

export function isCloudDispatchConfigured(env?: Env): boolean {
  return Boolean(env?.GITHUB_DISPATCH_TOKEN?.trim() && env?.GITHUB_REPO?.trim());
}

export function isSessionExpiredPaused(daemon: DaemonHeartbeat): boolean {
  return !daemon.online && daemon.reason === 'session_expired';
}

export function isDaemonEffectivelyOnline(
  daemon: DaemonHeartbeat,
  nowMs: number,
  env?: Env
): boolean {
  if (isCloudDispatchConfigured(env)) {
    return !isSessionExpiredPaused(daemon);
  }
  if (!daemon.online || !daemon.lastSeenAt) return false;
  const lastSeenMs = Date.parse(daemon.lastSeenAt);
  if (!Number.isFinite(lastSeenMs)) return false;
  return nowMs - lastSeenMs <= DAEMON_OFFLINE_THRESHOLD_MS;
}

export async function triggerGitHubAllowlistWorkflow(env: Env): Promise<boolean> {
  const token = env.GITHUB_DISPATCH_TOKEN?.trim();
  const repo = env.GITHUB_REPO?.trim();
  if (!token || !repo) return false;

  const workflowFile = env.GITHUB_WORKFLOW_FILE?.trim() || DEFAULT_GITHUB_WORKFLOW_FILE;
  const workflowRef = env.GITHUB_WORKFLOW_REF?.trim() || DEFAULT_GITHUB_WORKFLOW_REF;
  const url = `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(
    workflowFile
  )}/dispatches`;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'aotd-worker',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: JSON.stringify({ ref: workflowRef }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      console.error(
        `[allowlist] Falha ao disparar GitHub Actions (${workflowFile}): HTTP ${res.status}`
      );
      return false;
    }
    return true;
  } catch (err) {
    console.error('[allowlist] Erro de rede ao disparar GitHub Actions:', err);
    return false;
  }
}

function shouldDispatchCloudRunner(
  env: Env,
  state: AllowlistState,
  nowMs: number,
  mode: 'new_request' | 'stale_check'
): boolean {
  if (!isCloudDispatchConfigured(env)) return false;
  if (isSessionExpiredPaused(state.daemon)) return false;
  if (state.queue.length === 0) return false;
  if (state.dailyQuota.count >= DAILY_ADD_LIMIT) return false;

  const storedDispatchMs = state.daemon.lastDispatchedAt
    ? Date.parse(state.daemon.lastDispatchedAt)
    : Number.NaN;
  const effectiveLastDispatchMs = Math.max(
    lastCloudDispatchMs,
    Number.isFinite(storedDispatchMs) ? storedDispatchMs : 0
  );

  if (mode === 'new_request') {
    return nowMs - effectiveLastDispatchMs >= CLOUD_DISPATCH_DEBOUNCE_MS;
  }

  // stale_check: self-heal if head is queued or stuck in an in-progress state and neither dispatch nor runner heartbeat happened recently
  const headStatus = state.queue[0]?.status;
  const isStuckableStatus =
    headStatus === 'queued' ||
    headStatus === 'processing' ||
    headStatus === 'removing_oldest' ||
    headStatus === 'adding_user';
  if (!isStuckableStatus) return false;
  const lastSeenMs = state.daemon.lastSeenAt ? Date.parse(state.daemon.lastSeenAt) : Number.NaN;
  const effectiveLastSeenMs = Number.isFinite(lastSeenMs) ? lastSeenMs : 0;
  return (
    nowMs - effectiveLastDispatchMs >= CLOUD_REDISPATCH_STALE_MS &&
    nowMs - effectiveLastSeenMs >= CLOUD_REDISPATCH_STALE_MS
  );
}

async function runCloudDispatch(
  env: Env,
  ctx?: ExecutionContext
): Promise<void> {
  const work = triggerGitHubAllowlistWorkflow(env).then(() => undefined);
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(work);
    return;
  }
  await work;
}

export interface ValidatedSubmission {
  ok: true;
  name: string;
  email: string;
}

export interface InvalidSubmission {
  ok: false;
  error: string;
  honeypot?: boolean;
}

export function validateAllowlistSubmission(
  raw: unknown
): ValidatedSubmission | InvalidSubmission {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'Dados do formulário inválidos.' };
  }
  const obj = raw as Record<string, unknown>;
  const website = typeof obj.website === 'string' ? obj.website.trim() : '';
  if (website.length > 0) {
    return { ok: false, error: 'Solicitação rejeitada.', honeypot: true };
  }

  const name = typeof obj.name === 'string' ? obj.name.trim().replace(/\s+/g, ' ') : '';
  if (name.length < 2 || name.length > 80) {
    return {
      ok: false,
      error: 'Informe seu nome exatamente como está no Spotify (entre 2 e 80 caracteres).',
    };
  }

  const email = typeof obj.email === 'string' ? obj.email.trim().toLowerCase() : '';
  if (!email || email.length > 120 || !EMAIL_REGEX.test(email)) {
    return {
      ok: false,
      error: 'Informe um e-mail válido associado à sua conta do Spotify.',
    };
  }

  return { ok: true, name, email };
}

export function computeTicketView(
  state: AllowlistState,
  entry: AllowlistEntry,
  nowMs: number,
  env?: Env
): AllowlistTicketView {
  const queueIndex = state.queue.findIndex((item) => item.id === entry.id);
  const position = queueIndex >= 0 ? queueIndex + 1 : 0;
  const daemonOnline = isDaemonEffectivelyOnline(state.daemon, nowMs, env);
  const cloudMode = isCloudDispatchConfigured(env);
  const lastSeenMs = state.daemon.lastSeenAt ? Date.parse(state.daemon.lastSeenAt) : Number.NaN;
  const runnerRecentlyActive =
    state.daemon.online &&
    Number.isFinite(lastSeenMs) &&
    nowMs - lastSeenMs <= RUNNER_ACTIVE_RECENT_MS;
  const knownCount =
    typeof state.daemon.allowlistCount === 'number' &&
    Number.isFinite(state.daemon.allowlistCount)
      ? state.daemon.allowlistCount
      : null;

  const entryFastTrack =
    entry.fastTrack ||
    (entry.status === 'queued' &&
      queueIndex >= 0 &&
      knownCount !== null &&
      knownCount + queueIndex < 5);

  let estimatedReadyAt = entry.readyAt;
  if (queueIndex >= 0 && daemonOnline) {
    const head = state.queue[0];
    const headFastTrack = Boolean(
      head &&
        (head.fastTrack ||
          (head.status === 'queued' && knownCount !== null && knownCount < 5))
    );
    let headReadyMs = head?.readyAt ? Date.parse(head.readyAt) : Number.NaN;
    if (!Number.isFinite(headReadyMs)) {
      const headCreatedMs = head ? Date.parse(head.createdAt) : nowMs;
      const bootOverheadMs =
        cloudMode && head?.status === 'queued' && !runnerRecentlyActive
          ? CLOUD_BOOT_OVERHEAD_MS
          : 0;
      const duration = headFastTrack
        ? FAST_TRACK_MS + bootOverheadMs
        : CYCLE_DURATION_MS;
      headReadyMs = Number.isFinite(headCreatedMs)
        ? Math.max(nowMs, headCreatedMs + duration)
        : nowMs + duration;
    }
    if (queueIndex === 0) {
      estimatedReadyAt = new Date(headReadyMs).toISOString();
    } else {
      let chainedMs = Math.max(nowMs, headReadyMs);
      for (let i = 1; i <= queueIndex; i += 1) {
        const slotIsFree = knownCount !== null && knownCount + i < 5;
        chainedMs += slotIsFree ? FAST_TRACK_MS : CYCLE_DURATION_MS;
      }
      estimatedReadyAt = new Date(chainedMs).toISOString();
    }
  }

  return {
    id: entry.id,
    name: entry.name,
    email: entry.email,
    status: entry.status,
    position,
    queueLength: state.queue.length,
    daemonOnline,
    notifyByEmail: entry.notifyByEmail,
    emailSent: entry.emailSent,
    fastTrack: entryFastTrack,
    createdAt: entry.createdAt,
    startedAt: entry.startedAt,
    removeAt: entry.removeAt,
    addAt: entry.addAt,
    addedAt: entry.addedAt,
    readyAt: entry.readyAt,
    estimatedReadyAt,
    serverNow: new Date(nowMs).toISOString(),
    completedAt: entry.completedAt,
    errorMessage: entry.errorMessage,
  };
}

export function markQueuedForEmailOnOffline(state: AllowlistState): boolean {
  let changed = false;
  for (const item of state.queue) {
    if (!item.notifyByEmail) {
      item.notifyByEmail = true;
      changed = true;
    }
  }
  return changed;
}

function isWaitlistIpLimited(ip: string, nowMs: number): boolean {
  const recentHits = (waitlistIpHits.get(ip) ?? []).filter(
    (ts) => nowMs - ts < WAITLIST_IP_WINDOW_MS
  );
  waitlistIpHits.set(ip, recentHits);
  return recentHits.length >= WAITLIST_IP_MAX_NEW;
}

function recordWaitlistIpHit(ip: string, nowMs: number): void {
  const recentHits = (waitlistIpHits.get(ip) ?? []).filter(
    (ts) => nowMs - ts < WAITLIST_IP_WINDOW_MS
  );
  recentHits.push(nowMs);
  waitlistIpHits.set(ip, recentHits);
}

function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  const maxLen = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < maxLen; i += 1) {
    const ba = i < aBytes.length ? aBytes[i] : 0;
    const bb = i < bBytes.length ? bBytes[i] : 0;
    diff |= ba ^ bb;
  }
  return diff === 0;
}

function extractBearer(request: Request): string | null {
  const auth = request.headers.get('Authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match?.[1]?.trim() || null;
}

function jsonResp(
  body: unknown,
  status: number,
  corsHeaders: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      ...corsHeaders,
    },
  });
}

function verifyDaemonAuth(
  request: Request,
  env: Env,
  cors: Record<string, string>
): Response | null {
  const expected = env.ALLOWLIST_ADMIN_TOKEN?.trim();
  if (!expected) {
    return jsonResp(
      { error: 'ALLOWLIST_ADMIN_TOKEN não configurado no Worker.' },
      503,
      cors
    );
  }
  const provided = extractBearer(request);
  if (!provided || !constantTimeEqual(provided, expected)) {
    return jsonResp({ error: 'Token de automação inválido ou ausente.' }, 401, cors);
  }
  return null;
}

const VALID_PROGRESS_STATUSES = new Set<AllowlistTicketStatus>([
  'queued',
  'processing',
  'removing_oldest',
  'adding_user',
  'ready',
  'failed',
]);

export async function handleAllowlistRoute(
  request: Request,
  env: Env,
  cors: Record<string, string>,
  clientIp: string,
  originAllowed: boolean,
  ctx?: ExecutionContext
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (!path.startsWith('/api/allowlist/')) {
    return null;
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const tzOffsetMinutes = resolveAllowlistTzOffsetMinutes(env);
  const todayIso = getAllowlistDayIso(nowMs, tzOffsetMinutes);

  // Daemon-authenticated routes (exempt from public origin & IP rate limits)
  if (path.startsWith('/api/allowlist/daemon/')) {
    const authErr = verifyDaemonAuth(request, env, cors);
    if (authErr) return authErr;

    if (request.method === 'GET' && path === '/api/allowlist/daemon/poll') {
      const state = await loadAllowlistState(env, nowMs);
      const dailyLimitReached = state.dailyQuota.count >= DAILY_ADD_LIMIT;
      return jsonResp(
        {
          hasPending: !dailyLimitReached && state.queue.length > 0,
          activeEntry: dailyLimitReached ? null : state.queue[0] ?? null,
          queueLength: state.queue.length,
          daemon: state.daemon,
          dailyLimitReached,
          sessionExpired: isSessionExpiredPaused(state.daemon),
        },
        200,
        cors
      );
    }

    if (request.method === 'POST' && path === '/api/allowlist/daemon/heartbeat') {
      let body: { online?: boolean; reason?: string; allowlistCount?: number };
      try {
        body = (await request.json()) as {
          online?: boolean;
          reason?: string;
          allowlistCount?: number;
        };
      } catch {
        return jsonResp({ error: 'Corpo JSON inválido.' }, 400, cors);
      }
      if (typeof body.online !== 'boolean') {
        return jsonResp({ error: 'Campo online (boolean) é obrigatório.' }, 400, cors);
      }

      const state = await loadAllowlistState(env, nowMs);
      const wasEffectivelyOnline = isDaemonEffectivelyOnline(state.daemon, nowMs, env);
      const prevOnline = state.daemon.online;
      const prevReason = state.daemon.reason;
      const prevCount = state.daemon.allowlistCount;

      const nextCount =
        typeof body.allowlistCount === 'number' && Number.isFinite(body.allowlistCount)
          ? body.allowlistCount
          : prevCount;
      const nextReason =
        typeof body.reason === 'string' && body.reason.trim()
          ? body.reason.trim()
          : undefined;

      state.daemon = {
        online: body.online,
        lastSeenAt: nowIso,
        reason: nextReason,
        allowlistCount: nextCount,
        lastDispatchedAt: state.daemon.lastDispatchedAt ?? null,
      };

      let markedEmailChanged = false;
      if (!body.online || (!wasEffectivelyOnline && body.online)) {
        markedEmailChanged = markQueuedForEmailOnOffline(state);
      }

      const stateTransitioned =
        prevOnline !== body.online ||
        prevReason !== nextReason ||
        prevCount !== nextCount ||
        markedEmailChanged;

      const writeIntervalElapsed =
        nowMs - lastKvHeartbeatWriteMs >= KV_HEARTBEAT_WRITE_INTERVAL_MS;

      await saveAllowlistState(env, state, {
        persistQueueKv: markedEmailChanged,
        persistDaemonKv: stateTransitioned || writeIntervalElapsed,
        nowMs,
      });

      return jsonResp(
        {
          ok: true,
          queueLength: state.queue.length,
          hasPending: state.queue.length > 0,
        },
        200,
        cors
      );
    }

    if (request.method === 'POST' && path === '/api/allowlist/daemon/claim') {
      let body: { allowlistCount?: number } = {};
      try {
        const text = await request.text();
        if (text.trim()) {
          body = JSON.parse(text) as { allowlistCount?: number };
        }
      } catch {
        return jsonResp({ error: 'Corpo JSON inválido.' }, 400, cors);
      }

      const state = await loadAllowlistState(env, nowMs);
      if (state.dailyQuota.count >= DAILY_ADD_LIMIT) {
        return jsonResp({ entry: null, dailyLimitReached: true }, 200, cors);
      }
      const head = state.queue[0];
      if (!head) {
        return jsonResp({ entry: null }, 200, cors);
      }

      const wasEffectivelyOnline = isDaemonEffectivelyOnline(state.daemon, nowMs, env);

      if (head.status !== 'queued') {
        const lastSeenMs = state.daemon.lastSeenAt
          ? Date.parse(state.daemon.lastSeenAt)
          : Number.NaN;
        const runnerRecentlyActive =
          state.daemon.online &&
          Number.isFinite(lastSeenMs) &&
          nowMs - lastSeenMs <= RUNNER_ACTIVE_RECENT_MS;
        const readyMs = head.readyAt ? Date.parse(head.readyAt) : Number.NaN;
        const isOverdue = Number.isFinite(readyMs) && nowMs > readyMs + 60_000;

        if (runnerRecentlyActive && !isOverdue) {
          return jsonResp({ entry: null, alreadyClaimed: true }, 200, cors);
        }

        head.notifyByEmail = true;
        await saveAllowlistState(env, state, {
          persistQueueKv: true,
          persistDaemonKv: false,
          nowMs,
        });
        return jsonResp({ entry: head }, 200, cors);
      }

      const createdMs = Date.parse(head.createdAt);
      const waitedTooLong =
        Number.isFinite(createdMs) && nowMs - createdMs > CYCLE_DURATION_MS;
      if (!wasEffectivelyOnline || waitedTooLong) {
        head.notifyByEmail = true;
      }

      const effectiveCount =
        typeof body.allowlistCount === 'number' && Number.isFinite(body.allowlistCount)
          ? body.allowlistCount
          : state.daemon.allowlistCount ?? 5;

      const countProvided =
        typeof body.allowlistCount === 'number' && Number.isFinite(body.allowlistCount);
      if (countProvided) {
        state.daemon.allowlistCount = body.allowlistCount;
      }

      const fastTrack = effectiveCount < 5;
      head.status = 'processing';
      head.fastTrack = fastTrack;

      if (fastTrack) {
        head.startedAt = nowIso;
        head.readyAt = new Date(nowMs + FAST_TRACK_MS).toISOString();
        delete head.removeAt;
        delete head.addAt;
      } else {
        const anchorToCreated =
          wasEffectivelyOnline &&
          Number.isFinite(createdMs) &&
          nowMs - createdMs >= 0 &&
          nowMs - createdMs <= ANCHOR_TO_CREATED_MAX_DELAY_MS;
        const cycleStartMs = anchorToCreated ? createdMs : nowMs;
        head.startedAt = new Date(cycleStartMs).toISOString();
        head.removeAt = new Date(cycleStartMs + REMOVE_OFFSET_MS).toISOString();
        head.addAt = new Date(cycleStartMs + ADD_OFFSET_MS).toISOString();
        head.readyAt = new Date(cycleStartMs + CYCLE_DURATION_MS).toISOString();
      }

      await saveAllowlistState(env, state, {
        persistQueueKv: true,
        persistDaemonKv: countProvided,
        nowMs,
      });
      return jsonResp({ entry: head }, 200, cors);
    }

    if (request.method === 'POST' && path === '/api/allowlist/daemon/progress') {
      let body: {
        id?: string;
        status?: AllowlistTicketStatus;
        fastTrack?: boolean;
        allowlistCount?: number;
        removeAt?: string;
        addAt?: string;
        addedAt?: string;
        readyAt?: string;
        errorMessage?: string;
        emailSent?: boolean;
        alreadyPresent?: boolean;
        dailyLimitReached?: boolean;
      };
      try {
        body = (await request.json()) as typeof body;
      } catch {
        return jsonResp({ error: 'Corpo JSON inválido.' }, 400, cors);
      }

      if (!body.id || !body.status || !VALID_PROGRESS_STATUSES.has(body.status)) {
        return jsonResp({ error: 'Parâmetros id e status válidos são obrigatórios.' }, 400, cors);
      }

      const state = await loadAllowlistState(env, nowMs);
      const idx = state.queue.findIndex((item) => item.id === body.id);
      if (idx === -1) {
        return jsonResp({ error: 'Entrada não encontrada na fila ativa.' }, 404, cors);
      }

      const entry = state.queue[idx];
      entry.status = body.status;
      if (typeof body.fastTrack === 'boolean') entry.fastTrack = body.fastTrack;
      if (typeof body.removeAt === 'string') entry.removeAt = body.removeAt;
      if (typeof body.addAt === 'string') entry.addAt = body.addAt;
      if (typeof body.addedAt === 'string') entry.addedAt = body.addedAt;
      if (typeof body.readyAt === 'string') entry.readyAt = body.readyAt;
      if (typeof body.errorMessage === 'string') entry.errorMessage = body.errorMessage;
      if (typeof body.emailSent === 'boolean') entry.emailSent = body.emailSent;

      if (body.dailyLimitReached === true) {
        state.dailyQuota = { date: todayIso, count: DAILY_ADD_LIMIT };
      } else if (
        !body.alreadyPresent &&
        !entry.countedInDailyQuota &&
        (typeof body.addedAt === 'string' || body.status === 'ready')
      ) {
        entry.countedInDailyQuota = true;
        state.dailyQuota = {
          date: todayIso,
          count: Math.min(DAILY_ADD_LIMIT, state.dailyQuota.count + 1),
        };
      }

      const countProvided =
        typeof body.allowlistCount === 'number' && Number.isFinite(body.allowlistCount);
      if (countProvided) {
        state.daemon.allowlistCount = body.allowlistCount;
      }

      if (body.status === 'ready' || body.status === 'failed') {
        entry.completedAt = nowIso;
        state.queue.splice(idx, 1);
        state.recent = [entry, ...state.recent.filter((r) => r.id !== entry.id)].slice(
          0,
          MAX_RECENT_HISTORY
        );
      }

      await saveAllowlistState(env, state, {
        persistQueueKv: true,
        persistDaemonKv: countProvided,
        nowMs,
      });
      return jsonResp({ ok: true, entry }, 200, cors);
    }

    return jsonResp({ error: 'Rota de automação não encontrada.' }, 404, cors);
  }

  // Public routes require allowed origin
  if (!originAllowed) {
    return jsonResp({ error: 'Origem não autorizada.' }, 403, cors);
  }

  if (request.method === 'GET' && path === '/api/allowlist/status') {
    const state = await loadAllowlistState(env, nowMs);
    const dailyQuotaView = computeDailyQuotaView(state, nowMs, tzOffsetMinutes);
    return jsonResp(
      {
        daemonOnline: isDaemonEffectivelyOnline(state.daemon, nowMs, env),
        queueLength: state.queue.length,
        maxQueueSize: MAX_QUEUE_SIZE,
        allowlistCount: state.daemon.allowlistCount ?? null,
        ...dailyQuotaView,
      },
      200,
      cors
    );
  }

  if (request.method === 'POST' && path === '/api/allowlist/request') {
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return jsonResp({ error: 'Corpo JSON inválido.' }, 400, cors);
    }

    const validation = validateAllowlistSubmission(raw);
    if (!validation.ok) {
      return jsonResp({ error: validation.error }, 400, cors);
    }

    const state = await loadAllowlistState(env, nowMs);

    // Deduplicate active queue entries by normalized email
    const existing = state.queue.find((item) => item.email === validation.email);
    if (existing) {
      if (shouldDispatchCloudRunner(env, state, nowMs, 'stale_check')) {
        lastCloudDispatchMs = nowMs;
        state.daemon.lastDispatchedAt = nowIso;
        await saveAllowlistState(env, state, {
          persistQueueKv: false,
          persistDaemonKv: true,
          nowMs,
        });
        await runCloudDispatch(env, ctx);
      }
      return jsonResp(
        {
          deduplicated: true,
          ticket: computeTicketView(state, existing, nowMs, env),
        },
        200,
        cors
      );
    }

    const dailyQuotaView = computeDailyQuotaView(state, nowMs, tzOffsetMinutes);
    if (dailyQuotaView.dailyLimitReached) {
      return jsonResp(
        {
          code: 'WAITLIST_DAILY_LIMIT',
          error:
            'O limite diário de 5 novos usuários na allowlist do Spotify já foi atingido hoje. Tente novamente amanhã após a meia-noite.',
          ...dailyQuotaView,
        },
        429,
        cors
      );
    }

    // Per-IP submission limit (only counts new entries)
    if (isWaitlistIpLimited(clientIp, nowMs)) {
      return jsonResp(
        {
          code: 'WAITLIST_RATE_LIMIT',
          error: 'Muitas solicitações enviadas deste endereço. Aguarde antes de tentar novamente.',
        },
        429,
        cors
      );
    }

    // 10-minute cooldown after a completed 'ready' entry for the same email
    const recentReady = state.recent.find(
      (item) => item.email === validation.email && item.status === 'ready' && item.completedAt
    );
    if (recentReady?.completedAt) {
      const completedMs = Date.parse(recentReady.completedAt);
      if (Number.isFinite(completedMs) && nowMs - completedMs < REENTRY_COOLDOWN_MS) {
        const remainingMin = Math.max(
          1,
          Math.ceil((REENTRY_COOLDOWN_MS - (nowMs - completedMs)) / 60_000)
        );
        return jsonResp(
          {
            code: 'WAITLIST_COOLDOWN',
            error: `Esta conta foi liberada recentemente. Se você já perdeu a vaga, aguarde ${remainingMin} min antes de solicitar novamente.`,
          },
          429,
          cors
        );
      }
    }

    if (state.queue.length >= MAX_QUEUE_SIZE) {
      return jsonResp(
        {
          code: 'WAITLIST_FULL',
          error: 'A lista de espera atingiu o limite máximo no momento. Tente novamente em alguns minutos.',
        },
        503,
        cors
      );
    }

    const daemonOnline = isDaemonEffectivelyOnline(state.daemon, nowMs, env);
    const knownFreeSlot =
      typeof state.daemon.allowlistCount === 'number' &&
      Number.isFinite(state.daemon.allowlistCount) &&
      state.daemon.allowlistCount + state.queue.length < 5;
    const entry: AllowlistEntry = {
      id: crypto.randomUUID(),
      name: validation.name,
      email: validation.email,
      createdAt: nowIso,
      status: 'queued',
      notifyByEmail: !daemonOnline,
      emailSent: false,
      fastTrack: knownFreeSlot,
    };

    state.queue.push(entry);
    recordWaitlistIpHit(clientIp, nowMs);

    const shouldDispatch = shouldDispatchCloudRunner(env, state, nowMs, 'new_request');
    if (shouldDispatch) {
      lastCloudDispatchMs = nowMs;
      state.daemon.lastDispatchedAt = nowIso;
    }

    await saveAllowlistState(env, state, {
      persistQueueKv: true,
      persistDaemonKv: shouldDispatch,
      nowMs,
    });

    if (shouldDispatch) {
      await runCloudDispatch(env, ctx);
    }

    return jsonResp(
      {
        deduplicated: false,
        ticket: computeTicketView(state, entry, nowMs, env),
      },
      201,
      cors
    );
  }

  if (request.method === 'GET' && path.startsWith('/api/allowlist/ticket/')) {
    const rawId = path.slice('/api/allowlist/ticket/'.length);
    const id = decodeURIComponent(rawId).trim();
    if (!id) {
      return jsonResp({ error: 'ID do ticket inválido.' }, 400, cors);
    }

    const state = await loadAllowlistState(env, nowMs);
    const entry =
      state.queue.find((item) => item.id === id) ??
      state.recent.find((item) => item.id === id);

    if (!entry) {
      return jsonResp({ error: 'Solicitação não encontrada na lista de espera.' }, 404, cors);
    }

    const isEntryActive =
      entry.status === 'queued' ||
      entry.status === 'processing' ||
      entry.status === 'removing_oldest' ||
      entry.status === 'adding_user';

    if (
      isEntryActive &&
      shouldDispatchCloudRunner(env, state, nowMs, 'stale_check')
    ) {
      lastCloudDispatchMs = nowMs;
      state.daemon.lastDispatchedAt = nowIso;
      await saveAllowlistState(env, state, {
        persistQueueKv: false,
        persistDaemonKv: true,
        nowMs,
      });
      await runCloudDispatch(env, ctx);
    }

    return jsonResp({ ticket: computeTicketView(state, entry, nowMs, env) }, 200, cors);
  }

  return jsonResp({ error: 'Rota não encontrada.' }, 404, cors);
}
