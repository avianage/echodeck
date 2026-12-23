// Short public notices in Discord, such as why the player left.

/**
 * Returns a function that posts a text, or rejects if it can't. Posts to
 * announceChannelId, or else to the voice channel's own text chat.
 */
export function createAnnouncer({ guild, config }) {
  return async (content) => {
    const channel = await guild.channels.fetch(config.announceChannelId ?? config.voiceChannelId);
    if (!channel?.isSendable()) throw new Error('the channel does not take messages');
    await channel.send({ content, allowedMentions: { parse: [] } });
  };
}
