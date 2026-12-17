import { createLogger } from '../utils/logger.js';
import { markdownToMatrixHtml } from '../utils/matrix-format.js';
import { captureException } from '../utils/sentry.js';
import { appRequest } from './matrix-app.js';
import type { MatrixClientLike, MatrixEventLike, MatrixRoomLike } from './matrix-gateway.js';

/**
 * Matrix room relay, the gateway side (app ADR-0094).
 *
 * In a multi-user room with an Assistant link, a `@zoe` mention goes to the
 * app, which queues a run by the sender's own Assistant. The app writes each
 * change of that run to the Room outbox; this module reads the outbox and
 * posts each row in the mention's thread. The rows wait in the app, so a
 * gateway restart loses nothing.
 */

const logger = createLogger({ name: 'MatrixRoomRelay', level: 'info' });

const OUTBOX_INTERVAL_MS = 5_000;
const OUTBOX_MIN_PAUSE_MS = 250; // after a read that itself took the whole interval
const LINKED_ROOMS_MAX_AGE_MS = 15_000; // how long a room acts on a link that was just turned off
const MENTION_TIMEOUT_MS = 30_000; // a first mention may create the sender's Assistant
const MAX_BODY_CHARS = 20_000; // the app's limit for one message
const MAX_NAME_CHARS = 200;

/** Where in a room the relay posts: always the thread of one mention. */
export interface RelayPlace {
  roomId: string;
  threadRootEventId: string;
  mentionEventId: string;
}

/** One Room outbox row, as the app returns it. */
export interface OutboxRow extends RelayPlace {
  id: string;
  runId: string;
  kind: string;
  body: string | null;
}

/** What the app answers to a mention (`RoomMentionResult` in the app). */
export interface MentionResult {
  status: string;
}

export class MatrixRoomRelay {
  /** Rooms with an active Assistant link; empty until the app has been read once. */
  private linkedRooms = new Set<string>();
  private linkedRoomsReadAt = 0; // last successful read; 0 = never
  private linkedRoomsRead: Promise<boolean> | null = null;
  /** Rows posted whose acknowledgement failed: acknowledge again, never post again. */
  private readonly postedRows = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;

  constructor(
    private readonly getClient: () => MatrixClientLike | null,
    /** Called by the loop after each successful read of the linked rooms. */
    private readonly onLinkedRooms: () => Promise<void>,
  ) {}

  // ─── Linked rooms ───────────────────────────────────────────────────────

  isLinked(roomId: string): boolean {
    return this.linkedRooms.has(roomId);
  }

  /** Read the rooms with an Assistant link. False when the app could not be read: the old list stays. */
  refreshLinkedRooms(): Promise<boolean> {
    this.linkedRoomsRead ??= this.readLinkedRooms().finally(() => {
      this.linkedRoomsRead = null;
    });
    return this.linkedRoomsRead;
  }

  private async readLinkedRooms(): Promise<boolean> {
    try {
      const { rooms } = await appRequest<{ rooms?: Array<{ roomId: string }> }>(
        '/api/matrix-gateway/assistant-rooms',
      );
      if (!Array.isArray(rooms)) throw new Error('assistant-rooms response had no rooms array');
      this.linkedRooms = new Set(rooms.map((room) => room.roomId));
      this.linkedRoomsReadAt = Date.now();
      return true;
    } catch (error) {
      logger.warn('⚠️ Could not read the linked rooms:', error);
      return false;
    }
  }

  // ─── Mentions ───────────────────────────────────────────────────────────

  /** A message in a linked room. Only a mention of the bot leaves the gateway. */
  async handleRoomMessage(event: MatrixEventLike, room: MatrixRoomLike): Promise<void> {
    const content = event.getContent();
    const eventId = event.getId();
    const sender = event.getSender();
    if (!eventId || !sender || content.msgtype !== 'm.text' || typeof content.body !== 'string') return;
    if (!/^@zoe\b/i.test(content.body)) return;

    const place: RelayPlace = { roomId: room.roomId, threadRootEventId: eventId, mentionEventId: eventId };
    const result = await appRequest<MentionResult>('/api/matrix-gateway/room-mentions', {
      timeoutMs: MENTION_TIMEOUT_MS,
      body: {
        roomId: place.roomId,
        eventId,
        threadRootEventId: place.threadRootEventId,
        senderMxid: sender,
        senderName: displayName(room, sender),
        body: content.body.slice(0, MAX_BODY_CHARS),
        sentAt: event.getTs(),
        threadMessages: [],
      },
    });
    if (result.status === 'not_linked') this.linkedRooms.delete(place.roomId); // turned off since the last read
    logger.info(`📨 Mention ${eventId} in ${place.roomId}: ${result.status}`);
  }

  // ─── Room outbox ────────────────────────────────────────────────────────

  /** Read the outbox every 5 seconds until `stop()`. One read at a time. */
  start(): void {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      const startedAt = Date.now();
      try {
        await this.tick();
      } catch (error) {
        logger.error('❌ Room outbox read failed:', error);
      }
      if (!this.running) return;
      const pause = Math.max(OUTBOX_MIN_PAUSE_MS, OUTBOX_INTERVAL_MS - (Date.now() - startedAt));
      this.timer = setTimeout(() => void loop(), pause);
    };
    void loop();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** One pass: refresh the linked rooms when due, then post and acknowledge each waiting row. */
  async tick(): Promise<void> {
    if (Date.now() - this.linkedRoomsReadAt >= LINKED_ROOMS_MAX_AGE_MS) {
      if (await this.refreshLinkedRooms()) await this.onLinkedRooms();
    }

    const { rows } = await appRequest<{ rows?: OutboxRow[] }>('/api/matrix-gateway/room-outbox');
    for (const row of rows ?? []) {
      if (!this.postedRows.has(row.id)) {
        await this.deliver(row);
        this.postedRows.add(row.id);
      }
      await appRequest('/api/matrix-gateway/room-outbox', { body: { ids: [row.id] } });
      this.postedRows.delete(row.id);
    }
  }

  private async deliver(row: OutboxRow): Promise<void> {
    // The transaction id is the row's: when the gateway stops between the post
    // and its acknowledgement, the homeserver drops the second post.
    if (row.body) await this.postInThread(row, row.body, `outbox-${row.id}`);
  }

  /** The only way the relay speaks: in the thread of the mention. */
  private async postInThread(place: RelayPlace, markdown: string, txnId?: string): Promise<void> {
    const client = this.getClient();
    if (!client) throw new Error('Matrix client is not connected');
    let html: string | null = null;
    try {
      html = markdownToMatrixHtml(markdown);
    } catch (error) {
      captureException(error, { operation: 'matrixRoomRelay.render' }); // plain text still goes out
    }
    await client.sendEvent(
      place.roomId,
      'm.room.message',
      {
        msgtype: 'm.text',
        body: markdown,
        ...(html ? { format: 'org.matrix.custom.html', formatted_body: html } : {}),
        // An answer that contains "@room" or a user id must not ping anyone.
        'm.mentions': {},
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: place.threadRootEventId,
          is_falling_back: true,
          'm.in_reply_to': { event_id: place.mentionEventId },
        },
      },
      txnId,
    );
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function displayName(room: MatrixRoomLike, mxid: string): string | null {
  const name = room.getMember?.(mxid)?.rawDisplayName?.trim();
  return name ? name.slice(0, MAX_NAME_CHARS) : null;
}
