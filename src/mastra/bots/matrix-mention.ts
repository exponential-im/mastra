/**
 * Reading one room message: is it for the bot, what does it say, and which
 * thread is it in. Pure functions over Matrix event content.
 */

type Content = Record<string, unknown>;

interface RelatesTo {
  rel_type?: unknown;
  event_id?: unknown;
  'm.in_reply_to'?: unknown;
}

const relatesTo = (content: Content): RelatesTo => (content['m.relates_to'] as RelatesTo | null | undefined) ?? {};

// "@zoe", "@Zoe:", "@zoe," — but not "@zoey", "@zoe-2" or "@zoe.smith".
const NAME_AT_START = /^@zoe(?![\w-]|\.\w)/i;
// "@zoe:other.org" is a person on another server.
const USER_ID_AT_START = /^@zoe:[\w-]+(\.[\w-]+)+/i;

/**
 * The text of a message a person wrote, or null for anything else: files,
 * bot notices, redacted messages, and edits (the relay takes a message as it
 * was sent).
 */
export function messageText(content: Content): string | null {
  if (content.msgtype !== 'm.text' || typeof content.body !== 'string') return null;
  const relation = relatesTo(content);
  if (relation.rel_type === 'm.replace') return null;
  // Older clients quote the message they reply to at the top of the body.
  const body = relation['m.in_reply_to'] ? content.body.replace(/^(> .*\n)+\n/, '') : content.body;
  return body.trim() || null;
}

/** True when the message names the bot in `m.mentions`, or starts with "@zoe". */
export function mentionsBot(content: Content, text: string, botUserId: string): boolean {
  const mentioned = (content['m.mentions'] as { user_ids?: unknown } | null | undefined)?.user_ids;
  if (Array.isArray(mentioned) && mentioned.includes(botUserId)) return true;
  const userId = USER_ID_AT_START.exec(text)?.[0];
  return userId ? userId.toLowerCase() === botUserId.toLowerCase() : NAME_AT_START.test(text);
}

/** The root of the thread a message is in, or null when it is in no thread. */
export function threadRootOf(content: Content): string | null {
  const relation = relatesTo(content);
  return relation.rel_type === 'm.thread' && typeof relation.event_id === 'string' ? relation.event_id : null;
}
