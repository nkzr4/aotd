import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AllowlistTicketView } from '../../types';
import {
  ALLOWLIST_TICKET_KEY,
  clearAllowlistTicket,
  loadAllowlistTicket,
  saveAllowlistTicket,
} from '../storage';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function makeTicket(overrides: Partial<AllowlistTicketView> = {}): AllowlistTicketView {
  return {
    id: 'ticket-123',
    name: 'Maria Silva',
    email: 'maria@example.com',
    status: 'queued',
    position: 1,
    queueLength: 1,
    daemonOnline: true,
    notifyByEmail: false,
    emailSent: false,
    fastTrack: false,
    createdAt: '2026-12-05T12:00:00.000Z',
    estimatedReadyAt: '2026-12-05T12:05:00.000Z',
    ...overrides,
  };
}

describe('allowlist frontend storage and apiClient', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('persists, loads, and clears allowlist ticket in localStorage', () => {
    expect(loadAllowlistTicket()).toBeNull();

    const ticket = makeTicket();
    saveAllowlistTicket(ticket);
    expect(loadAllowlistTicket()).toEqual(ticket);

    localStorage.setItem(ALLOWLIST_TICKET_KEY, '{invalid-json');
    expect(loadAllowlistTicket()).toBeNull();

    saveAllowlistTicket(ticket);
    clearAllowlistTicket();
    expect(loadAllowlistTicket()).toBeNull();
  });

  it('fetches allowlist status, submits waitlist request, and polls ticket via apiClient', async () => {
    vi.stubEnv('VITE_API_BASE_URL', 'https://worker.example/');
    vi.resetModules();

    const sampleTicket = makeTicket({ position: 2, queueLength: 2 });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            daemonOnline: true,
            queueLength: 1,
            maxQueueSize: 20,
            allowlistCount: 5,
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            deduplicated: false,
            ticket: sampleTicket,
          }),
          { status: 201 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ticket: { ...sampleTicket, status: 'ready', position: 0 },
          }),
          { status: 200 }
        )
      );
    vi.stubGlobal('fetch', fetchMock);

    const {
      fetchAllowlistServiceStatus,
      submitAllowlistRequest,
      fetchAllowlistTicket,
    } = await import('../apiClient');

    const status = await fetchAllowlistServiceStatus();
    expect(status).toEqual({
      daemonOnline: true,
      queueLength: 1,
      maxQueueSize: 20,
      allowlistCount: 5,
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://worker.example/api/allowlist/status',
      expect.objectContaining({ method: 'GET' })
    );

    const submitted = await submitAllowlistRequest({
      name: 'Maria Silva',
      email: 'maria@example.com',
      website: '',
    });
    expect(submitted.deduplicated).toBe(false);
    expect(submitted.ticket).toEqual(sampleTicket);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://worker.example/api/allowlist/request',
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const polled = await fetchAllowlistTicket('ticket-123');
    expect(polled.status).toBe('ready');
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      'https://worker.example/api/allowlist/ticket/ticket-123',
      expect.objectContaining({ method: 'GET' })
    );
  });

  it('throws ApiHttpError with server message and code when waitlist request fails', async () => {
    vi.stubEnv('VITE_API_BASE_URL', 'https://worker.example');
    vi.resetModules();

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: 'WAITLIST_COOLDOWN',
            error: 'Aguarde 5 min antes de solicitar novamente.',
          }),
          { status: 429 }
        )
      )
    );

    const { ApiHttpError, submitAllowlistRequest } = await import('../apiClient');

    await expect(
      submitAllowlistRequest({ name: 'Maria', email: 'maria@example.com' })
    ).rejects.toMatchObject({
      name: 'Error',
      status: 429,
      code: 'WAITLIST_COOLDOWN',
      message: 'Aguarde 5 min antes de solicitar novamente.',
    });
    expect(ApiHttpError).toBeDefined();
  });
});
