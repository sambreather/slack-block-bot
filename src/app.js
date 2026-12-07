// Block Bot for Slack.
//
// Team blocks (see schedule.js):
//  - At the start of each block: pauses notifications (DND) and sets a
//    "Block until 3pm" status for everyone who has connected the bot.
//  - During a block: messages from connected people are held and re-sent
//    automatically, as them, the moment the block ends.
//
// Personal blocks (/block command):
//  - Anyone can block their own time, e.g. "/block 5pm for an hour".
//  - DND + status for them; DMs sent to them are held until their block ends;
//    people who @mention them get a heads-up.
//
// Anything containing the urgent keyword (default "!urgent") goes straight through.
const { App, LogLevel } = require('@slack/bolt');
const { WebClient } = require('@slack/web-api');
const cron = require('node-cron');
const { DateTime } = require('luxon');

const { TZ, BLOCKS, currentBlock, startCrons, endCrons } = require('./schedule');
const { decide, isNewHumanMessage, canHold, isUrgent } = require('./policy');
const { parseBlock, fmtTime, fmtRange } = require('./parse-block');
const store = require('./store');

const BOT_SCOPES = ['chat:write', 'im:write', 'users:read', 'commands', 'channels:read', 'channels:join', 'channels:manage'];
const USER_SCOPES = [
  'chat:write',
  'dnd:write',
  'users.profile:write',
  'channels:history',
  'groups:history',
  'im:history',
  'mpim:history',
  'im:read',
];

const STATUS_EMOJI = process.env.STATUS_EMOJI || ':no_bell:';

const app = new App({
  signingSecret: process.env.SLACK_SIGNING_SECRET,
  clientId: process.env.SLACK_CLIENT_ID,
  clientSecret: process.env.SLACK_CLIENT_SECRET,
  stateSecret: process.env.STATE_SECRET,
  scopes: BOT_SCOPES,
  installationStore: store.installationStore,
  logLevel: LogLevel.INFO,
  installerOptions: {
    userScopes: USER_SCOPES,
    directInstall: true,
    callbackOptions: {
      success: async (installation, _opts, _req, res) => {
        console.log(`Connected ${installation.user?.id} with scopes: ${(installation.user?.scopes || []).join(',')}`);
        // If someone connects mid-block, quiet them straight away.
        if (installation.user?.token) {
          const end = effectiveEnd(installation.user.id);
          if (end) await quietUser(installation.user.id, installation.user.token);
        }
        logRoster().catch(console.error);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(page('You’re connected ✅',
          'Block times will now pause your Slack notifications automatically, and anything you send during a block will be held and delivered when it ends. You can close this tab.'));
      },
      failure: async (error, _opts, req, res) => {
        const q = new URL(req.url, 'http://x').searchParams;
        console.error(`Install failed: ${error.code || error.message}; Slack said: ${q.get('error') || '(nothing)'}`);
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(page('Something went wrong', `The connection didn’t complete${q.get('error') ? ` (Slack said: ${q.get('error')})` : ''}. Please try the link again.`));
      },
    },
  },
  customRoutes: [
    {
      path: '/',
      method: ['GET'],
      handler: (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(page('Block Bot',
          'Running. <a href="/slack/install">Connect your Slack account</a>.'));
      },
    },
    {
      path: '/healthz',
      method: ['GET'],
      handler: (_req, res) => { res.writeHead(200); res.end('ok'); },
    },
  ],
});

require('./add-to-all')(app);

function page(title, body) {
  return `<!doctype html><meta charset="utf-8"><title>${title}</title>
<body style="font-family:system-ui;max-width:520px;margin:15vh auto;padding:0 20px;line-height:1.5">
<h1 style="font-size:1.4rem">${title}</h1><p>${body}</p></body>`;
}

const fmt = fmtTime; // "3pm", "4.30pm"

// Editable wording (set these as Railway variables to change them).
// {time} = when the block ends, {name} = the person who is blocked.
const STATUS_TEXT = process.env.STATUS_TEXT || 'Block until {time}';
const HOLD_MESSAGE = process.env.HOLD_MESSAGE || 'It’s block time, your message will be delivered at {time}. To bypass the block add !urgent to your message.';
const NUDGE_MESSAGE = process.env.NUDGE_MESSAGE || 'It’s block time until {time}, so people may not see your message until then. To bypass the block add !urgent to your message.';
const PERSONAL_HOLD_MESSAGE = process.env.PERSONAL_HOLD_MESSAGE || '{name} is in a block until {time}, your message will be delivered then. To bypass the block add !urgent to your message.';
const PERSONAL_NUDGE_MESSAGE = process.env.PERSONAL_NUDGE_MESSAGE || '{name} is in a block until {time}, so they may not see your message until then.';
const fill = (template, end, name = '') => template.replaceAll('{time}', fmt(end)).replaceAll('{name}', name);

const connectLink = () => `<${publicUrl()}/slack/install|Connect your account>`;

// Pairs of people whose DMs to each other are never held during team blocks.
// Railway variable ALLOW_DMS, e.g. "U06QZTKT7+U0B5PTTGRFH, U111+U222".
const ALLOWED_PAIRS = (process.env.ALLOW_DMS || '')
  .split(',')
  .map((p) => p.split('+').map((x) => x.trim()).filter(Boolean))
  .filter((p) => p.length === 2);

function allowedPartnersOf(userId) {
  return ALLOWED_PAIRS.filter((p) => p.includes(userId)).map((p) => (p[0] === userId ? p[1] : p[0]));
}

// Whole conversations (e.g. a group DM) whose messages are never held during team blocks.
// Railway variable ALLOW_CHANNELS: conversation IDs separated by commas.
const ALLOWED_CHANNELS = new Set((process.env.ALLOW_CHANNELS || '').split(',').map((x) => x.trim()).filter(Boolean));

// DMs paused with "/block pause" for the rest of the current team block.
function activePausedDm(channelId, now = new Date()) {
  const e = store.pausedDms()[channelId];
  return e && Date.parse(e.until) > now.getTime() ? e : null;
}
function inPausedDm(userId, now = new Date()) {
  return Object.values(store.pausedDms()).some((e) => e.users.includes(userId) && Date.parse(e.until) > now.getTime());
}

// ---------------------------------------------------------------------------
// Who is blocked, and until when
// ---------------------------------------------------------------------------
const toDT = (iso) => DateTime.fromISO(iso, { zone: TZ });

/** Active personal blocks right now: [{ userId, block, end }] */
function activePersonal(now = DateTime.now()) {
  const out = [];
  for (const [userId, blocks] of Object.entries(store.personalAll())) {
    for (const block of blocks) {
      const start = toDT(block.start);
      const end = toDT(block.end);
      if (start <= now && now < end) out.push({ userId, block, end });
    }
  }
  return out;
}

/** The latest moment this person should stay quiet until (team or personal), or null. */
function effectiveEnd(userId, now = DateTime.now()) {
  let end = currentBlock(now)?.end || null;
  for (const a of activePersonal(now)) {
    if (a.userId === userId && (!end || a.end > end)) end = a.end;
  }
  return end;
}

// ---------------------------------------------------------------------------
// DND + status
// ---------------------------------------------------------------------------
/** Should this person's notifications be paused right now (by a team or personal block)? */
function shouldBePaused(userId, now = DateTime.now()) {
  if (!effectiveEnd(userId, now)) return false;
  const inPersonal = activePersonal(now).some((a) => a.userId === userId);
  return inPersonal || (!allowedPartnersOf(userId).length && !inPausedDm(userId));
}

async function quietUser(userId, token) {
  const end = effectiveEnd(userId);
  if (!end) return;
  if (urgentWindow.has(userId)) return; // briefly unpaused for an urgent message; re-paused when that ends
  // People in an allowed DM pair keep notifications on during team blocks (so they hear
  // from each other); everyone else's messages to them are still held. A personal block
  // still pauses them as normal.
  const inPersonal = activePersonal().some((a) => a.userId === userId);
  const pause = inPersonal || (!allowedPartnersOf(userId).length && !inPausedDm(userId));
  const client = new WebClient(token);
  const minutes = Math.max(1, Math.ceil(end.diffNow('minutes').minutes));
  try {
    if (pause) await client.dnd.setSnooze({ num_minutes: minutes });
    await client.users.profile.set({
      profile: {
        status_text: fill(STATUS_TEXT, end),
        status_emoji: STATUS_EMOJI,
        status_expiration: Math.floor(end.toSeconds()),
      },
    });
    console.log(`${pause ? 'Quietened' : 'Set status (notifications left on) for'} ${userId} until ${fmt(end)}`);
  } catch (err) {
    console.error(`Could not quieten ${userId}:`, err.data?.error || err.message);
    if (['token_revoked', 'invalid_auth', 'account_inactive'].includes(err.data?.error)) {
      store.removeUser(userId);
    }
  }
}

async function unquietUser(userId, token, { clearStatus = true } = {}) {
  const client = new WebClient(token);
  try {
    await client.dnd.endSnooze();
    console.log(`Unpaused notifications for ${userId}`);
  } catch (err) {
    if (err.data?.error !== 'snooze_not_active') console.error(`endSnooze ${userId}:`, err.data?.error || err.message);
  }
  if (clearStatus) {
    await client.users.profile.set({ profile: { status_text: '', status_emoji: '', status_expiration: 0 } })
      .catch((err) => console.error(`clear status ${userId}:`, err.data?.error || err.message));
  }
}

async function startTeamBlock() {
  const block = currentBlock();
  if (!block) return;
  const users = store.allUsers();
  console.log(`Team block started, ends ${fmt(block.end)}; ${users.length} connected user(s)`);
  await Promise.all(users.map((u) => quietUser(u.userId, u.token)));
}

// When a team block ends, switch DND off for everyone who isn't still in a personal block.
// (Slack's own snooze timer isn't always reliable, so we don't depend on it.)
async function endTeamBlock() {
  const users = store.allUsers();
  console.log(`Team block ended; unpausing ${users.length} connected user(s)`);
  for (const u of users) {
    if (effectiveEnd(u.userId)) await quietUser(u.userId, u.token); // still in a personal block
    else await unquietUser(u.userId, u.token, { clearStatus: false }); // status expires by itself
  }
}

for (const expr of startCrons()) {
  cron.schedule(expr, () => startTeamBlock().catch(console.error), { timezone: TZ });
}
for (const expr of endCrons()) {
  cron.schedule(expr, () => endTeamBlock().catch(console.error), { timezone: TZ });
}

// Personal blocks: start any that are due (checked every 20 seconds).
let ticking = false;
async function tickPersonal() {
  if (ticking) return;
  ticking = true;
  try {
    const now = DateTime.now();
    // Blocks that have just finished: switch DND off (unless something else still applies).
    for (const [userId, blocks] of Object.entries(store.personalAll())) {
      for (const block of blocks) {
        if (!block.started || block.ended || toDT(block.end) > now) continue;
        store.updatePersonalBlock(userId, block.id, (b) => { b.ended = true; });
        const user = store.getUser(userId);
        if (!user) continue;
        console.log(`Personal block ended for ${userId}`);
        if (effectiveEnd(userId, now)) await quietUser(userId, user.token);
        else await unquietUser(userId, user.token, { clearStatus: false });
      }
    }
    store.prunePersonalBlocks(now.toUTC().toISO());
    for (const { userId, block } of activePersonal(now)) {
      if (block.started) continue;
      store.updatePersonalBlock(userId, block.id, (b) => { b.started = true; });
      const user = store.getUser(userId);
      if (!user) continue;
      console.log(`Personal block started for ${userId}, ends ${fmt(toDT(block.end))}`);
      dmChannels.delete(userId); // refresh their DM list
      await quietUser(userId, user.token);
    }
  } catch (err) {
    console.error('Personal block tick failed:', err);
  } finally {
    ticking = false;
  }
}
setInterval(tickPersonal, 20 * 1000);

// ---------------------------------------------------------------------------
// Finding out whether a DM is "to" someone in a personal block
// ---------------------------------------------------------------------------
const dmChannels = new Map(); // userId -> { ids: Map(channelId -> other person), at: ms }

async function dmChannelsOf(userId) {
  const cached = dmChannels.get(userId);
  if (cached && Date.now() - cached.at < 2 * 60 * 1000) return cached.ids;
  const ids = new Map();
  const user = store.getUser(userId);
  if (user && (user.scopes || []).includes('im:read')) {
    try {
      let cursor;
      do {
        const res = await new WebClient(user.token).conversations.list({ types: 'im', limit: 1000, cursor });
        for (const c of res.channels || []) ids.set(c.id, c.user);
        cursor = res.response_metadata?.next_cursor;
      } while (cursor);
    } catch (err) {
      console.error(`Could not list DMs for ${userId}:`, err.data?.error || err.message);
    }
  }
  dmChannels.set(userId, { ids, at: Date.now() });
  return ids;
}

// DM channel -> the two people in it (cached)
const dmMembers = new Map();

/** Who is on the other end of a DM from the sender's point of view, if we can tell. */
async function otherPartyOf(event) {
  const known = dmMembers.get(event.channel);
  if (known) return known.find((u) => u !== event.user) || null;
  const sender = store.getUser(event.user);
  if (sender && (sender.scopes || []).includes('im:read')) {
    try {
      const { channel } = await new WebClient(sender.token).conversations.info({ channel: event.channel });
      if (channel?.user) {
        dmMembers.set(event.channel, [event.user, channel.user]);
        return channel.user;
      }
    } catch (err) {
      console.error('conversations.info failed:', err.data?.error || err.message);
    }
  }
  return null;
}

/** For a 1:1 DM, is the other person someone the sender is allowed to message freely? */
async function isAllowedDm(event, body) {
  if (event.channel_type !== 'im') return false;
  const partners = allowedPartnersOf(event.user);
  if (!partners.length) return false;
  // Who is the DM with? Try the sender's connection, then Slack's routing info, then the partner's DM list.
  const other = await otherPartyOf(event);
  if (other) return partners.includes(other);
  const via = (body.authorizations || []).map((a) => a.user_id).find((u) => u !== event.user);
  if (via) return partners.includes(via);
  for (const p of partners) {
    const ids = await dmChannelsOf(p);
    if (ids.get(event.channel) === event.user) return true;
  }
  return false;
}

async function isDmWith(userId, event, body) {
  // 1. Slack told us this event came via that person's connection.
  const authUsers = (body.authorizations || []).map((a) => a.user_id);
  if (authUsers.includes(userId)) return true;
  // 2. The sender's connection can tell us who the DM is with.
  const other = await otherPartyOf(event);
  if (other) return other === userId;
  // 3. The blocked person's own DM list.
  const ids = await dmChannelsOf(userId);
  return ids.has(event.channel);
}

const nameCache = new Map();
async function nameOf(userId, teamId) {
  if (nameCache.has(userId)) return nameCache.get(userId);
  let name = 'They';
  const botToken = store.getBotToken(teamId);
  if (botToken) {
    try {
      const { user } = await new WebClient(botToken).users.info({ user: userId });
      name = user.real_name || user.profile?.display_name || user.name || name;
    } catch { /* keep default */ }
  }
  nameCache.set(userId, name);
  return name;
}

// ---------------------------------------------------------------------------
// Holding messages and telling people
// ---------------------------------------------------------------------------
const seen = new Map(); // `${channel}:${ts}` -> time seen (dedupe retries)
const told = new Map(); // key -> time (one note per person per block)

function firstTime(key) {
  const now = Date.now();
  for (const [k, t] of seen) if (now - t > 10 * 60 * 1000) seen.delete(k);
  if (seen.has(key)) return false;
  seen.set(key, now);
  return true;
}

/**
 * Tell the sender something, once per key. Shown privately in the conversation they
 * were typing in ("Only visible to you"); falls back to a DM from the bot.
 */
async function notifyOnce(event, teamId, text, onceKey) {
  const now = Date.now();
  for (const [k, t] of told) if (now - t > 24 * 60 * 60 * 1000) told.delete(k);
  const key = `${onceKey}:${event.channel}`;
  if (told.has(key)) return;
  told.set(key, now);

  const sender = store.getUser(event.user);
  if (sender) {
    try {
      const msg = { channel: event.channel, user: event.user, text: text.startsWith(':') ? text : `:no_bell: ${text}` };
      if (event.thread_ts) msg.thread_ts = event.thread_ts;
      await new WebClient(sender.token).chat.postEphemeral(msg);
      return;
    } catch (err) {
      console.error('Could not post note in conversation:', err.data?.error || err.message);
    }
  }
  await dmUser(event.user, teamId, text);
}

async function dmUser(userId, teamId, text) {
  const botToken = store.getBotToken(teamId);
  if (!botToken) return;
  const bot = new WebClient(botToken);
  try {
    const { channel } = await bot.conversations.open({ users: userId });
    await bot.chat.postMessage({ channel: channel.id, text });
  } catch (err) {
    console.error('Could not DM user:', err.data?.error || err.message);
  }
}

/** Schedule a copy of the message for `until`, then delete the original. Returns the held record. */
// conversation -> last delivery time handed out (seconds). Messages held in the same
// conversation are delivered 1 second apart, in the order they were sent.
const lastSlot = new Map();
const SLOT_GAP = 1;

async function holdMessage(event, sender, until) {
  // Slack won't schedule a message for "right now", so hold for at least a minute.
  const soonest = DateTime.now().plus({ seconds: 60 });
  if (until < soonest) until = soonest;
  const nowSec = Math.floor(Date.now() / 1000);
  for (const [ch, t] of lastSlot) if (t < nowSec) lastSlot.delete(ch);
  const postAt = Math.max(Math.floor(until.toSeconds()), (lastSlot.get(event.channel) || 0) + SLOT_GAP);
  lastSlot.set(event.channel, postAt);
  until = DateTime.fromSeconds(postAt, { zone: TZ });
  const client = new WebClient(sender.token);
  const base = { channel: event.channel, post_at: postAt, text: event.text || ' ' };
  if (event.thread_ts) base.thread_ts = event.thread_ts;

  // 1. Remove the original straight away, so it's visible for as short a time as possible.
  await client.chat.delete({ channel: event.channel, ts: event.ts });

  // 2. Schedule the copy (keeping formatting if Slack accepts it). If that fails,
  //    put the message straight back so nothing is ever lost.
  let scheduled;
  try {
    try {
      scheduled = await client.chat.scheduleMessage(event.blocks ? { ...base, blocks: event.blocks } : base);
    } catch (err) {
      if (!event.blocks) throw err;
      scheduled = await client.chat.scheduleMessage(base);
    }
  } catch (err) {
    const back = { channel: event.channel, text: event.text || ' ' };
    if (event.thread_ts) back.thread_ts = event.thread_ts;
    const restored = await client.chat.postMessage(event.blocks ? { ...back, blocks: event.blocks } : back)
      .catch(() => client.chat.postMessage(back))
      .catch((e) => console.error('Could not restore message!', e.data?.error || e.message, back));
    // Don't try to hold the restored copy again.
    if (restored?.ts) seen.set(`${event.channel}:${restored.ts}`, Date.now());
    throw err;
  }
  return {
    senderId: sender.userId,
    channel: event.channel,
    scheduledId: scheduled.scheduled_message_id,
    text: event.text || ' ',
    blocks: event.blocks || null,
    threadTs: event.thread_ts || null,
    until: until.toUTC().toISO(),
  };
}

/** Deliver a held message earlier: now, or at `until` if given. */
async function releaseHeld(held, until = null) {
  const sender = store.getUser(held.senderId);
  if (!sender) return;
  const client = new WebClient(sender.token);
  try {
    await client.chat.deleteScheduledMessage({ channel: held.channel, scheduled_message_id: held.scheduledId });
  } catch (err) {
    // Already sent or gone: nothing to do.
    console.error('Could not unschedule held message:', err.data?.error || err.message);
    return;
  }
  const msg = { channel: held.channel, text: held.text };
  if (held.threadTs) msg.thread_ts = held.threadTs;
  if (held.blocks) msg.blocks = held.blocks;
  const send = (m) => (until
    ? client.chat.scheduleMessage({ ...m, post_at: Math.floor(until.toSeconds()) })
    : client.chat.postMessage(m));
  await send(msg).catch(() => send({ ...msg, blocks: undefined }))
    .catch((err) => console.error('Could not release held message:', err.data?.error || err.message));
}

// ---------------------------------------------------------------------------
// !urgent: ping the people it's for, even though they're in a block
// ---------------------------------------------------------------------------
const URGENT_UNPAUSE_SECONDS = Number(process.env.URGENT_UNPAUSE_SECONDS) || 30;
const urgentWindow = new Map(); // userId -> timer that re-pauses them

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Lift someone's pause, and re-pause them URGENT_UNPAUSE_SECONDS later (restarting the clock if already lifted). */
async function unpauseBriefly(userId) {
  const user = store.getUser(userId);
  if (!user) return false;
  clearTimeout(urgentWindow.get(userId));
  urgentWindow.set(userId, setTimeout(async () => {
    urgentWindow.delete(userId);
    const u = store.getUser(userId);
    if (u && shouldBePaused(userId)) await quietUser(userId, u.token).catch(console.error);
  }, URGENT_UNPAUSE_SECONDS * 1000));
  try {
    await new WebClient(user.token).dnd.endSnooze();
  } catch (err) {
    if (err.data?.error !== 'snooze_not_active') console.error(`urgent endSnooze ${userId}:`, err.data?.error || err.message);
  }
  return true;
}

/** Who an urgent message is for: named @mentions, plus the other person in a 1:1 DM. */
async function urgentTargets(event, body) {
  const ids = new Set([...(event.text || '').matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g)].map((m) => m[1]));
  if (event.channel_type === 'im') {
    let other = await otherPartyOf(event);
    if (!other) other = (body.authorizations || []).map((a) => a.user_id).find((u) => u !== event.user) || null;
    if (!other) {
      for (const u of store.allUsers()) {
        if (u.userId !== event.user && shouldBePaused(u.userId) && await isDmWith(u.userId, event, body)) { other = u.userId; break; }
      }
    }
    if (other) ids.add(other);
  }
  ids.delete(event.user);
  // Only people we've actually paused (connected, in a block, and not exempt).
  return [...ids].filter((id) => store.getUser(id) && shouldBePaused(id));
}

async function handleUrgent(event, body, sender) {
  const targets = await urgentTargets(event, body);
  if (!targets.length) return; // nobody it's for is paused: nothing to do
  const teamId = body.team_id;
  const names = (await Promise.all(targets.map((t) => nameOf(t, teamId)))).join(', ');

  if (sender && canHold(event)) {
    // Take the message down, lift their pause, then post it again so it pings them.
    const client = new WebClient(sender.token);
    try {
      await client.chat.delete({ channel: event.channel, ts: event.ts });
      await Promise.all(targets.map(unpauseBriefly));
      await sleep(1500); // give Slack a moment to register the unpause
      const msg = { channel: event.channel, text: event.text || ' ' };
      if (event.thread_ts) msg.thread_ts = event.thread_ts;
      const posted = await client.chat.postMessage(event.blocks ? { ...msg, blocks: event.blocks } : msg)
        .catch(() => client.chat.postMessage(msg));
      if (posted?.ts) seen.set(`${event.channel}:${posted.ts}`, Date.now());
      console.log(`Urgent message from ${event.user} re-sent to notify ${targets.join(',')}`);
      await notifyOnce({ ...event, ts: posted?.ts }, teamId, `:rotating_light: Sent as urgent. ${names} ${targets.length === 1 ? 'has' : 'have'} been notified.`, `urgent:${event.ts}`);
      return;
    } catch (err) {
      console.error('Urgent re-send failed:', err.data?.error || err.message);
      // fall through to the ping below
    }
  }

  // Sender not connected (or the message has files): leave the message, and ping them from the bot instead.
  await Promise.all(targets.map(unpauseBriefly));
  await sleep(1500);
  const senderName = await nameOf(event.user, teamId);
  for (const t of targets) {
    let link = '';
    try {
      const res = await new WebClient(store.getUser(t).token).chat.getPermalink({ channel: event.channel, message_ts: event.ts });
      link = res.permalink ? ` <${res.permalink}|View message>` : '';
    } catch { /* no link */ }
    await dmUser(t, teamId, `:rotating_light: Urgent message from ${senderName}.${link}`);
  }
  console.log(`Urgent ping from ${event.user} sent by bot to ${targets.join(',')}`);
}

// Handle each conversation's messages one at a time, in the order they arrive,
// so held messages keep their original order.
const channelQueues = new Map();
app.event('message', async ({ event, body }) => {
  if (!firstTime(`${event.channel}:${event.ts}`)) return;
  if (!isNewHumanMessage(event)) return;
  if (takeBypass(event)) return; // sent via "Send now"
  const prev = channelQueues.get(event.channel) || Promise.resolve();
  const next = prev.then(() => handleMessage(event, body)).catch((err) => console.error('Message handling failed:', err));
  channelQueues.set(event.channel, next);
  next.finally(() => { if (channelQueues.get(event.channel) === next) channelQueues.delete(event.channel); });
  await next;
});

async function handleMessage(event, body) {
  const teamId = body.team_id;

  const now = DateTime.now();
  const sender = store.getUser(event.user);
  if (isUrgent(event)) return handleUrgent(event, body, sender);
  let team = decide(event, { now, isAuthorisedSender: !!sender });
  if ((team.action === 'hold' || team.action === 'nudge') && (ALLOWED_CHANNELS.has(event.channel) || activePausedDm(event.channel) || await isAllowedDm(event, body))) {
    team = { action: 'ignore' }; // allowed pair: team block doesn't apply to this DM
  }

  // Is this a DM to, or a mention of, someone in a personal block?
  let dmTarget = null;
  let mentionTargets = [];
  if (!isUrgent(event)) {
    const active = activePersonal(now).filter((a) => a.userId !== event.user);
    if (active.length) {
      if (event.channel_type === 'im') {
        for (const a of active) {
          if (await isDmWith(a.userId, event, body)) { dmTarget = a; break; }
        }
        console.log(`DM from ${event.user} in ${event.channel} during personal block(s): ` +
          (dmTarget ? `to ${dmTarget.userId}` : `not to a blocked person (via ${(body.authorizations || []).map((x) => x.user_id).join(',')})`));
      } else {
        const mentioned = new Set([...(event.text || '').matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g)].map((m) => m[1]));
        mentionTargets = active.filter((a) => mentioned.has(a.userId));
      }
    }
  }

  // --- Team block in progress -------------------------------------------------
  if (team.action === 'hold' || team.action === 'nudge') {
    let until = team.block.end;
    if (dmTarget && dmTarget.end > until) until = dmTarget.end;
    if (team.action === 'hold') {
      try {
        const held = await holdMessage(event, sender, until);
        if (dmTarget && until === dmTarget.end) {
          store.updatePersonalBlock(dmTarget.userId, dmTarget.block.id, (b) => b.held.push(held));
        }
        console.log(`Held message from ${event.user} in ${event.channel} until ${fmt(until)}`);
        await notifyOnce(event, teamId, fill(HOLD_MESSAGE, toDT(held.until)), `team:${event.user}:${team.block.start.toISO()}`);
        return;
      } catch (err) {
        console.error('Could not hold message:', err.data?.error || err.message);
      }
    }
    await notifyOnce(event, teamId,
      fill(NUDGE_MESSAGE, team.block.end) + (sender ? '' : `\n${connectLink()} and your messages will be held automatically.`),
      `team:${event.user}:${team.block.start.toISO()}`);
    return;
  }

  // --- No team block: personal blocks only -----------------------------------
  if (dmTarget) {
    const name = await nameOf(dmTarget.userId, teamId);
    const onceKey = `dm:${event.user}:${dmTarget.block.id}`;
    if (sender && canHold(event)) {
      try {
        const held = await holdMessage(event, sender, dmTarget.end);
        store.updatePersonalBlock(dmTarget.userId, dmTarget.block.id, (b) => b.held.push(held));
        console.log(`Held DM from ${event.user} to ${dmTarget.userId} until ${fmt(dmTarget.end)}`);
        await notifyOnce(event, teamId, fill(PERSONAL_HOLD_MESSAGE, toDT(held.until), name), onceKey);
        return;
      } catch (err) {
        console.error('Could not hold DM:', err.data?.error || err.message);
      }
    }
    await notifyOnce(event, teamId,
      fill(PERSONAL_NUDGE_MESSAGE, dmTarget.end, name) + (sender ? '' : `\n${connectLink()} and Block Bot can hold messages like this for you.`),
      onceKey);
    return;
  }

  for (const t of mentionTargets) {
    const name = await nameOf(t.userId, teamId);
    await notifyOnce(event, teamId, fill(PERSONAL_NUDGE_MESSAGE, t.end, name), `mention:${event.user}:${t.block.id}`);
  }
}

// ---------------------------------------------------------------------------
// /block command
// ---------------------------------------------------------------------------
const EXAMPLES = [
  '`/block for 30 minutes`',
  '`/block 5pm for an hour`',
  '`/block from 2 till 4`',
  '`/block until 4.30`',
  '`/block tomorrow 9am for 2 hours`',
  '`/block Friday 10-12`',
  '`/block rest of the day`',
];

function helpText() {
  return [
    '*Block Bot: personal blocks*',
    'Block out your own time. Your notifications pause, your status updates, and DMs sent to you are held until your block ends.',
    '',
    `Try: ${EXAMPLES.join(' · ')}`,
    '`/block list` shows your blocks · `/block cancel` cancels them · `/block held` shows your held messages · `/block info` explains everything',
  ].join('\n');
}

function teamBlocksText() {
  const days = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const t = (hhmm) => {
    const [h, m] = hhmm.split(':').map(Number);
    return `${h % 12 || 12}${m ? `.${String(m).padStart(2, '0')}` : ''}`;
  };
  return BLOCKS.map((b) => `${days[b.weekday]} ${t(b.start)}–${t(b.end)}${Number(b.end.split(':')[0]) >= 12 ? 'pm' : 'am'}`).join(', ');
}

function infoText() {
  return [
    '*Block Bot: everything you can do*',
    '',
    '*Set a personal block*',
    'Pauses your notifications, sets your status, and holds DMs sent to you until it ends.',
    '• `/block for 30 minutes` · `/block 1h` · `/block half an hour`: starting now',
    '• `/block 5pm for an hour` · `/block at 3 for 45 mins`: later today',
    '• `/block from 2 till 4` · `/block 2pm-4pm`: a set time range',
    '• `/block until 4.30` · `/block rest of the day`: from now until a time',
    '• `/block in 10 minutes for an hour`: starting a little later',
    '• `/block tomorrow 9am for 2 hours` · `/block Friday 10-12`: another day',
    'If you don’t say how long, it’s 1 hour. Blocks can be up to 12 hours, up to 2 weeks ahead.',
    '',
    '*Manage your blocks*',
    '• `/block list`: see your upcoming personal blocks',
    '• `/block cancel`: cancel them (anything held for you is delivered straight away)',
    '',
    '*Your held messages*',
    '• `/block held`: see messages of yours that are being held, with *Send now* and *Delete* buttons',
    '',
    '*During any block*',
    '• Add `!urgent` to a message to send it straight away. Anyone you @mention (or the person you’re DMing) gets notified, even if they’re in a block.',
    '• Messages with files or images can’t be held, so they go straight through.',
    '',
    `*Team blocks*: ${teamBlocksText()}. Everyone’s notifications pause and messages are held until the block ends. \`/block cancel\` doesn’t affect these.`,
    '',
    '`/block info` shows this guide again.',
  ].join('\n');
}

function listText(userId) {
  const now = DateTime.now();
  const blocks = (store.personalAll()[userId] || []).filter((b) => toDT(b.end) > now);
  if (!blocks.length) return 'You have no personal blocks set.';
  return '*Your blocks:*\n' + blocks
    .map((b) => `• ${fmtRange(toDT(b.start), toDT(b.end), now)}${toDT(b.start) <= now ? ' _(now)_' : ''}`)
    .join('\n');
}

// ---------------------------------------------------------------------------
// /block held: see, send or delete your held messages
// ---------------------------------------------------------------------------
// Messages we post on someone's behalf that must not be held again: key -> expiry ms
const bypass = new Map();
const bypassKey = (channel, user, text) => `${channel}|${user}|${(text || '').trim()}`;
function takeBypass(event) {
  const now = Date.now();
  for (const [k, t] of bypass) if (t < now) bypass.delete(k);
  const key = bypassKey(event.channel, event.user, event.text);
  if (!bypass.has(key)) return false;
  bypass.delete(key);
  return true;
}

const convLabels = new Map();
async function conversationLabel(user, channelId) {
  if (convLabels.has(`${user.userId}:${channelId}`)) return convLabels.get(`${user.userId}:${channelId}`);
  let label = `<#${channelId}>`;
  if (/^[DG]/.test(channelId) && (user.scopes || []).includes('im:read')) {
    try {
      const { channel } = await new WebClient(user.token).conversations.info({ channel: channelId });
      if (channel?.is_im && channel.user) label = `DM with <@${channel.user}>`;
      else if (channel?.is_mpim) label = 'a group DM';
    } catch { /* keep default */ }
  } else if (channelId.startsWith('D')) {
    label = 'a DM';
  }
  convLabels.set(`${user.userId}:${channelId}`, label);
  return label;
}

async function heldView(user) {
  const res = await new WebClient(user.token).chat.scheduledMessages.list({ limit: 100 });
  const msgs = (res.scheduled_messages || []).sort((a, b) => a.post_at - b.post_at);
  if (!msgs.length) {
    return { text: 'You have no held messages.', blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'You have no held messages. :white_check_mark:' } }] };
  }
  const blocks = [{ type: 'section', text: { type: 'mrkdwn', text: `*Your held messages (${msgs.length})*` } }];
  for (const m of msgs.slice(0, 15)) {
    const where = await conversationLabel(user, m.channel_id);
    const when = fmt(DateTime.fromSeconds(m.post_at, { zone: TZ }));
    let snippet = (m.text || '').replace(/\s+/g, ' ').trim();
    if (snippet.length > 140) snippet = snippet.slice(0, 140) + '…';
    const value = JSON.stringify({ c: m.channel_id, id: m.id });
    blocks.push(
      { type: 'divider' },
      { type: 'section', text: { type: 'mrkdwn', text: `*${where}* · sends at ${when}\n> ${snippet || '_(no text)_'}` } },
      {
        type: 'actions',
        elements: [
          { type: 'button', text: { type: 'plain_text', text: 'Send now' }, action_id: 'held_send', value },
          {
            type: 'button', text: { type: 'plain_text', text: 'Delete' }, style: 'danger', action_id: 'held_delete', value,
            confirm: {
              title: { type: 'plain_text', text: 'Delete this message?' },
              text: { type: 'plain_text', text: 'It won’t be sent.' },
              confirm: { type: 'plain_text', text: 'Delete' },
              deny: { type: 'plain_text', text: 'Keep it' },
            },
          },
        ],
      },
    );
  }
  if (msgs.length > 15) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `…and ${msgs.length - 15} more.` }] });
  return { text: `You have ${msgs.length} held message(s).`, blocks };
}

const TOO_LATE = 'That message is sending within the next minute (or has already been sent), so it can’t be changed now.';

app.action('held_send', async ({ ack, body, action, respond }) => {
  await ack();
  const user = store.getUser(body.user.id);
  if (!user) return;
  const { c, id } = JSON.parse(action.value);
  const client = new WebClient(user.token);
  try {
    const { scheduled_messages: list = [] } = await client.chat.scheduledMessages.list({ channel: c, limit: 100 });
    const msg = list.find((m) => m.id === id);
    if (!msg) throw Object.assign(new Error('gone'), { data: { error: 'invalid_scheduled_message_id' } });
    await client.chat.deleteScheduledMessage({ channel: c, scheduled_message_id: id });
    bypass.set(bypassKey(c, user.userId, msg.text), Date.now() + 60 * 1000);
    await client.chat.postMessage({ channel: c, text: msg.text || ' ' });
    console.log(`${user.userId} sent a held message now in ${c}`);
    await respond({ replace_original: true, ...(await heldView(user)) });
  } catch (err) {
    const tooLate = err.data?.error === 'invalid_scheduled_message_id';
    if (!tooLate) console.error('Send now failed:', err.data?.error || err.message);
    await respond({ replace_original: false, response_type: 'ephemeral', text: tooLate ? TOO_LATE : 'Sorry, that didn’t work. Please try again.' });
  }
});

app.action('held_delete', async ({ ack, body, action, respond }) => {
  await ack();
  const user = store.getUser(body.user.id);
  if (!user) return;
  const { c, id } = JSON.parse(action.value);
  try {
    await new WebClient(user.token).chat.deleteScheduledMessage({ channel: c, scheduled_message_id: id });
    console.log(`${user.userId} deleted a held message in ${c}`);
    await respond({ replace_original: true, ...(await heldView(user)) });
  } catch (err) {
    const tooLate = err.data?.error === 'invalid_scheduled_message_id';
    if (!tooLate) console.error('Delete failed:', err.data?.error || err.message);
    await respond({ replace_original: false, response_type: 'ephemeral', text: tooLate ? TOO_LATE : 'Sorry, that didn’t work. Please try again.' });
  }
});

// ---------------------------------------------------------------------------
// /block pause, /block resume: lift the team block for one 1:1 DM
// ---------------------------------------------------------------------------
async function dmOtherParty(channelId, user) {
  const known = dmMembers.get(channelId);
  if (known) return known.find((u) => u !== user.userId) || null;
  if ((user.scopes || []).includes('im:read')) {
    try {
      const { channel } = await new WebClient(user.token).conversations.info({ channel: channelId });
      if (channel?.is_im && channel.user) {
        dmMembers.set(channelId, [user.userId, channel.user]);
        return channel.user;
      }
      if (channel && !channel.is_im) return 'not-a-dm';
    } catch (err) {
      console.error('pause: conversations.info failed:', err.data?.error || err.message);
    }
  }
  // Ask the other connected people's DM lists.
  for (const u of store.allUsers()) {
    if (u.userId === user.userId) continue;
    const ids = await dmChannelsOf(u.userId);
    if (ids.get(channelId) === user.userId) {
      dmMembers.set(channelId, [user.userId, u.userId]);
      return u.userId;
    }
  }
  return null;
}

/** Tell someone something privately inside a DM (falls back to a bot DM). */
async function tellInDm(channelId, userId, teamId, text) {
  const u = store.getUser(userId);
  if (u) {
    try {
      await new WebClient(u.token).chat.postEphemeral({ channel: channelId, user: userId, text });
      return;
    } catch { /* fall back */ }
  }
  await dmUser(userId, teamId, text);
}

/** Send anything held in this DM (by either person) straight away, in order. */
async function releaseHeldInDm(channelId, userIds) {
  const items = [];
  for (const id of userIds) {
    const u = store.getUser(id);
    if (!u) continue;
    try {
      const { scheduled_messages: list = [] } = await new WebClient(u.token).chat.scheduledMessages.list({ channel: channelId, limit: 100 });
      for (const m of list) items.push({ u, m });
    } catch (err) {
      console.error('pause: list held failed:', err.data?.error || err.message);
    }
  }
  items.sort((a, b) => a.m.post_at - b.m.post_at);
  let sent = 0;
  for (const { u, m } of items) {
    const client = new WebClient(u.token);
    try {
      await client.chat.deleteScheduledMessage({ channel: channelId, scheduled_message_id: m.id });
      bypass.set(bypassKey(channelId, u.userId, m.text), Date.now() + 60 * 1000);
      await client.chat.postMessage({ channel: channelId, text: m.text || ' ' });
      sent++;
    } catch (err) {
      console.error('pause: release failed:', err.data?.error || err.message); // e.g. due within 60s: it'll send itself
    }
  }
  return sent;
}

async function pauseDm(command, user, ack) {
  const reply = (t) => ack({ response_type: 'ephemeral', text: t });
  const channelId = command.channel_id;
  const block = currentBlock();
  if (!block) return reply('There’s no team block on right now, so there’s nothing to pause.');
  if (!channelId.startsWith('D')) return reply('`/block pause` only works in a one-to-one DM. Type it in the DM you want to open up.');
  const other = await dmOtherParty(channelId, user);
  if (other === 'not-a-dm') return reply('`/block pause` only works in a one-to-one DM, not group DMs or channels.');
  if (!other) {
    return reply(`I couldn’t work out who this DM is with. Please ${connectLink().replace('Connect your account', 'reconnect your account')} once, then try again.`);
  }
  if (activePausedDm(channelId)) return reply(`This DM is already open until ${fmt(block.end)}. Type \`/block resume\` to block it again.`);

  store.setPausedDm(channelId, { users: [user.userId, other], until: block.end.toUTC().toISO(), by: user.userId });
  const until = fmt(block.end);
  await reply(`:double_vertical_bar: Block paused for this DM until ${until}. Messages between you two go straight through and you’ll both get notifications. Everything else is still held. Type \`/block resume\` to block it again.`);
  console.log(`${user.userId} paused the team block for DM ${channelId} with ${other}`);

  const teamId = command.team_id;
  const myName = await nameOf(user.userId, teamId);
  await tellInDm(channelId, other, teamId, `:double_vertical_bar: ${myName} paused the block for this DM until ${until}. Messages between you two go straight through. Type \`/block resume\` to block it again.`);

  // Notifications back on for both (unless someone's in their own personal block).
  for (const id of [user.userId, other]) {
    const u = store.getUser(id);
    if (u && !shouldBePaused(id)) await unquietUser(id, u.token, { clearStatus: false });
  }
  const sent = await releaseHeldInDm(channelId, [user.userId, other]);
  if (sent) console.log(`Released ${sent} held message(s) in ${channelId}`);
}

async function resumeDm(command, user, ack) {
  const reply = (t) => ack({ response_type: 'ephemeral', text: t });
  const channelId = command.channel_id;
  const entry = activePausedDm(channelId);
  if (!entry) return reply('This DM isn’t paused, so there’s nothing to resume.');
  store.removePausedDm(channelId);
  const block = currentBlock();
  await reply(`:no_bell: Block is back on for this DM${block ? ` until ${fmt(block.end)}` : ''}.`);
  console.log(`${user.userId} resumed the team block for DM ${channelId}`);
  const other = entry.users.find((u) => u !== user.userId);
  const teamId = command.team_id;
  if (other) {
    const myName = await nameOf(user.userId, teamId);
    await tellInDm(channelId, other, teamId, `:no_bell: ${myName} turned the block back on for this DM${block ? ` until ${fmt(block.end)}` : ''}.`);
  }
  for (const id of entry.users) {
    const u = store.getUser(id);
    if (u && shouldBePaused(id)) await quietUser(id, u.token);
  }
}

app.command('/block', async ({ command, ack }) => {
  const userId = command.user_id;
  const text = (command.text || '').trim();
  const lower = text.toLowerCase();
  const user = store.getUser(userId);
  const reply = (t) => ack({ response_type: 'ephemeral', text: t });

  if (!user) {
    return reply(`To use \`/block\`, first ${connectLink().replace('Connect', 'connect')} to Block Bot (takes 10 seconds), then try again.`);
  }
  if (/^(info|help|\?|guide|commands|how)$/.test(lower)) return reply(infoText());
  if (!text) return reply(`${helpText()}\n\n${listText(userId)}`);
  if (/^(pause|unblock this|open|lift)$/.test(lower)) return pauseDm(command, user, ack);
  if (/^(resume|unpause|reblock)$/.test(lower)) return resumeDm(command, user, ack);
  if (/^(list|status|show|mine)$/.test(lower)) return reply(listText(userId));
  if (/^(held|holding|queue|queued|scheduled|pending|messages)$/.test(lower)) {
    try {
      return ack({ response_type: 'ephemeral', ...(await heldView(user)) });
    } catch (err) {
      console.error('Held list failed:', err.data?.error || err.message);
      return reply('Sorry, I couldn’t load your held messages just now.');
    }
  }

  if (/^(cancel|stop|end|clear|remove|delete|off|unblock)\b/.test(lower)) {
    const now = DateTime.now();
    const removed = store.cancelPersonalBlocks(userId).filter((b) => toDT(b.end) > now);
    if (!removed.length) return reply('You have no personal blocks to cancel.');
    await reply(`✅ Cancelled ${removed.length === 1 ? 'your block' : `${removed.length} blocks`}: ` +
      removed.map((b) => fmtRange(toDT(b.start), toDT(b.end), now)).join(', ') + '.');

    // Release anything held for them, and lift DND/status if nothing else applies.
    const teamBlock = currentBlock(now);
    for (const b of removed) {
      for (const held of b.held || []) await releaseHeld(held, teamBlock ? teamBlock.end : null);
    }
    if (removed.some((b) => b.started)) {
      if (effectiveEnd(userId)) await quietUser(userId, user.token); // a team block still applies
      else await unquietUser(userId, user.token);
    }
    return;
  }

  const parsed = parseBlock(text);
  if (!parsed.ok) {
    return reply(`${parsed.reason || 'Sorry, I didn’t understand that.'}\n\nTry: ${EXAMPLES.join(' · ')}`);
  }

  store.addPersonalBlock(userId, parsed.start.toUTC().toISO(), parsed.end.toUTC().toISO());
  const startsNow = parsed.start <= DateTime.now().plus({ minutes: 1 });
  const lines = [
    `✅ Blocked *${fmtRange(parsed.start, parsed.end)}*. ` +
      (startsNow ? 'Your notifications are paused' : 'Your notifications will pause') +
      ' and DMs sent to you will be held until then.',
  ];
  if (parsed.defaulted) lines.push('_You didn’t say how long, so I’ve set 1 hour._');
  if (!(user.scopes || []).includes('im:read')) {
    lines.push(`_To make sure every DM to you is held, please ${connectLink().replace('Connect your account', 'reconnect your account')} once._`);
  }
  lines.push('Type `/block cancel` to undo.');
  await reply(lines.join('\n'));
  if (startsNow) await tickPersonal();
});

// ---------------------------------------------------------------------------
// Housekeeping
// ---------------------------------------------------------------------------
app.event('tokens_revoked', async ({ event }) => {
  for (const id of event.tokens?.oauth || []) store.removeUser(id);
});

async function logRoster() {
  const users = store.allUsers();
  const botToken = store.getBotToken();
  const names = await Promise.all(users.map(async (u) => {
    if (!botToken) return u.userId;
    try {
      const { user } = await new WebClient(botToken).users.info({ user: u.userId });
      return user.real_name || user.profile?.display_name || user.name || u.userId;
    } catch {
      return u.userId;
    }
  }));
  names.sort((a, b) => a.localeCompare(b));
  console.log(`Connected people (${names.length}): ${names.join(', ') || 'none'}`);
  const upgraded = users.filter((u) => (u.scopes || []).includes('im:read'));
  console.log(`${upgraded.length} of ${users.length} have reconnected since /block was added: ${upgraded.map((u) => u.userId).join(', ')}`);
  const teams = JSON.parse(require('fs').readFileSync(require('path').join(store.DATA_DIR, 'installations.json'), 'utf8')).teams || {};
  for (const t of Object.values(teams)) {
    console.log(`Bot permissions: ${(t.bot?.scopes || []).join(',')}`);
    if (t.bot?.userId && t.bot?.token) {
      try {
        const { user } = await new WebClient(t.bot.token).users.info({ user: t.bot.userId });
        console.log(`Bot account name in Slack: name="${user.name}", real_name="${user.real_name}", display_name="${user.profile?.display_name}", profile.real_name="${user.profile?.real_name}"`);
      } catch (err) {
        console.error('Could not look up bot account:', err.data?.error || err.message);
      }
    }
  }
}

// After a restart, carry on from messages already held, so new ones queue behind them in order.
async function seedSlots() {
  const nowSec = Math.floor(Date.now() / 1000);
  let count = 0;
  for (const u of store.allUsers()) {
    try {
      const { scheduled_messages: list = [] } = await new WebClient(u.token).chat.scheduledMessages.list({ limit: 100 });
      for (const m of list) {
        if (m.post_at <= nowSec) continue;
        count++;
        if ((lastSlot.get(m.channel_id) || 0) < m.post_at) lastSlot.set(m.channel_id, m.post_at);
      }
    } catch (err) {
      console.error(`Could not read held messages for ${u.userId}:`, err.data?.error || err.message);
    }
  }
  if (count) console.log(`Found ${count} held message(s) already queued`);
}

function publicUrl() {
  const d = process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN && `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`);
  return (d || '').replace(/\/$/, '');
}

(async () => {
  const port = Number(process.env.PORT) || 3000;
  await app.start(port);
  console.log(`Block Bot listening on ${port}; data in ${store.DATA_DIR}`);
  await logRoster().catch(console.error);
  await seedSlots().catch(console.error);
  // If we (re)started mid-block, make sure everyone is quietened.
  await startTeamBlock().catch(console.error);
  await tickPersonal();
})();
