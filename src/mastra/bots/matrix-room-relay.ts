import { createLogger } from '../utils/logger.js';
import { markdownToMatrixHtml } from '../utils/matrix-format.js';
import { captureException } from '../utils/sentry.js';
import { AppRequestError, appRequest } from './matrix-app.js';
import type { MatrixClientLike, MatrixEventLike, MatrixRoomLike } from './matrix-gateway.js';
import { mentionsBot, messageText, threadRootOf } from './matrix-mention.js';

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
const MENTION_RETRY_DELAYS_MS = [2_000, 10_000];
const MATRIX_TIMEOUT_MS = 15_000;
const REMEMBERED = 1_000; // events and replies kept in memory to not act on one twice
const MAX_EVENT_BYTES = 60_000;
const MAX_BODY_CHARS = 20_000; // the app's limit for one message
const MAX_NAME_CHARS = 200;
const THREAD_MESSAGES = 100; // the app keeps the newest 8,000 characters, and takes 200 messages at most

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

/** One message of the thread a mention is in, as the app takes it. */
interface ThreadMessage {
  eventId: string;
  senderMxid: string;
  senderName: string | null;
  body: string;
  sentAt: number | null;
}

/**
 * What the app answers to a mention (`RoomMentionResult` in the app):
 * `queued`, `already_open`, `refused`, `unpaired` or `not_linked`. A status
 * this version does not know needs no reply.
 */
export interface MentionResult {
  status: string;
  /** `refused`: why, worded for the room. */
  message?: string;
  /** `already_open`: the thread's Room Action. */
  actionUrl?: string;
  /** A reaction to put on the mention, with any status (the app's V2: ⏳ while a run works). */
  reaction?: string | null;
}

/** The reaction that shows a change of a run. The other kinds are messages. */
const REACTIONS: Record<string, string | undefined> = { queued: '⏳', claimed: '👀' };
const STATUS_REACTIONS = new Set(['⏳', '👀']);
/** The run is over: the mention shows no status any more. */
const FINAL_KINDS = new Set(['succeeded', 'failed', 'timed_out', 'cancelled']);

const PAIRING_REPLY =
  "You haven't connected your Exponential account yet, so I can't take your question.\n\n" +
  'Connect here: https://www.exponential.im/settings/assistant. Then ask again.';
const UNREACHABLE_REPLY = 'I could not reach Exponential, so I did not take this question. Please ask again in a few minutes.';

export class MatrixRoomRelay {
  /** Rooms with an active Assistant link; empty until the app has been read once. */
  private linkedRooms = new Set<string>();
  private linkedRoomsReadAt = 0; // last successful read; 0 = never
  private linkedRoomsRead: Promise<boolean> | null = null;
  /** Rows posted whose acknowledgement failed: acknowledge again, never post again. */
  private readonly postedRows = new Set<string>();
  /** Mentions taken; a sync can deliver one event twice. */
  private readonly takenMentions = new Set<string>();
  /** Replies given: each reason once per sender in a thread. */
  private readonly givenReplies = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;

  constructor(
    private readonly getClient: () => MatrixClientLike | null,
    /** Called by the loop after each successful read of the linked rooms. */
    private readonly onLinkedRooms: () => Promise<void>,
    /** True when this sender may get pairing instructions now (shared cooldown with the DM reply). */
    private readonly mayInstruct: (mxid: string) => boolean,
    /** The room rule: linked, and not encrypted. */
    private readonly mayPostIn: (room: MatrixRoomLike) => boolean,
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
    const botUserId = this.getClient()?.getUserId();
    const text = messageText(content);
    if (!eventId || !sender || !botUserId || !text) return;
    if (!mentionsBot(content, text, botUserId)) return;
    if (!addNew(this.takenMentions, eventId)) return;

    const rootEventId = threadRootOf(content);
    const place: RelayPlace = {
      roomId: room.roomId,
      threadRootEventId: rootEventId ?? eventId,
      mentionEventId: eventId,
    };
    const mention = {
      roomId: place.roomId,
      eventId,
      threadRootEventId: place.threadRootEventId,
      senderMxid: sender,
      senderName: displayName(room, sender),
      body: text.slice(0, MAX_BODY_CHARS),
      sentAt: event.getTs(),
      threadMessages: rootEventId ? await this.readThread(room, rootEventId, event) : [],
    };
    let result: MentionResult;
    try {
      result = await this.sendMention(mention);
    } catch (error) {
      logger.error(`❌ Mention ${eventId} in ${place.roomId} was not taken:`, error);
      captureException(error, { operation: 'matrixRoomRelay.sendMention' });
      await this.reply(place, UNREACHABLE_REPLY);
      return;
    }
    logger.info(`📨 Mention ${eventId} in ${place.roomId}: ${result.status}`);
    if (result.reaction) await this.react(place, result.reaction);
    await this.answerMention(place, sender, result);
  }

  /** Ask the app, again when it fails: it finishes a mention that it took only in part. */
  private async sendMention(body: Record<string, unknown>): Promise<MentionResult> {
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await appRequest<MentionResult>('/api/matrix-gateway/room-mentions', {
          timeoutMs: MENTION_TIMEOUT_MS,
          body,
        });
        // After a lost response, "already open" can be this mention's own Room
        // Action. It surely is when the mention started the thread.
        const startedThread = body.threadRootEventId === body.eventId;
        return attempt > 0 && startedThread && result.status === 'already_open' ? { status: 'queued' } : result;
      } catch (error) {
        const delay = MENTION_RETRY_DELAYS_MS[attempt];
        if (delay === undefined || (error instanceof AppRequestError && error.isPermanent)) throw error;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  /** Reply in the thread when no run will answer. The outbox answers for `queued`. */
  private async answerMention(place: RelayPlace, sender: string, result: MentionResult): Promise<void> {
    switch (result.status) {
      case 'not_linked': // turned off since the last read
        this.linkedRooms.delete(place.roomId);
        return;
      case 'unpaired':
        if (this.mayInstruct(sender)) await this.reply(place, PAIRING_REPLY);
        return;
      case 'refused':
        return this.replyOnce(place, sender, result.message ?? 'I cannot take this question.');
      case 'already_open':
        return this.replyOnce(
          place,
          sender,
          'I already have a question of yours in this thread' +
            `${result.actionUrl ? `: [Open the Action](${result.actionUrl})` : ''}. To ask something else, start a new thread.`,
        );
    }
  }

  private async replyOnce(place: RelayPlace, sender: string, text: string): Promise<void> {
    const key = [place.roomId, place.threadRootEventId, sender, text].join('\n');
    if (addNew(this.givenReplies, key)) await this.reply(place, text);
  }

  private reply(place: RelayPlace, text: string): Promise<void> {
    return this.postInThread(place, text, `reply-${place.mentionEventId}`);
  }

  /** The thread's messages before the mention, oldest first. Nothing else in the room is read. */
  private async readThread(room: MatrixRoomLike, rootEventId: string, mention: MatrixEventLike): Promise<ThreadMessage[]> {
    const client = this.getClient();
    if (!client) return [];
    try {
      const [root, replies] = await Promise.all([
        client.fetchRoomEvent(room.roomId, rootEventId),
        client.fetchRelations(room.roomId, rootEventId, 'm.thread', null, { dir: 'b', limit: THREAD_MESSAGES }),
      ]);
      const mentionAt = replies.chunk.findIndex((reply) => reply.event_id === mention.getId());
      const earlier =
        mentionAt >= 0
          ? replies.chunk.slice(mentionAt + 1)
          : // Not on this page: go by the time, so nothing said after the question comes with it.
            replies.chunk.filter((reply) => (reply.origin_server_ts ?? Infinity) <= (mention.getTs() ?? 0));
      return [...earlier, root].reverse().flatMap((event) => {
        const body = messageText(event.content ?? {});
        if (!body || !event.event_id || !event.sender) return [];
        return {
          eventId: event.event_id,
          senderMxid: event.sender,
          senderName: displayName(room, event.sender),
          body: body.slice(0, MAX_BODY_CHARS),
          sentAt: event.origin_server_ts ?? null,
        };
      });
    } catch (error) {
      // The question still goes out: an answer without the context beats none.
      logger.error(`❌ Could not read thread ${rootEventId} in ${room.roomId}:`, error);
      captureException(error, { operation: 'matrixRoomRelay.readThread' });
      return [];
    }
  }

  // ─── Room outbox ────────────────────────────────────────────────────────

  /** Read the outbox every 5 seconds until `stop()`. One read at a time. */
  start(): void {
    if (this.running) return;
    this.running = true;
    let failing = false;
    const loop = async () => {
      const startedAt = Date.now();
      try {
        await this.tick();
        if (failing) logger.info('✅ The Room outbox is read again');
        failing = false;
      } catch (error) {
        // Once per outage: the loop comes back every 5 seconds.
        if (!failing) logger.error('❌ The Room outbox cannot be read:', error);
        failing = true;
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

  /** One pass: read the linked rooms when due, then post and acknowledge each waiting row. */
  async tick(): Promise<void> {
    if (Date.now() - this.linkedRoomsReadAt >= LINKED_ROOMS_MAX_AGE_MS) {
      // Without the list we do not know where we may speak. The rows wait in the app.
      if (!(await this.refreshLinkedRooms())) throw new Error('the linked rooms could not be read');
      await this.onLinkedRooms();
    }

    const { rows } = await appRequest<{ rows?: OutboxRow[] }>('/api/matrix-gateway/room-outbox');
    // A row for a room we do not know as linked is dropped, so be sure first.
    if (rows?.some((row) => !this.isLinked(row.roomId))) {
      if (!(await this.refreshLinkedRooms())) throw new Error('the linked rooms could not be read');
      await this.onLinkedRooms();
    }
    const blockedRuns = new Set<string>(); // a run's rows are posted in order
    for (const row of rows ?? []) {
      if (blockedRuns.has(row.runId)) continue;
      if (!this.postedRows.has(row.id)) {
        try {
          await this.deliver(row);
        } catch (error) {
          if (!isRefusedByMatrix(error)) {
            logger.warn(`⚠️ Outbox row ${row.id} (${row.kind}) was not posted, trying again:`, error);
            blockedRuns.add(row.runId);
            continue;
          }
          // It would be refused every time, and hold up the rows behind it.
          logger.error(`❌ Outbox row ${row.id} (${row.kind}) was refused by the homeserver:`, error);
          captureException(error, { operation: 'matrixRoomRelay.deliver' });
        }
        this.postedRows.add(row.id);
      }
      await appRequest('/api/matrix-gateway/room-outbox', { body: { ids: [row.id] } });
      this.postedRows.delete(row.id);
    }
  }

  /** Show one change of a run: its message in the thread, and the reaction on the mention. */
  private async deliver(row: OutboxRow): Promise<void> {
    const room = this.getClient()?.getRoom(row.roomId);
    // Invited back, and about to join: the row waits for the next read.
    if (room?.getMyMembership() === 'invite') throw new Error(`not in ${row.roomId} yet`);
    if (!room || room.getMyMembership() !== 'join' || !this.mayPostIn(room)) {
      logger.info(`🔇 Outbox row ${row.id} (${row.kind}) not posted: ${row.roomId} is not a linked room we are in`);
      return;
    }
    // The transaction id is the row's: when the gateway stops between the post
    // and its acknowledgement, the homeserver drops the second post.
    if (row.body) await this.postInThread(row, row.body, `outbox-${row.id}`);

    const reaction = REACTIONS[row.kind];
    if (reaction) await this.react(row, reaction);
    if (reaction || FINAL_KINDS.has(row.kind)) await this.clearReactions(row, reaction);
  }

  /** React to the mention. The transaction id makes a repeat harmless. */
  private async react(place: RelayPlace, key: string): Promise<void> {
    await this.sendEvent(
      place.roomId,
      'm.reaction',
      { 'm.relates_to': { rel_type: 'm.annotation', event_id: place.mentionEventId, key } },
      `react-${place.mentionEventId}-${key}`,
    );
  }

  /**
   * Take the bot's other status reactions off the mention. Read from the
   * homeserver, so it also finds those of an earlier gateway process. Best
   * effort: a reaction left behind must not hold up the answer.
   */
  private async clearReactions(place: RelayPlace, keep?: string): Promise<void> {
    const client = this.getClient();
    if (!client) return;
    try {
      const { chunk } = await client.fetchRelations(place.roomId, place.mentionEventId, 'm.annotation', 'm.reaction', {
        dir: 'b',
        limit: 100,
      });
      for (const event of chunk) {
        const key = (event.content?.['m.relates_to'] as { key?: string } | undefined)?.key;
        if (!event.event_id || event.sender !== client.getUserId()) continue;
        if (!key || key === keep || !STATUS_REACTIONS.has(key)) continue;
        await this.put(['rooms', place.roomId, 'redact', event.event_id, `clear-${event.event_id}`], {});
      }
    } catch (error) {
      logger.warn(`⚠️ Could not clear the reactions on ${place.mentionEventId}:`, error);
    }
  }

  /** The only way the relay speaks: in the thread of the mention. */
  private async postInThread(place: RelayPlace, markdown: string, txnId: string): Promise<void> {
    let text = markdown;
    let content = threadMessageContent(place, text);
    // Matrix refuses an event over 64 KB, and the text is in it twice.
    while (Buffer.byteLength(JSON.stringify(content)) > MAX_EVENT_BYTES) {
      text = text.slice(0, Math.floor(text.length * 0.8)).replace(/[\uD800-\uDBFF]$/, ''); // not half an emoji
      content = threadMessageContent(place, `${text}…\n\n_The rest is in Exponential: this message is too long for Matrix._`);
    }
    await this.sendEvent(place.roomId, 'm.room.message', content, txnId);
  }

  /**
   * Send one event. Not the SDK's `sendEvent`: that refuses a transaction id
   * it has seen, so a send that failed could only be repeated as a new message.
   */
  private async sendEvent(
    roomId: string,
    type: 'm.room.message' | 'm.reaction',
    content: Record<string, unknown>,
    txnId: string,
  ): Promise<void> {
    await this.put(['rooms', roomId, 'send', type, txnId], content);
  }

  private async put(path: string[], body: Record<string, unknown>): Promise<void> {
    const client = this.getClient();
    if (!client) throw new Error('Matrix client is not connected');
    await client.http.authedRequest('PUT', `/${path.map(encodeURIComponent).join('/')}`, undefined, body, {
      localTimeoutMs: MATRIX_TIMEOUT_MS,
    });
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function threadMessageContent(place: RelayPlace, markdown: string): Record<string, unknown> {
  let html: string | null = null;
  try {
    html = markdownToMatrixHtml(markdown);
  } catch (error) {
    captureException(error, { operation: 'matrixRoomRelay.render' }); // plain text still goes out
  }
  return {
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
  };
}

/**
 * True when the homeserver refused a request for good (the bot may not write
 * there, the event is not valid). A rate limit, a rejected token, a server
 * error or a lost connection can pass, so those are tried again.
 */
function isRefusedByMatrix(error: unknown): boolean {
  const status = (error as { httpStatus?: unknown } | null)?.httpStatus;
  return typeof status === 'number' && status >= 400 && status < 500 && ![401, 408, 429].includes(status);
}

/** Add a value to a set that keeps its newest entries. False when it was there. */
function addNew(set: Set<string>, value: string): boolean {
  if (set.has(value)) return false;
  set.add(value);
  if (set.size > REMEMBERED) set.delete(set.values().next().value!);
  return true;
}

function displayName(room: MatrixRoomLike, mxid: string): string | null {
  const name = room.getMember?.(mxid)?.rawDisplayName?.trim();
  return name ? name.slice(0, MAX_NAME_CHARS) : null;
}
