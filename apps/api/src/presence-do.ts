import { DurableObject } from "cloudflare:workers";
import {
  type PresenceSnapshotMessage,
  type PresenceState,
  type PresenceUpdatedMessage,
  type WorkspaceInvalidated,
} from "@foxban/shared";
import { boardOpenSql } from "./auth";
import { INTERNAL_IS_ADMIN_HEADER, INTERNAL_TIMEZONE_HEADER, INTERNAL_USER_ID_HEADER } from "./internal-headers";
import { REVOKE_SESSIONS_PATH, SessionRevocationSchema, closeRevokedSockets, sessionHashOf } from "./session-revocation";

type SocketAttachment = {
  userId: string;
  timezone: string | null;
  /** An instance Admin opens every board, so sees everyone's presence. */
  isAdmin?: boolean;
  /** SHA-256 of the session cookie the socket was opened with, = `sessions.id` (ADR 0082, 0084); absent on a socket accepted before it existed. */
  sessionHash?: string;
};

/**
 * Presence is shown on a board's member rail, so a viewer sees the people on the boards they can open:
 * each such board's owner and its workspace members (all of them on a Workspace board, only those with a
 * `board_members` row on a Private one). A guest, someone with a `board_members` row but no membership of
 * the board's workspace, is left out: anyone who can open a board may add any account by email, so a guest
 * row is no consent to be watched (ADR 0086). Everyone else on the instance stays hidden, as ADR 0072 keeps
 * member pickers from listing the instance.
 */
const VISIBLE_TO_VIEWER_SQL = `WITH open_boards AS (SELECT b.id, b.owner_id, b.access_mode, b.workspace_id FROM boards b WHERE ${boardOpenSql("b", "?1")})
  SELECT owner_id AS id FROM open_boards
  UNION SELECT wm.user_id FROM open_boards ob JOIN workspace_members wm ON wm.workspace_id = ob.workspace_id
    WHERE ob.access_mode = 'workspace' OR EXISTS (SELECT 1 FROM board_members bm WHERE bm.board_id = ob.id AND bm.user_id = wm.user_id)`;

/** The mirror image of `VISIBLE_TO_VIEWER_SQL`: the viewers among `?1` (a JSON array of ids) who can open a board that shows `?2`, as its owner or as a workspace member on it. */
const VIEWERS_OF_SUBJECT_SQL = `SELECT v.value AS id FROM json_each(?1) v
  WHERE EXISTS (SELECT 1 FROM boards b WHERE ${boardOpenSql("b", "v.value")} AND (b.owner_id = ?2
    OR EXISTS (SELECT 1 FROM workspace_members wm WHERE wm.workspace_id = b.workspace_id AND wm.user_id = ?2
      AND (b.access_mode = 'workspace' OR EXISTS (SELECT 1 FROM board_members bm WHERE bm.board_id = b.id AND bm.user_id = ?2)))))`;

type PresenceRow = {
  userId: string;
  lastSeenAt: number | null;
  timezone: string | null;
};

export class PresenceDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS presence (
          user_id TEXT PRIMARY KEY,
          last_seen_at INTEGER,
          timezone TEXT
        )
      `);
      // A restart (deploy, eviction) drops sockets without running their close handlers, so a user left
      // online would read `lastSeenAt: null` forever. This also runs on every wake from hibernation, including
      // the wake that dispatches a close: a user with any socket here, open or closing, is left to that
      // socket's handler, which stamps and broadcasts the transition.
      ctx.storage.sql.exec(
        `UPDATE presence SET last_seen_at = ?1
          WHERE last_seen_at IS NULL AND user_id NOT IN (SELECT value FROM json_each(?2))`,
        Date.now(),
        JSON.stringify(this.ctx.getWebSockets().flatMap((ws) => this.getAttachment(ws)?.userId ?? [])),
      );
    });
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/internal/workspaces/invalidate") {
      if (request.method !== "POST") return new Response("method not allowed", {status:405});
      const raw:unknown=await request.json().catch(()=>null);
      if(!raw||typeof raw!=="object"||!("targets" in raw)||!Array.isArray(raw.targets))return new Response("invalid request",{status:400});
      // Every frame carries only the contexts its own recipient may know: a move
      // between workspaces must not hand a board id to members who were never
      // invited to it, so the fan-out cannot share one payload.
      const frames=new Map<string,string>();
      for(const target of raw.targets){
        if(!target||typeof target!=="object")return new Response("invalid request",{status:400});
        const entry=target as Record<string,unknown>;
        if(typeof entry.userId!=="string"||!Array.isArray(entry.workspaceIds)||!Array.isArray(entry.boardIds))return new Response("invalid request",{status:400});
        const frame:WorkspaceInvalidated={type:"workspace.invalidated",
          workspaceIds:entry.workspaceIds.filter((id):id is string=>typeof id==="string"),
          boardIds:entry.boardIds.filter((id):id is string=>typeof id==="string")};
        frames.set(entry.userId,JSON.stringify(frame));
      }
      for(const socket of this.ctx.getWebSockets()){
        const attachment=this.getAttachment(socket);
        if(!attachment)continue;
        const encoded=frames.get(attachment.userId);
        if(encoded===undefined)continue;
        try{socket.send(encoded);}catch{}
      }
      return Response.json({ok:true});
    }
    if (url.pathname === REVOKE_SESSIONS_PATH) {
      if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
      const parsed = SessionRevocationSchema.safeParse(await request.json().catch(() => null));
      if (!parsed.success) return new Response("invalid session revocation", { status: 400 });
      return Response.json({ closed: closeRevokedSockets(this.ctx.getWebSockets(), parsed.data) });
    }
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected websocket upgrade", { status: 426 });
    }

    const userId = request.headers.get(INTERNAL_USER_ID_HEADER);
    if (!userId || userId.length > 64) {
      return new Response("invalid user id", { status: 400 });
    }

    const timezoneHeader = request.headers.get(INTERNAL_TIMEZONE_HEADER);
    const timezone = timezoneHeader && timezoneHeader.length > 0 ? timezoneHeader : null;

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);

    const attachment: SocketAttachment = { userId, timezone, isAdmin: request.headers.get(INTERNAL_IS_ADMIN_HEADER) === "true", sessionHash: sessionHashOf(request.headers) };
    server.serializeAttachment(attachment);

    // Upsert SQLite presence row: clear last_seen_at as online-cycle marker and update latest known timezone
    this.ctx.storage.sql.exec(
      `INSERT INTO presence (user_id, last_seen_at, timezone)
       VALUES (?, NULL, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         last_seen_at = NULL,
         timezone = excluded.timezone`,
      userId,
      timezone,
    );

    // Send full snapshot to new socket
    const snapshotFrame = JSON.stringify(await this.getSnapshot(attachment));
    try {
      server.send(snapshotFrame);
    } catch {
      // Socket failed immediately
    }

    // Broadcast that this user is online
    await this.broadcastUser(userId);

    return new Response(null, { status: 101, webSocket: client });
  }

  override webSocketMessage(_ws: WebSocket, _message: string | ArrayBuffer): void {
    // Presence protocol is server-owned; client messages are ignored.
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    const attachment = this.getAttachment(ws);
    const sendable = code === 1000 || (code >= 3000 && code <= 4999);
    try {
      ws.close(sendable ? code : 1000);
    } catch {
      // Ignore errors closing socket
    }

    if (attachment) {
      await this.handleSocketDisconnect(attachment.userId, ws);
    }
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    const attachment = this.getAttachment(ws);
    // Reserved status codes like 1006 cannot be passed to ws.close; use 1011 (internal error) or 1000
    try {
      ws.close(1011, "websocket error");
    } catch {
      // Ignore errors closing socket
    }

    if (attachment) {
      await this.handleSocketDisconnect(attachment.userId, ws);
    }
  }

  private getAttachment(ws: WebSocket): SocketAttachment | null {
    try {
      const data = ws.deserializeAttachment() as SocketAttachment | null;
      if (data && typeof data.userId === "string") {
        return data;
      }
    } catch {
      // Attachment could not be deserialized
    }
    return null;
  }

  private getConnectedUserIds(excludeSocket?: WebSocket): Set<string> {
    const connected = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      // A socket whose close handler is still awaiting D1 is listed too: it no longer counts as online.
      if ((excludeSocket && ws === excludeSocket) || ws.readyState !== WebSocket.OPEN) continue;
      const att = this.getAttachment(ws);
      if (att) {
        connected.add(att.userId);
      }
    }
    return connected;
  }

  private async handleSocketDisconnect(userId: string, closingSocket?: WebSocket): Promise<void> {
    // Check if user still has other open sockets, excluding the one currently closing
    const connected = this.getConnectedUserIds(closingSocket);
    if (!connected.has(userId)) {
      // Check current persisted state: only write and broadcast if not already marked offline
      const row = this.ctx.storage.sql
        .exec<PresenceRow>(
          `SELECT user_id AS userId, last_seen_at AS lastSeenAt, timezone
             FROM presence
            WHERE user_id = ?`,
          userId,
        )
        .toArray()[0];

      // If user row has no last_seen_at, they are transitioning from online to offline
      if (row && row.lastSeenAt === null) {
        const now = Date.now();
        this.ctx.storage.sql.exec(
          `UPDATE presence SET last_seen_at = ? WHERE user_id = ?`,
          now,
          userId,
        );
        await this.broadcastUser(userId, closingSocket);
      }
    }
  }

  private async getSnapshot(viewer: SocketAttachment): Promise<PresenceSnapshotMessage> {
    // Read D1 first: the rows and sockets below then describe one instant, after the await.
    const visible = viewer.isAdmin ? null : await this.visibleTo(viewer.userId);
    const connected = this.getConnectedUserIds();
    const rows = this.ctx.storage.sql
      .exec<PresenceRow>(
        `SELECT user_id AS userId, last_seen_at AS lastSeenAt, timezone
           FROM presence`,
      )
      .toArray()
      .filter((row) => visible === null || visible.has(row.userId));

    const members: PresenceState[] = rows.map((row) => ({
      userId: row.userId,
      online: connected.has(row.userId),
      lastSeenAt: connected.has(row.userId) ? null : row.lastSeenAt,
      timezone: row.timezone,
    }));

    return {
      type: "presence.snapshot",
      members,
    };
  }

  /** The people whose presence `viewerId` may see: themself, and each board's owner and workspace members on a board they can open. Empty when D1 fails: presence is cosmetic, so it fails closed. */
  private async visibleTo(viewerId: string): Promise<Set<string>> {
    try {
      const { results } = await this.env.DB.prepare(VISIBLE_TO_VIEWER_SQL).bind(viewerId).all<{ id: string }>();
      return new Set([viewerId, ...results.map((row) => row.id)]);
    } catch (error) {
      console.warn("[presence] could not read who may see whom:", error instanceof Error ? error.message : error);
      return new Set([viewerId]);
    }
  }

  /**
   * Sends `userId`'s current presence to the sockets allowed to see it. The state is read after the
   * D1 await, so when two changes race, the one that sends last still carries the current state.
   */
  private async broadcastUser(userId: string, excludeSocket?: WebSocket): Promise<void> {
    const sockets = this.ctx.getWebSockets().filter((socket) => socket !== excludeSocket);
    const viewers = new Map(sockets.map((socket) => [socket, this.getAttachment(socket)] as const));
    const askAbout = [...new Set([...viewers.values()].flatMap((att) => (att && !att.isAdmin && att.userId !== userId ? [att.userId] : [])))];
    let allowed = new Set<string>();
    if (askAbout.length > 0) {
      try {
        const { results } = await this.env.DB.prepare(VIEWERS_OF_SUBJECT_SQL).bind(JSON.stringify(askAbout), userId).all<{ id: string }>();
        allowed = new Set(results.map((row) => row.id));
      } catch (error) {
        console.warn("[presence] could not read who may see whom:", error instanceof Error ? error.message : error);
      }
    }

    const row = this.ctx.storage.sql
      .exec<PresenceRow>(
        `SELECT user_id AS userId, last_seen_at AS lastSeenAt, timezone
           FROM presence
          WHERE user_id = ?`,
        userId,
      )
      .toArray()[0];
    const online = this.getConnectedUserIds(excludeSocket).has(userId);
    const frame: PresenceUpdatedMessage = {
      type: "presence.updated",
      member: { userId, online, lastSeenAt: online ? null : (row?.lastSeenAt ?? null), timezone: row?.timezone ?? null },
    };

    const payload = JSON.stringify(frame);
    for (const [socket, att] of viewers) {
      if (!att || !(att.isAdmin || att.userId === userId || allowed.has(att.userId))) continue;
      try {
        socket.send(payload);
      } catch {
        // Broadcast failures are isolated per socket
      }
    }
  }
}
