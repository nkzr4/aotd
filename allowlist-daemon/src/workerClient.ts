export type AllowlistTicketStatus =
  | 'queued'
  | 'processing'
  | 'removing_oldest'
  | 'adding_user'
  | 'ready'
  | 'failed';

export interface AllowlistEntry {
  id: string;
  name: string;
  email: string;
  createdAt: string;
  status: AllowlistTicketStatus;
  notifyByEmail: boolean;
  emailSent: boolean;
  fastTrack: boolean;
  startedAt?: string;
  removeAt?: string;
  addAt?: string;
  addedAt?: string;
  readyAt?: string;
  completedAt?: string;
  errorMessage?: string;
}

export interface DaemonPollResponse {
  hasPending: boolean;
  activeEntry: AllowlistEntry | null;
  queueLength: number;
  dailyLimitReached?: boolean;
  sessionExpired?: boolean;
  daemon: {
    online: boolean;
    lastSeenAt: string | null;
    reason?: string;
    allowlistCount?: number;
    lastDispatchedAt?: string | null;
  };
}

export interface HeartbeatPayload {
  online: boolean;
  reason?: string;
  allowlistCount?: number;
}

export interface ProgressPayload {
  id: string;
  status: AllowlistTicketStatus;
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
}

export interface AllowlistWorkerClient {
  poll(): Promise<DaemonPollResponse>;
  heartbeat(payload: HeartbeatPayload): Promise<{ ok: boolean; queueLength: number; hasPending: boolean }>;
  claim(allowlistCount?: number): Promise<{ entry: AllowlistEntry | null }>;
  progress(payload: ProgressPayload): Promise<{ ok: boolean; entry: AllowlistEntry }>;
}

export class HttpWorkerAllowlistClient implements AllowlistWorkerClient {
  private readonly baseUrl: string;
  private readonly token: string;

  constructor(baseUrl: string, token: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
  }

  private async requestJson<T>(path: string, init: RequestInit): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(12_000),
    });

    const text = await res.text();
    let parsed: unknown = {};
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { error: text };
      }
    }
    if (!res.ok) {
      const msg =
        typeof (parsed as { error?: unknown }).error === 'string'
          ? (parsed as { error: string }).error
          : `HTTP ${res.status} em ${path}`;
      throw new Error(msg);
    }
    return parsed as T;
  }

  poll(): Promise<DaemonPollResponse> {
    return this.requestJson<DaemonPollResponse>('/api/allowlist/daemon/poll', {
      method: 'GET',
    });
  }

  heartbeat(
    payload: HeartbeatPayload
  ): Promise<{ ok: boolean; queueLength: number; hasPending: boolean }> {
    return this.requestJson('/api/allowlist/daemon/heartbeat', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  claim(allowlistCount?: number): Promise<{ entry: AllowlistEntry | null }> {
    return this.requestJson('/api/allowlist/daemon/claim', {
      method: 'POST',
      body: JSON.stringify(
        typeof allowlistCount === 'number' ? { allowlistCount } : {}
      ),
    });
  }

  progress(payload: ProgressPayload): Promise<{ ok: boolean; entry: AllowlistEntry }> {
    return this.requestJson('/api/allowlist/daemon/progress', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }
}
