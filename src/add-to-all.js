// /add-to-all @user
// Adds the given user to every public, non-archived channel in the workspace.
// Private channels, DMs and group DMs are never touched. Admins/owners only.
//
// Note: Block Bot's block-time features work through each person's own
// connection (user-token events), not through channels the bot is in, so the
// bot joining public channels here doesn't change how blocks behave.

// Channels /add-to-all never touches. Railway variable ADD_TO_ALL_SKIP,
// channel names separated by commas, e.g. "pitching, old-client".
const SKIP = new Set(
  (process.env.ADD_TO_ALL_SKIP || '')
    .split(',')
    .map((n) => n.trim().replace(/^#/, '').toLowerCase())
    .filter(Boolean),
);

module.exports = function registerAddToAll(app) {
  app.command('/add-to-all', async ({ command, ack, respond, client, logger }) => {
    await ack();
    // A failed reply should never stop the run part-way through.
    const say = (text) => respond({ response_type: 'ephemeral', text }).catch((e) => logger.warn('add-to-all reply failed', e.message));

    // Only workspace admins/owners may run this
    const caller = await client.users.info({ user: command.user_id });
    if (!caller.user.is_admin && !caller.user.is_owner) {
      return say('Sorry, only workspace admins can use /add-to-all.');
    }

    // Expect an escaped mention like <@U123ABC|sam>
    const match = (command.text || '').match(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/);
    if (!match) {
      return say('Usage: `/add-to-all @name`');
    }
    const userId = match[1];

    // Don't try to add bots or deactivated accounts
    try {
      const target = await client.users.info({ user: userId });
      if (target.user.deleted) return say(`<@${userId}> is deactivated, so I can’t add them anywhere.`);
      if (target.user.is_bot) return say(`<@${userId}> is a bot. /add-to-all is for people.`);
    } catch (err) {
      return say(`I couldn’t find that person (${err.data?.error || err.message}).`);
    }

    await say(`Adding <@${userId}> to every public channel… I’ll report back when done.`);

    // Collect all public, non-archived channels
    const channels = [];
    let cursor;
    do {
      const res = await client.conversations.list({ types: 'public_channel', exclude_archived: true, limit: 200, cursor });
      channels.push(...(res.channels || []));
      cursor = res.response_metadata && res.response_metadata.next_cursor;
    } while (cursor);

    const added = [];
    const already = [];
    const failed = [];
    const skipped = [];

    for (const ch of channels) {
      if (SKIP.has(ch.name.toLowerCase())) {
        skipped.push(`#${ch.name}`);
        continue;
      }
      try {
        // The bot has to be in a channel before it can invite people to it
        if (!ch.is_member) await client.conversations.join({ channel: ch.id });
        await client.conversations.invite({ channel: ch.id, users: userId });
        added.push(`#${ch.name}`);
      } catch (err) {
        const code = err.data && err.data.error;
        if (code === 'already_in_channel') {
          already.push(`#${ch.name}`);
        } else {
          failed.push(`#${ch.name} (${code || err.message})`);
          logger.error(`add-to-all failed for #${ch.name}`, err);
        }
      }
    }
    console.log(`/add-to-all by ${command.user_id} for ${userId}: added ${added.length}, already ${already.length}, failed ${failed.length}`);

    const lines = [
      `Done for <@${userId}>.`,
      `Added to ${added.length}: ${added.join(', ') || '—'}`,
      `Already in ${already.length}: ${already.join(', ') || '—'}`,
    ];
    if (skipped.length) lines.push(`Skipped (on the skip list): ${skipped.join(', ')}`);
    if (failed.length) lines.push(`Failed ${failed.length}: ${failed.join(', ')}`);

    await say(lines.join('\n'));
  });
};
