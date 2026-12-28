# echo-player

Plays the queue of an EchoDeck room in one Discord voice channel. EchoDeck decides what plays; this service only follows it. It polls `GET /api/agent/v1/player-state` and reports finished tracks with `POST /api/agent/v1/player/advance`. On its own it never adds or skips songs, and the only thing it removes is [a queue nobody came back to](#queue-expiry). With a second key it also offers [slash commands](#slash-commands), so people can control the music without Echo (Hermes), which is a separate bot, and [control from Telegram](#telegram) for one person.

It runs as its own Discord bot, **Echo Player**, and follows the room with an EchoDeck key that has only the `player:state` scope.

## What it does

| Room state | Player |
| --- | --- |
| A track is current and not paused | Plays it (joins the channel first if someone is there) |
| `isPaused` is true | Pauses |
| Nothing is current | Stops |
| Nothing is current, songs are waiting, and someone is in the channel | Starts the room (`advance` with `finishedStreamId: null`) |
| A track ends | Reports it once (`advance` with its id), then plays what EchoDeck says is next. That song is usually [preloaded](#preloading) |

- **Listeners:** bots don't count, including Hermes. With nobody in the channel it doesn't join or start anything. If the channel empties it keeps playing for `EMPTY_GRACE_SECONDS`, then stops and leaves. It comes back when someone joins and a track is current, and starts that track from the beginning.
- **Idle:** if nothing plays for `IDLE_LEAVE_SECONDS`, because the queue ran out or the room is paused, it leaves even with people in the channel. Playing or resuming a track, `/play` and `/playlist` start the time again. It comes back when a track starts or resumes, from the beginning of the track. If it left while paused, `/play` brings it back but the room stays paused until `/resume`.
- **Leaving:** it posts why it left: idle, everyone gone, or `/stop`. The message goes to `DISCORD_ANNOUNCE_CHANNEL_ID`, or else to the voice channel's own text chat, and pings nobody. If it can't be sent, the log has one warning and nothing else changes.
- **Broken tracks:** a track that fails before making any sound is tried again after 5 seconds, then reported as finished so the queue keeps moving. It gets one retry, or two if yt-dlp's error is a 403. After 5 failures in a row it stops for 30 seconds.
- **Errors from EchoDeck:** it backs off from the poll interval up to a minute, and waits as long as a 429's `Retry-After` says. A report that failed is retried with the same track id; it never reports a track twice or replays one it already finished.
- **Voice:** it reconnects after a short drop and rejoins after a long one.
- **Secrets:** the tokens and the keys are removed from every log line.

## Queue expiry

When songs have been waiting for `QUEUE_EXPIRE_HOURS` (default 72) with the player out of the voice channel and no activity, it removes them, as `/clear` does, and turns shuffle off. The current song stays. It needs `ECHODECK_CONTROL_KEY`; `QUEUE_EXPIRE_HOURS=0` turns it off.

- **Activity** is a song starting, resuming or being queued, on the website too; any command it carries out, from Discord or Telegram; and the player joining or leaving the voice channel.
- It checks at startup and then every hour, so songs can stay up to an hour longer. It never clears anything while it is in the voice channel, or while EchoDeck isn't answering.
- It logs how many songs it removed and posts "The queue was cleared after 72 hours of inactivity." where it also says why it left. If clearing fails, the log says so once and it tries again at each check.
- The time of the last activity is in `last-activity.json` in `STATE_DIR`, so a restart doesn't start the wait again. The file holds nothing else. If it is missing or damaged, the wait starts from now. If it can't be written, the log has one warning and a restart does start the wait again.

## Slash commands

Optional. They are on when `ECHODECK_CONTROL_KEY` is set. Without it the player logs that once, plays music only and registers no commands.

| Command | What it does | In the voice channel? |
| --- | --- | --- |
| `/play query` | Adds a YouTube video, a Spotify track or the best search match | required |
| `/playlist url` | Adds the songs of a YouTube or Spotify playlist, as many as fit | required |
| `/queue` | Shows the first 10 songs and the total | |
| `/nowplaying` | Shows the current song | |
| `/status` | Shows what is playing or paused, the queue length, whether shuffle is on, whether the bot is in the voice channel and with how many people, and its uptime | |
| `/skip` | Skips the current song | required |
| `/pause`, `/resume` | Pauses or resumes | required |
| `/shuffle [mode]` | Turns shuffle `on` or `off`; without a mode it switches. While it is on, the next song is picked at random and votes are ignored | required |
| `/remove position` | Removes the song with that number in `/queue` | required |
| `/clear` | Removes every waiting song; the current one keeps playing | required |
| `/stop` | Stops the music, empties the queue and leaves the voice channel | required |

- They are registered at startup, only in `DISCORD_GUILD_ID`, and **replace every command this bot already has there**.
- When `/play`, `/playlist`, `/skip`, `/pause`, `/resume`, `/shuffle`, `/clear` or `/stop` works, everyone in the text channel sees the result and the name of who did it. Nobody is pinged. The other commands, refusals and errors are shown only to the person who used the command.
- The log has a line for each command: its name, the user's id, the outcome and how long it took.
- Run only one copy of the bot. With two, each command is answered by whichever is first, and the other logs `another process answered it first`.
- `/playlist` can take up to 20 seconds. It says how many songs were skipped and why: blocked, already queued, not found, queue full, or over EchoDeck's limit for one playlist.
- `/playlist`, `/clear`, `/stop` and `/shuffle` need an EchoDeck version with `POST /queue/playlist`, `DELETE /queue`, `POST /stop` and `POST /shuffle`.
- While shuffle is on, `/queue` says that its order isn't the play order. `/clear` and `/stop` leave shuffle as it is.
- `/remove` uses the list you last saw with `/queue` for 5 minutes, so it can't remove a different song because the queue moved. After that it uses the current queue.
- Everyone in the server can use them unless you set `DISCORD_ALLOWED_USER_IDS` or `DISCORD_COMMAND_CHANNEL_ID`.

## Telegram

Optional. Lets one person control the same room from a private Telegram chat, without being in the voice channel.

1. In Telegram, open **@BotFather**, send `/newbot` and answer its questions. It replies with a token like `123456789:AA...`. Put it in `TELEGRAM_BOT_TOKEN`. Use a new bot: only one program can read a bot's messages.
2. Open **@userinfobot** and send `/start`. It replies with your numeric id. Put it in `TELEGRAM_ALLOWED_USER_ID`.
3. Set `ECHODECK_CONTROL_KEY` as well, as for the slash commands, and restart the player. The log says `Telegram control is on`.
4. Open your new bot in Telegram and press **Start**. It answers with the list of commands.

The commands are `/play <song link or search words>`, `/playlist <playlist link>`, `/queue`, `/now` (or `/nowplaying`), `/status`, `/skip`, `/pause`, `/resume`, `/shuffle [on|off]`, `/remove <number>`, `/clear`, `/stop` and `/help`. They do the same as the slash commands and also appear in Telegram's command menu.

- Only private messages from that one person are read. Anyone else, groups and edited messages get no answer and no log line.
- The Discord channel isn't told what was done from Telegram, except when the player leaves.
- `/play` adds a song even if nobody is in the voice channel. It starts when someone joins.
- Commands sent while the player is off are skipped, so an old `/stop` can't surprise anyone.
- The player asks Telegram for messages, so no port or public address is needed, only outgoing HTTPS to `api.telegram.org`. If Telegram is down, it retries after 1 second, then up to a minute apart, and the music goes on.
- Whoever has the token can read what you send the bot. If it leaks, send `/revoke` to @BotFather and set the new one.

## 1. Create the Discord bot

1. In the [Discord Developer Portal](https://discord.com/developers/applications), choose **New Application** and name it `Echo Player`.
2. Under **Bot**, choose **Reset Token** and save the token. It is shown once.
3. Leave all three **Privileged Gateway Intents** off. The player only uses the Guilds and Guild Voice States intents, which aren't privileged.
4. Under **OAuth2 → URL Generator**, tick the `bot` and `applications.commands` scopes and the **View Channels**, **Connect**, **Speak** and **Send Messages** permissions. Open the generated URL and add the bot to your server. If the bot is already there, give its role **Send Messages**, or allow it in just the channel used for announcements.
5. In Discord, turn on **Settings → Advanced → Developer Mode**. Then right-click the server for `DISCORD_GUILD_ID`, and the voice channel for `DISCORD_VOICE_CHANNEL_ID`, and choose **Copy ID**.

## 2. Create the keys

From an EchoDeck checkout with `DATABASE_URL` pointing at production:

```bash
npx tsx scripts/agent-key.ts create --name echo-player --scopes player:state
```

The key is printed once. It acts only in its owner's room, and with `player:state` it can only read the state and report finished tracks.

For the slash commands, create a second key:

```bash
npx tsx scripts/agent-key.ts create --name echo-player-commands --scopes queue:read,queue:add,queue:remove,playback:control
```

Put it in `ECHODECK_CONTROL_KEY`. Both keys must belong to the same owner, or the commands would change a different room.

## 3. Settings

All settings come from the environment. The names are listed in [`.env.example`](.env.example). Keep the real file outside the repo, readable only by the service.

| Name | Required | Default | |
| --- | --- | --- | --- |
| `DISCORD_PLAYER_TOKEN` | yes | | The Echo Player bot token |
| `DISCORD_GUILD_ID` | yes | | Server id |
| `DISCORD_VOICE_CHANNEL_ID` | yes | | The one voice channel to play in |
| `ECHODECK_PLAYER_KEY` | yes | | Key with only `player:state` |
| `ECHODECK_CONTROL_KEY` | no | | Turns on the slash commands. Key with `queue:read`, `queue:add`, `queue:remove` and `playback:control` |
| `DISCORD_COMMAND_CHANNEL_ID` | no | | If set, commands only work in this channel |
| `DISCORD_ALLOWED_USER_IDS` | no | | If set, only these users can use commands. Ids separated by commas |
| `TELEGRAM_BOT_TOKEN` | no | | Turns on [Telegram control](#telegram), together with the next one and `ECHODECK_CONTROL_KEY` |
| `TELEGRAM_ALLOWED_USER_ID` | no | | The one Telegram user who may use it, as a number |
| `COMMAND_RATE_LIMIT` | no | `5` | Commands per Discord user, or from Telegram, every 10 seconds, 1 to 100 |
| `ECHODECK_BASE_URL` | no | `https://echodeck.avianage.in` | Must be `https://`, no path |
| `POLL_INTERVAL_MS` | no | `1500` | 1500 to 60000. The API allows 60 requests a minute per key |
| `PRELOAD_AFTER_SECONDS` | no | `10` | Get the next song ready once this one has played this long, so there is no gap. `0`: never |
| `EMPTY_GRACE_SECONDS` | no | `300` | How long to stay in an empty channel |
| `IDLE_LEAVE_SECONDS` | no | `300` | How long to stay with nothing playing, 60 to 86400 |
| `QUEUE_EXPIRE_HOURS` | no | `72` | Clear waiting songs after this long without activity, up to 8760. `0`: never |
| `STATE_DIR` | no | `./state` | Writable folder for the [queue expiry](#queue-expiry). A relative path starts at this folder |
| `DISCORD_ANNOUNCE_CHANNEL_ID` | no | | Where to say why it left or cleared the queue. Default: the voice channel's text chat |
| `YTDLP_PATH` | no | `yt-dlp` | |
| `FFMPEG_PATH` | no | `ffmpeg` | |
| `YTDLP_COOKIES_FILE` | no | | Absolute path, outside this folder |
| `YTDLP_EXTRA_ARGS` | no | | Extra yt-dlp options, separated by spaces |

<a id="preloading"></a>**Preloading** downloads and converts the next song while the current one plays, and keeps up to 8 MB of it in memory. If something else becomes next, the player drops it and gets the new one ready. The log shows the effect for every song:

```
First audio: 21 ms to load (preloaded), 180 ms after the last track ended
```

To compare, set `PRELOAD_AFTER_SECONDS=0` for a while.

The player refuses to start if a required setting is missing or malformed. Before logging in to Discord it also runs `yt-dlp --version` and `ffmpeg -version`, and refuses to start if either is missing, fails, or takes more than 10 seconds. The log names the setting to check.

**Cookies** are only needed if YouTube starts asking the box to sign in. Export them from a throwaway account, never your own, and keep the file outside the repo. yt-dlp rewrites the file, so the service has to be able to write to it. Never commit it.

**Extra yt-dlp options** let you work around a YouTube change without changing the code, for example by picking another YouTube client:

```bash
YTDLP_EXTRA_ARGS=--extractor-args youtube:player_client=tv
```

- They are added after the player's own options, so they override them. Don't change `--output` or `--quiet`: the player needs both.
- Only options starting with `--` are accepted, each with at most one value. Write a value that starts with `-` as `--name=-value`.
- The setting is split on spaces and no shell is involved, so quotes aren't removed and a value can't contain a space.
- The player checks the shape, not whether yt-dlp knows the option. A wrong option makes every track fail, with yt-dlp's error in the log.

## 4a. Run on an LXC with systemd

Needs Node 22.12 or newer, ffmpeg, Python 3.9 or newer, and a current yt-dlp. Distribution yt-dlp packages go out of date quickly; use the release binary.

```bash
# as root
apt install -y ffmpeg python3 ca-certificates
curl -L -o /usr/local/bin/yt-dlp https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp
chmod 755 /usr/local/bin/yt-dlp

useradd --system --home /var/lib/echo-player --shell /usr/sbin/nologin echo-player
git clone --depth 1 --filter=blob:none --sparse https://github.com/avianage/echodeck.git /tmp/echodeck
git -C /tmp/echodeck sparse-checkout set player
cp -r /tmp/echodeck/player /opt/echo-player && rm -rf /tmp/echodeck
cd /opt/echo-player && npm ci --omit=dev

install -d -m 700 /etc/echo-player
install -m 600 .env.example /etc/echo-player/echo-player.env   # then fill it in
cp deploy/echo-player.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now echo-player
journalctl -u echo-player -f
```

The unit makes everything read-only except `/var/lib/echo-player`, which systemd creates (`StateDirectory=`), and sets `STATE_DIR` to it. **If you installed the unit before `STATE_DIR` existed**, add this line under `[Service]`, or copy the unit again, then run `systemctl daemon-reload && systemctl restart echo-player`:

```ini
Environment=STATE_DIR=/var/lib/echo-player
```

Update yt-dlp now and then (`yt-dlp -U`, or download it again). Most playback failures are an old yt-dlp.

## 4b. Or run with Docker

```bash
docker build -t echo-player player/
docker run -d --name echo-player --restart unless-stopped \
  --env-file /etc/echo-player/echo-player.env \
  -v echo-player-state:/app/state echo-player
```

The image contains no secrets. The volume keeps the time of the last activity when you replace the container. For cookies, mount the file and set `YTDLP_COOKIES_FILE` to its path inside the container.

## Development

```bash
cd player
npm ci
npm test
```

The tests use a fake EchoDeck room and a fake voice connection. They don't need Discord, yt-dlp, ffmpeg or a key.
