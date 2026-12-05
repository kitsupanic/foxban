/**
 * The one place the web app opens a socket. The board and presence sockets use only this surface,
 * so the demo build can alias this module to an in-browser fake (ADR 0132). The normal build hands
 * back the platform WebSocket.
 */
export interface AppSocket {
  readonly readyState: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/** `readyState` of an open socket (WebSocket.OPEN). */
export const SOCKET_OPEN = 1;

export function openSocket(url: string): AppSocket {
  return new WebSocket(url);
}
