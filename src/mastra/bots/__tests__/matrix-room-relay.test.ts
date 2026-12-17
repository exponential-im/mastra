/**
 * Matrix room relay, the gateway side (app ADR-0094), through `MatrixGateway`
 * with a fake Matrix client and a fake app behind `fetch`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MatrixGateway, type MatrixClientLike, type MatrixEventLike, type MatrixRoomLike, type RawMatrixEvent } from '../matrix-gateway.js';
import type { OutboxRow } from '../matrix-room-relay.js';

const BOT = '@zoe:syntro.fi';
const ADA = '@ada:syntro.fi';
const BO = '@bo:syntro.fi';
const TEAM = '!team:syntro.fi';

// ─── The fake app ───────────────────────────────────────────────────────────

let app: {
  mappings: Array<{ mxid: string; userId: string }>;
  rooms: string[];
  rows: OutboxRow[];
  mentionResult: Record<string, unknown>;
  /** Paths that answer with this status instead. */
  fail: Record<string, number>;
  mentions: Array<Record<string, any>>;
  acknowledged: string[];
};

const json = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) }) as unknown as Response;

async function fakeApp(url: unknown, init?: RequestInit): Promise<Response> {
  const path = new URL(String(url)).pathname.replace('/api/matrix-gateway/', '');
  expect((init?.headers as Record<string, string>)['X-Gateway-Secret']).toBe('test-gateway-secret');
  const key = `${init?.method ?? 'GET'} ${path}`;
  if (app.fail[key]) return json({ error: 'no' }, app.fail[key]);
  const body = init?.body ? JSON.parse(init.body as string) : null;
  switch (key) {
    case 'GET mappings':
      return json({ mappings: app.mappings });
    case 'GET assistant-rooms':
      return json({ rooms: app.rooms.map((roomId) => ({ roomId, workspaceId: 'ws-1', projectId: null })) });
    case 'POST room-mentions':
      app.mentions.push(body);
      return json(app.mentionResult);
    case 'GET room-outbox':
      return json({ rows: app.rows });
    case 'POST room-outbox':
      app.acknowledged.push(...body.ids);
      app.rows = app.rows.filter((row) => !body.ids.includes(row.id));
      return json({ acknowledged: body.ids.length });
    default:
      throw new Error(`unexpected request: ${key}`);
  }
}

// ─── The fake homeserver ────────────────────────────────────────────────────

function makeClient(room: MatrixRoomLike, overrides: Partial<MatrixClientLike> = {}) {
  return {
    startClient: vi.fn(async () => {}),
    stopClient: vi.fn(),
    on: vi.fn(),
    getUserId: () => BOT,
    getRooms: vi.fn(() => [room]),
    getRoom: vi.fn((roomId: string) => (roomId === room.roomId ? room : null)),
    createRoom: vi.fn(async () => ({ room_id: '!dm:syntro.fi' })),
    sendTextMessage: vi.fn(async () => ({})),
    sendEvent: vi.fn(async () => ({ event_id: '$sent' })),
    sendTyping: vi.fn(async () => ({})),
    joinRoom: vi.fn(async () => ({})),
    leave: vi.fn(async () => ({})),
    members: vi.fn(async (): Promise<{ chunk: RawMatrixEvent[] }> => ({
      chunk: room.getJoinedMembers().map(({ userId }) => ({ sender: userId, content: { membership: 'join' } })),
    })),
    http: { authedRequest: vi.fn(async (..._args: any[]): Promise<unknown> => ({})) },
    fetchRoomEvent: vi.fn(async (): Promise<RawMatrixEvent> => ({})),
    fetchRelations: vi.fn(async (): Promise<{ chunk: RawMatrixEvent[] }> => ({ chunk: [] })),
    ...overrides,
  } satisfies MatrixClientLike;
}

function makeRoom(members = [BOT, ADA, BO], options: { roomId?: string; membership?: string; encrypted?: boolean } = {}): MatrixRoomLike {
  return {
    roomId: options.roomId ?? TEAM,
    getJoinedMembers: () => members.map((userId) => ({ userId })),
    getMyMembership: () => options.membership ?? 'join',
    getMember: (userId) => ({ rawDisplayName: userId === ADA ? 'Ada' : userId }),
    currentState: { getStateEvents: (type) => (options.encrypted && type === 'm.room.encryption' ? {} : null) },
  };
}

function message(body: string, extra: Record<string, unknown> = {}, options: { id?: string; sender?: string; ts?: number } = {}): MatrixEventLike {
  return {
    getId: () => options.id ?? '$mention',
    getType: () => 'm.room.message',
    getSender: () => options.sender ?? ADA,
    getContent: () => ({ msgtype: 'm.text', body, ...extra }),
    getRoomId: () => TEAM,
    getTs: () => options.ts ?? 1_800_000_000_000,
  };
}

const row = (kind: string, body: string | null, extra: Partial<OutboxRow> = {}): OutboxRow => ({
  id: `row-${kind}`,
  runId: 'run-1',
  roomId: TEAM,
  threadRootEventId: '$root',
  mentionEventId: '$mention',
  kind,
  body,
  ...extra,
});

/** A gateway that has read the app, with Ada paired and the team room linked. */
async function startGateway(client: MatrixClientLike): Promise<MatrixGateway> {
  const gateway = new MatrixGateway(client);
  await gateway.loadMappingsFromApp();
  await gateway.roomRelay.refreshLinkedRooms();
  return gateway;
}

/** Every `type` event the relay sent, read from the requests to the homeserver. */
const sent = (client: MatrixClientLike, type: string) =>
  vi.mocked(client.http.authedRequest).mock.calls.flatMap(([method, path, , content]) => {
    const [, , roomId, action, eventType, txnId] = path.split('/').map(decodeURIComponent);
    return method === 'PUT' && action === 'send' && eventType === type ? [{ roomId, txnId, content }] : [];
  });

/** The text of every message the relay posted, all of them in the given thread. */
function postedInThread(client: MatrixClientLike, rootEventId: string): string[] {
  expect(client.sendTextMessage).not.toHaveBeenCalled();
  expect(client.sendEvent).not.toHaveBeenCalled();
  return sent(client, 'm.room.message').map(({ content }) => {
    expect(content['m.relates_to']).toMatchObject({ rel_type: 'm.thread', event_id: rootEventId });
    return content.body;
  });
}

beforeEach(() => {
  process.env.GATEWAY_SECRET = 'test-gateway-secret';
  app = {
    mappings: [{ mxid: ADA, userId: 'ada' }],
    rooms: [TEAM],
    rows: [],
    mentionResult: { status: 'queued', actionId: 'action-1', actionUrl: 'https://app/actions/action-1' },
    fail: {},
    mentions: [],
    acknowledged: [],
  };
  vi.stubGlobal('fetch', vi.fn(fakeApp));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('tracer', () => {
  it('sends a mention in a linked room to the app, and posts the answer from the outbox in the thread', async () => {
    const room = makeRoom();
    const client = makeClient(room);
    const gateway = await startGateway(client);

    await gateway._handleTimelineEventForTest(message('@zoe what is on the agenda?'), room);

    expect(app.mentions).toEqual([
      {
        roomId: TEAM,
        eventId: '$mention',
        threadRootEventId: '$mention',
        senderMxid: ADA,
        senderName: 'Ada',
        body: '@zoe what is on the agenda?',
        sentAt: 1_800_000_000_000,
        threadMessages: [],
      },
    ]);

    app.rows = [row('succeeded', "**Aria** (Ada's assistant): budget, hiring", { threadRootEventId: '$mention' })];
    await gateway.roomRelay.tick();

    expect(sent(client, 'm.room.message')).toEqual([
      {
        roomId: TEAM,
        txnId: 'outbox-row-succeeded',
        content: {
          msgtype: 'm.text',
          body: "**Aria** (Ada's assistant): budget, hiring",
          format: 'org.matrix.custom.html',
          formatted_body: expect.stringContaining('<strong>Aria</strong>'),
          'm.mentions': {},
          'm.relates_to': {
            rel_type: 'm.thread',
            event_id: '$mention',
            is_falling_back: true,
            'm.in_reply_to': { event_id: '$mention' },
          },
        },
      },
    ]);
    expect(app.acknowledged).toEqual(['row-succeeded']);
    // Nothing outside the thread.
    expect(client.sendTextMessage).not.toHaveBeenCalled();
  });

  it('acknowledges again, and does not post again, when an acknowledgement fails', async () => {
    const client = makeClient(makeRoom());
    const gateway = await startGateway(client);
    app.rows = [row('succeeded', 'done')];
    app.fail['POST room-outbox'] = 503;
    await gateway.roomRelay.tick().catch(() => undefined);
    app.fail = {};
    await gateway.roomRelay.tick();

    expect(sent(client, 'm.room.message')).toHaveLength(1);
    expect(app.acknowledged).toEqual(['row-succeeded']);
  });

  it('reads the outbox every 5 seconds until it is stopped', async () => {
    vi.useFakeTimers();
    const gateway = await startGateway(makeClient(makeRoom()));
    const reads = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/room-outbox')).length;

    gateway.roomRelay.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads()).toBe(3);

    gateway.roomRelay.stop();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reads()).toBe(3);
  });
});

describe('which rooms the bot stays in', () => {
  const invite = { userId: BOT, membership: 'invite', roomId: TEAM };

  it('stays, without a notice, in a room that was linked just before the invite', async () => {
    app.rooms = [];
    const client = makeClient(makeRoom(undefined, { membership: 'invite' }));
    const gateway = await startGateway(client);
    app.rooms = [TEAM];

    await gateway._handleMembershipForTest(invite);

    expect(client.joinRoom).toHaveBeenCalledWith(TEAM);
    expect(client.sendTextMessage).not.toHaveBeenCalled();
    expect(client.leave).not.toHaveBeenCalled();
  });

  it('posts the notice and leaves a multi-user room with no link', async () => {
    app.rooms = ['!other:syntro.fi'];
    const client = makeClient(makeRoom(undefined, { membership: 'invite' }));
    const gateway = await startGateway(client);

    await gateway._handleMembershipForTest(invite);

    expect(client.sendTextMessage).toHaveBeenCalledWith(TEAM, expect.stringContaining('direct messages'));
    expect(client.leave).toHaveBeenCalledWith(TEAM);
  });

  it('counts the members at the homeserver: right after a join the SDK knows only two', async () => {
    app.rooms = [];
    const client = makeClient(makeRoom([ADA, BOT], { membership: 'invite' }), {
      members: vi.fn(async () => ({
        chunk: [
          { content: { membership: 'join' } },
          { content: { membership: 'join' } },
          { content: { membership: 'invite' } },
        ],
      })),
    });
    const gateway = await startGateway(client);
    await gateway._handleMembershipForTest(invite);
    expect(client.leave).toHaveBeenCalledWith(TEAM);
  });

  it('takes an invite that comes while the gateway runs: it has no timestamp', async () => {
    const client = makeClient(makeRoom(undefined, { membership: 'invite' }));
    const gateway = new MatrixGateway(client);
    gateway._setSyncStartedAtForTest(Date.now());
    const stripped = { ...message(''), getType: () => 'm.room.member', getTs: () => undefined };

    await gateway._handleMembershipForTest(invite, stripped);
    expect(client.joinRoom).not.toHaveBeenCalled(); // the initial sync: reconciled after it

    gateway._finishInitialSyncForTest();
    await gateway._handleMembershipForTest(invite, stripped);
    expect(client.joinRoom).toHaveBeenCalledWith(TEAM);
  });

  it.each([{ linked: true }, { linked: false }])('leaves an encrypted room (linked: $linked)', async ({ linked }) => {
    app.rooms = linked ? [TEAM] : [];
    const client = makeClient(makeRoom(undefined, { membership: 'invite', encrypted: true }));
    const gateway = await startGateway(client);

    await gateway._handleMembershipForTest(invite);

    expect(client.leave).toHaveBeenCalledWith(TEAM);
  });

  it('leaves a room it is already in when the room is linked but encrypted', async () => {
    const client = makeClient(makeRoom(undefined, { encrypted: true }));
    const gateway = new MatrixGateway(client);

    await gateway.roomRelay.tick();

    expect(client.leave).toHaveBeenCalledWith(TEAM);
  });

  it('gives a linked room back when it was taken for a DM before the links were known', async () => {
    const room = makeRoom([BOT, ADA]);
    const gateway = new MatrixGateway(makeClient(room));
    await gateway.loadMappingsFromApp();
    gateway.rebuildCanonicalRooms();
    expect(gateway.getMappingByMxid(ADA)?.roomId).toBe(TEAM);

    await gateway.roomRelay.tick();
    expect(gateway.getMappingByMxid(ADA)?.roomId).toBeNull();
  });

  it('decides later, in silence, when the app cannot be read', async () => {
    app.rooms = [];
    app.fail['GET assistant-rooms'] = 503;
    const client = makeClient(makeRoom(undefined, { membership: 'invite' }));
    const gateway = new MatrixGateway(client);

    await gateway._handleMembershipForTest(invite);
    expect(client.sendTextMessage).not.toHaveBeenCalled();
    expect(client.leave).not.toHaveBeenCalled();

    app.fail = {};
    await gateway.roomRelay.tick();
    expect(client.leave).toHaveBeenCalledWith(TEAM);
  });

  it('stops acting in a room when its link is turned off', async () => {
    const room = makeRoom();
    const client = makeClient(room);
    const gateway = await startGateway(client);
    app.mentionResult = { status: 'not_linked' };

    await gateway._handleTimelineEventForTest(message('@zoe one'), room);
    await gateway._handleTimelineEventForTest(message('@zoe two', {}, { id: '$two' }), room);

    expect(app.mentions).toHaveLength(1);
    expect(sent(client, 'm.room.message')).toEqual([]);
    expect(client.leave).not.toHaveBeenCalled();
  });

  it('does not take a linked room with one other member for a DM', async () => {
    const room = makeRoom([BOT, ADA]);
    const client = makeClient(room);
    const gateway = await startGateway(client);

    gateway.rebuildCanonicalRooms();
    await gateway._handleTimelineEventForTest(message('no mention here'), room);

    expect(gateway.getMappingByMxid(ADA)?.roomId).toBeNull();
  });
});

describe('what counts as a mention', () => {
  const pill = { 'm.mentions': { user_ids: [BOT] } };

  it.each([
    ['a pill anywhere in the text', 'can Zoe look at this?', pill],
    ['"@zoe" at the start', '@zoe hi', {}],
    ['"@Zoe:" at the start', '@Zoe: hi', {}],
    ['the full user ID at the start', `${BOT} hi`, {}],
    ['"@zoe" after the quote of a reply', '> <@bo:syntro.fi> the plan\n\n@zoe thoughts?', { 'm.relates_to': { 'm.in_reply_to': { event_id: '$plan' } } }],
  ])('sends %s', async (_name, body, extra) => {
    const room = makeRoom();
    const gateway = await startGateway(makeClient(room));
    await gateway._handleTimelineEventForTest(message(body, extra), room);
    expect(app.mentions).toHaveLength(1);
  });

  it.each([
    ['a message with no mention', 'what does zoe think?', {}],
    ['"@zoe" in the middle of the text', 'ask @zoe about it', {}],
    ['another name that starts with "@zoe"', '@zoey hi', {}],
    ['a person called Zoe on another server', '@zoe:matrix.org hi', {}],
    ['a mention of someone else', 'hi Bo', { 'm.mentions': { user_ids: [BO] } }],
    ['an edit', '* @zoe hi', { ...pill, 'm.relates_to': { rel_type: 'm.replace', event_id: '$old' } }],
    ['a notice from another bot', '@zoe hi', { msgtype: 'm.notice' }],
    ['a file', '@zoe.png', { ...pill, msgtype: 'm.image' }],
  ])('does not send %s', async (_name, body, extra) => {
    const room = makeRoom();
    const client = makeClient(room);
    const gateway = await startGateway(client);
    await gateway._handleTimelineEventForTest(message(body, extra), room);
    expect(app.mentions).toEqual([]);
    expect(client.http.authedRequest).not.toHaveBeenCalled();
  });
});

describe('threads', () => {
  const inThread = { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } };
  const raw = (id: string, sender: string, content: Record<string, unknown>, ts = 1): RawMatrixEvent => ({
    event_id: id,
    sender,
    type: 'm.room.message',
    origin_server_ts: ts,
    content,
  });
  const text = (body: string) => ({ msgtype: 'm.text', body });

  it('sends the thread with a mention, oldest first, up to the mention', async () => {
    const room = makeRoom();
    const client = makeClient(room, {
      fetchRoomEvent: vi.fn(async () => raw('$root', BO, text('Ship on Friday?'), 1)),
      fetchRelations: vi.fn(async () => ({
        chunk: [
          raw('$later', BO, text('after the mention'), 5),
          raw('$mention', ADA, text('@zoe is it safe?'), 4),
          raw('$deleted', BO, {}, 3),
          raw('$reply', ADA, text('The tests are red'), 2),
        ],
      })),
    });
    const gateway = await startGateway(client);

    await gateway._handleTimelineEventForTest(message('@zoe is it safe?', inThread), room);

    expect(client.fetchRelations).toHaveBeenCalledWith(TEAM, '$root', 'm.thread', null, { dir: 'b', limit: 100 });
    expect(app.mentions[0]).toMatchObject({
      eventId: '$mention',
      threadRootEventId: '$root',
      threadMessages: [
        { eventId: '$root', senderMxid: BO, senderName: BO, body: 'Ship on Friday?', sentAt: 1 },
        { eventId: '$reply', senderMxid: ADA, senderName: 'Ada', body: 'The tests are red', sentAt: 2 },
      ],
    });
  });

  it('leaves out what was said after a mention that is not on the page', async () => {
    const room = makeRoom();
    const client = makeClient(room, {
      fetchRoomEvent: vi.fn(async () => raw('$root', BO, text('Ship on Friday?'), 1)),
      fetchRelations: vi.fn(async () => ({
        chunk: [raw('$later', BO, text('after'), 5), raw('$before', BO, text('before'), 3)],
      })),
    });
    const gateway = await startGateway(client);
    await gateway._handleTimelineEventForTest(message('@zoe is it safe?', inThread, { ts: 4 }), room);
    expect(app.mentions[0].threadMessages.map((m: { eventId: string }) => m.eventId)).toEqual(['$root', '$before']);
  });

  it('uses the mention as the root, and reads nothing from the room, outside a thread', async () => {
    const room = makeRoom();
    const client = makeClient(room);
    const gateway = await startGateway(client);
    await gateway._handleTimelineEventForTest(message('@zoe hi'), room);

    expect(app.mentions[0]).toMatchObject({ threadRootEventId: '$mention', threadMessages: [] });
    expect(client.fetchRoomEvent).not.toHaveBeenCalled();
    expect(client.fetchRelations).not.toHaveBeenCalled();
  });

  it('still asks when the thread cannot be read', async () => {
    const room = makeRoom();
    const client = makeClient(room, { fetchRelations: vi.fn(async () => Promise.reject(new Error('502'))) });
    const gateway = await startGateway(client);
    await gateway._handleTimelineEventForTest(message('@zoe is it safe?', inThread), room);

    expect(app.mentions[0]).toMatchObject({ threadRootEventId: '$root', threadMessages: [] });
  });
});

describe('mentions the app does not queue', () => {
  const ask = (gateway: MatrixGateway, room: MatrixRoomLike, id: string, sender = ADA, root?: string) =>
    gateway._handleTimelineEventForTest(
      message('@zoe hi', root ? { 'm.relates_to': { rel_type: 'm.thread', event_id: root } } : {}, { id, sender }),
      room,
    );

  it('replies with the reason of a refusal, once per thread', async () => {
    const room = makeRoom();
    const client = makeClient(room);
    const gateway = await startGateway(client);
    app.mentionResult = { status: 'refused', reason: 'assistant_not_member', message: 'Add Aria to the workspace.' };

    await ask(gateway, room, '$m1', ADA, '$root');
    await ask(gateway, room, '$m2', ADA, '$root');

    expect(postedInThread(client, '$root')).toEqual(['Add Aria to the workspace.']);
  });

  it('points at the Room Action when the thread has one', async () => {
    const room = makeRoom();
    const client = makeClient(room);
    const gateway = await startGateway(client);
    app.mentionResult = { status: 'already_open', actionId: 'a1', actionUrl: 'https://app/actions/a1' };

    await ask(gateway, room, '$m1', ADA, '$root');

    expect(postedInThread(client, '$root')).toEqual([expect.stringContaining('(https://app/actions/a1)')]);
  });

  it('sends an unpaired sender to the pairing page once in the cooldown, counted with the DM reply', async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    const room = makeRoom();
    const client = makeClient(room);
    const gateway = await startGateway(client);
    app.mentionResult = { status: 'unpaired' };

    await ask(gateway, room, '$m1', BO);
    await ask(gateway, room, '$m2', BO);
    expect(postedInThread(client, '$m1')).toEqual([expect.stringContaining('https://www.exponential.im/settings/assistant')]);

    const dm = makeRoom([BOT, BO], { roomId: '!dm:syntro.fi' });
    await gateway._handleTimelineEventForTest(message('hello?', {}, { id: '$dm', sender: BO }), dm);
    expect(client.sendTextMessage).not.toHaveBeenCalled();

    vi.advanceTimersByTime(5 * 60_000 + 1);
    await ask(gateway, room, '$m3', BO);
    expect(sent(client, 'm.room.message')).toHaveLength(2);
  });

  it('takes one event once', async () => {
    const room = makeRoom();
    const gateway = await startGateway(makeClient(room));
    await ask(gateway, room, '$m1');
    await ask(gateway, room, '$m1');
    expect(app.mentions).toHaveLength(1);
  });

  it('asks again when the app fails, and does not call its own Room Action an earlier question', async () => {
    vi.useFakeTimers();
    const room = makeRoom();
    const client = makeClient(room);
    const gateway = await startGateway(client);
    app.fail['POST room-mentions'] = 500;
    const asked = ask(gateway, room, '$m1');
    await vi.advanceTimersByTimeAsync(1_000);
    app.fail = {};
    app.mentionResult = { status: 'already_open', actionId: 'a1', actionUrl: 'https://app/actions/a1' };
    await vi.advanceTimersByTimeAsync(1_000);
    await asked;

    expect(app.mentions).toHaveLength(1);
    expect(postedInThread(client, '$m1')).toEqual([]);
  });

  it('still points at an earlier question of the thread after a retry', async () => {
    vi.useFakeTimers();
    const room = makeRoom();
    const client = makeClient(room);
    const gateway = await startGateway(client);
    app.fail['POST room-mentions'] = 500;
    const asked = ask(gateway, room, '$m1', ADA, '$root');
    await vi.advanceTimersByTimeAsync(1_000);
    app.fail = {};
    app.mentionResult = { status: 'already_open', actionId: 'a1', actionUrl: 'https://app/actions/a1' };
    await vi.advanceTimersByTimeAsync(1_000);
    await asked;
    expect(postedInThread(client, '$root')).toEqual([expect.stringContaining('(https://app/actions/a1)')]);
  });

  it('says so in the thread when the app stays down', async () => {
    vi.useFakeTimers();
    const room = makeRoom();
    const client = makeClient(room);
    const gateway = await startGateway(client);
    app.fail['POST room-mentions'] = 503;
    const asked = ask(gateway, room, '$m1');
    await vi.advanceTimersByTimeAsync(12_000);
    await asked;

    expect(postedInThread(client, '$m1')).toEqual([expect.stringContaining('could not reach Exponential')]);
  });

  it('does not repeat a request the app calls wrong', async () => {
    const room = makeRoom();
    const client = makeClient(room);
    const gateway = await startGateway(client);
    app.fail['POST room-mentions'] = 400;
    await ask(gateway, room, '$m1');
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/room-mentions'))).toHaveLength(1);
  });
});

describe('what a run shows in the room', () => {
  /** A homeserver that keeps the bot's reactions, so they can be read and taken off again. */
  function makeReactingClient(room: MatrixRoomLike, earlier: RawMatrixEvent[] = []) {
    const reactions = [...earlier];
    const client = makeClient(room, {
      fetchRelations: vi.fn(async () => ({ chunk: [...reactions] })),
      http: {
        authedRequest: vi.fn(async (_method: string, path: string, _query: unknown, content: any) => {
          const [, , , action, target] = path.split('/').map(decodeURIComponent);
          if (action === 'redact') reactions.splice(reactions.findIndex((r) => r.event_id === target), 1);
          if (target === 'm.reaction') reactions.push(reaction(`$r${reactions.length}`, BOT, content['m.relates_to'].key));
          return {};
        }),
      },
    });
    return { client, shown: () => reactions.filter((r) => r.sender === BOT).map((r) => (r.content as any)['m.relates_to'].key) };
  }
  const reaction = (id: string, sender: string, key: string): RawMatrixEvent => ({
    event_id: id,
    sender,
    content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$mention', key } },
  });

  it('shows ⏳ while queued, 👀 once claimed, and neither when the answer is there', async () => {
    const { client, shown } = makeReactingClient(makeRoom(), [reaction('$ada', ADA, '👀'), reaction('$plus', BOT, '👍')]);
    const gateway = await startGateway(client);

    app.rows = [row('queued', null)];
    await gateway.roomRelay.tick();
    expect(shown()).toEqual(['👍', '⏳']);

    app.rows = [row('not_claimed', "Ada's Exponential app is not open.")];
    await gateway.roomRelay.tick();
    expect(shown()).toEqual(['👍', '⏳']);

    app.rows = [row('claimed', null)];
    await gateway.roomRelay.tick();
    expect(shown()).toEqual(['👍', '👀']);

    app.rows = [row('waiting_on_owner', 'Aria asks: which budget?')];
    await gateway.roomRelay.tick();
    expect(shown()).toEqual(['👍', '👀']);

    app.rows = [row('succeeded', 'Aria: done')];
    await gateway.roomRelay.tick();
    expect(shown()).toEqual(['👍']);

    expect(postedInThread(client, '$root')).toEqual([
      "Ada's Exponential app is not open.",
      'Aria asks: which budget?',
      'Aria: done',
    ]);
    expect(app.rows).toEqual([]);
  });

  it.each(['failed', 'timed_out'])('posts one message when a run ends as %s', async (kind) => {
    const { client, shown } = makeReactingClient(makeRoom(), [reaction('$eyes', BOT, '👀')]);
    const gateway = await startGateway(client);
    app.rows = [row(kind, 'Aria could not finish')];
    await gateway.roomRelay.tick();
    expect(postedInThread(client, '$root')).toEqual(['Aria could not finish']);
    expect(shown()).toEqual([]);
  });

  it('takes the reaction off, and posts nothing, when a run is cancelled', async () => {
    const { client, shown } = makeReactingClient(makeRoom(), [reaction('$wait', BOT, '⏳')]);
    const gateway = await startGateway(client);
    app.rows = [row('cancelled', null)];
    await gateway.roomRelay.tick();
    expect(shown()).toEqual([]);
    expect(postedInThread(client, '$root')).toEqual([]);
  });

  it('puts the reaction the app returns for a mention on that mention', async () => {
    const room = makeRoom();
    const client = makeClient(room);
    const gateway = await startGateway(client);
    app.mentionResult = { status: 'commented', reaction: '⏳' };
    await gateway._handleTimelineEventForTest(message('@zoe and this?'), room);
    expect(sent(client, 'm.reaction').map(({ content }) => content['m.relates_to'])).toEqual([
      { rel_type: 'm.annotation', event_id: '$mention', key: '⏳' },
    ]);
    expect(postedInThread(client, '$mention')).toEqual([]);
  });

  it('tries a failed post again with the same transaction id, in order, without holding up other runs', async () => {
    const client = makeClient(makeRoom());
    const gateway = await startGateway(client);
    vi.mocked(client.http.authedRequest).mockRejectedValueOnce(new Error('connection lost'));
    app.rows = [row('waiting_on_owner', 'first'), row('succeeded', 'second'), row('failed', 'other run', { runId: 'run-2' })];

    await gateway.roomRelay.tick();
    expect(app.acknowledged).toEqual(['row-failed']);
    await gateway.roomRelay.tick();

    expect(app.acknowledged).toEqual(['row-failed', 'row-waiting_on_owner', 'row-succeeded']);
    expect(sent(client, 'm.room.message').map(({ txnId }) => txnId)).toEqual([
      'outbox-row-waiting_on_owner',
      'outbox-row-failed',
      'outbox-row-waiting_on_owner',
      'outbox-row-succeeded',
    ]);
  });

  it('gives up on a row that the homeserver refuses for good', async () => {
    const client = makeClient(makeRoom());
    const gateway = await startGateway(client);
    vi.mocked(client.http.authedRequest).mockRejectedValueOnce(Object.assign(new Error('M_FORBIDDEN'), { httpStatus: 403 }));
    app.rows = [row('succeeded', 'hi')];
    await gateway.roomRelay.tick();
    expect(app.rows).toEqual([]);
  });

  it.each([
    ['whose link was turned off', () => { app.rooms = []; }, {}],
    ['that is encrypted', () => undefined, { encrypted: true }],
    ['the bot has left', () => undefined, { membership: 'leave' }],
  ])('posts nothing in a room %s', async (_name, change, options) => {
    change();
    const client = makeClient(makeRoom(undefined, options));
    const gateway = await startGateway(client);
    app.rows = [row('succeeded', 'a private answer')];
    await gateway.roomRelay.tick();
    expect(client.http.authedRequest).not.toHaveBeenCalled();
    expect(app.rows).toEqual([]);
  });

  it('keeps a row for a room it is about to join', async () => {
    const gateway = await startGateway(makeClient(makeRoom(undefined, { membership: 'invite' })));
    app.rows = [row('succeeded', 'hi')];
    await gateway.roomRelay.tick();
    expect(app.rows).toHaveLength(1);
  });

  it('leaves the rows in the app while the linked rooms cannot be read', async () => {
    app.fail['GET assistant-rooms'] = 503;
    const client = makeClient(makeRoom());
    const gateway = new MatrixGateway(client);
    app.rows = [row('succeeded', 'hi')];
    await expect(gateway.roomRelay.tick()).rejects.toThrow();
    expect(app.rows).toHaveLength(1);
  });

  it('cuts an answer that is too long for one Matrix event', async () => {
    const client = makeClient(makeRoom());
    const gateway = await startGateway(client);
    app.rows = [row('succeeded', 'é'.repeat(50_000))];
    await gateway.roomRelay.tick();
    const [{ content }] = sent(client, 'm.room.message');
    expect(Buffer.byteLength(JSON.stringify(content))).toBeLessThan(60_001);
    expect(content.body).toContain('The rest is in Exponential');
  });
});
