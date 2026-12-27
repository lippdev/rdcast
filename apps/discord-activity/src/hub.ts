// Cliente HTTP do Hub privado do RdCast (`/api/hub/*`).
// A chave secreta viaja no fragmento da URL (`#chave=...`), nunca na query string,
// e é enviada nas chamadas de API via `Authorization: Bearer`.

import type { ErrorCode, Participant } from './protocol';

export interface HubStream {
  id: string;
  sharerName?: string;
  state: 'live' | 'paused';
  viewers: number;
}

export interface HubRoom {
  id: string;
  name: string;
  isDefault: boolean;
  state: 'idle' | 'live' | 'paused' | 'closed';
  viewers: number;
  maxViewers: number;
  createdAt: number;
  sharerName?: string;
  participants: Participant[];
  streams: HubStream[];
}

export interface HubOverview {
  hubName: string;
  defaultRoomId: string;
  maxRooms: number;
  maxStreamsPerRoom: number;
  maxViewersPerRoom: number;
  maxPublisherKbps: number;
  rooms: HubRoom[];
}

export interface HubJoined {
  viewerToken: string;
  room: HubRoom;
}

export interface HubShare {
  streamId: string;
  streamRoomId: string;
  publisherToken: string;
  wsPath: string;
  room: HubRoom;
}

export interface HubWatchStream {
  streamId: string;
  viewerToken: string;
}

export class HubApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode | null,
    message: string,
  ) {
    super(message);
  }
}

const HUB_KEY_STORAGE = 'rdcast.hubKey';
const DISPLAY_NAME_STORAGE = 'rdcast.displayName';

export function extractHubKeyFromHash(hash: string): string | null {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const raw = params.get('chave') ?? params.get('key') ?? params.get('hub');
  if (!raw) return null;
  const trimmed = raw.trim();
  return trimmed.length >= 16 ? trimmed : null;
}

export function loadSavedHubKey(): string | null {
  try {
    return localStorage.getItem(HUB_KEY_STORAGE);
  } catch {
    return null;
  }
}

export function saveHubKey(key: string | null): void {
  try {
    if (key) localStorage.setItem(HUB_KEY_STORAGE, key);
    else localStorage.removeItem(HUB_KEY_STORAGE);
  } catch {
    // Opcional em navegação privada restrita.
  }
}

export function buildPrivateLink(key: string): string {
  return `${location.origin}/#chave=${encodeURIComponent(key)}`;
}

export function loadDisplayName(): string {
  try {
    return localStorage.getItem(DISPLAY_NAME_STORAGE) ?? localStorage.getItem('vellcast.guestName') ?? '';
  } catch {
    return '';
  }
}

export function saveDisplayName(name: string): void {
  try {
    localStorage.setItem(DISPLAY_NAME_STORAGE, name);
  } catch {
    // Opcional.
  }
}

async function hubResponse(key: string, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${key}`);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(path, {
    ...init,
    headers,
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (!res.ok) {
    let code: ErrorCode | null = null;
    let msg = `Erro HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { code?: ErrorCode; message?: string };
      code = body.code ?? null;
      if (body.message) msg = body.message;
    } catch {
      // Sem corpo JSON.
    }
    throw new HubApiError(res.status, code, msg);
  }
  return res;
}

async function hubFetch<T>(key: string, path: string, init: RequestInit = {}): Promise<T> {
  const res = await hubResponse(key, path, init);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export async function fetchDesktopApp(key: string): Promise<Blob> {
  const res = await hubResponse(key, '/api/hub/desktop/download', { cache: 'no-store' });
  const file = await res.blob();
  if (await file.slice(0, 2).text() !== 'MZ') {
    throw new Error('Executável inválido');
  }
  return file;
}

export function fetchHub(key: string, signal?: AbortSignal): Promise<HubOverview> {
  return hubFetch<HubOverview>(key, '/api/hub/rooms', { signal, cache: 'no-store' });
}

export function createHubRoom(key: string, name: string): Promise<HubRoom> {
  return hubFetch<HubRoom>(key, '/api/hub/rooms', {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
}

export function deleteHubRoom(key: string, id: string): Promise<void> {
  return hubFetch<void>(key, `/api/hub/rooms/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export function joinHubRoom(key: string, id: string, name?: string): Promise<HubJoined> {
  return hubFetch<HubJoined>(key, `/api/hub/rooms/${encodeURIComponent(id)}/join`, {
    method: 'POST',
    body: JSON.stringify(name ? { name } : {}),
  });
}

export function shareHubRoom(key: string, id: string, name?: string): Promise<HubShare> {
  return hubFetch<HubShare>(key, `/api/hub/rooms/${encodeURIComponent(id)}/share`, {
    method: 'POST',
    body: JSON.stringify(name ? { name } : {}),
  });
}

export function watchHubStream(
  key: string,
  roomId: string,
  streamId: string,
  name?: string,
): Promise<HubWatchStream> {
  return hubFetch<HubWatchStream>(
    key,
    `/api/hub/rooms/${encodeURIComponent(roomId)}/streams/${encodeURIComponent(streamId)}/watch`,
    {
      method: 'POST',
      body: JSON.stringify(name ? { name } : {}),
    },
  );
}
