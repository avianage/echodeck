# echo-player

Plays the queue of an EchoDeck room in one Discord voice channel. EchoDeck decides what plays; this service only follows it. It polls `GET /api/agent/v1/player-state` and reports finished tracks with `POST /api/agent/v1/player/advance`. It never adds, removes or skips songs, and has no chat commands. Echo (Hermes) does the talking, as a separate bot.

It runs as its own Discord bot, **Echo Player**, and uses an EchoDeck key with only the `player:state` scope.

## What it does

| Room state | Player |
| --- | --- |
| A track is current and not paused | Plays it (joins the channel first if someone is there) |
| `isPaused` is true | Pauses |
| Nothing is current | Stops |
| Nothing is current, songs are waiting, and someone is in the channel | Starts the room (`advance` with `finishedStreamId: null`) |
| A track ends | Reports it once (`advance` with its id), then plays what EchoDeck says is next |

- **Listeners:** bots don't count, including Hermes. With nobody in the channel it doesn't join or start anything. If the channel empties it keeps playing for `EMPTY_GRACE_SECONDS`, then stops and leaves. It comes back when someone joins and a track is current, and starts that track from the beginning.
- **Broken tracks:** a track that fails before making any sound is tried again after 5 seconds, then reported as finished so the queue keeps moving. It gets one retry, or two if yt-dlp's error is a 403. After 5 failures in a row it stops for 30 seconds.
- **Errors from EchoDeck:** it backs off from the poll interval up to a minute, and waits as long as a 429's `Retry-After` says. A report that failed is retried with the same track id; it never reports a track twice or replays one it already finished.
- **Voice:** it reconnects after a short drop and rejoins after a long one.
- **Secrets:** the token and the key are removed from every log line.

## 1. Create the Discord bot

1. In the [Discord Developer Portal](https://discord.com/developers/applications), choose **New Application** and name it `Echo Player`.
2. Under **Bot**, choose **Reset Token** and save the token. It is shown once.
3. Leave all three **Privileged Gateway Intents** off. The player only uses the Guilds and Guild Voice States intents, which aren't privileged.
4. Under **OAuth2 → URL Generator**, tick the `bot` scope and the **View Channels**, **Connect** and **Speak** permissions. Open the generated URL and add the bot to your server.
5. In Discord, turn on **Settings → Advanced → Developer Mode**. Then right-click the server for `DISCORD_GUILD_ID`, and the voice channel for `DISCORD_VOICE_CHANNEL_ID`, and choose **Copy ID**.

## 2. Create the player key

From an EchoDeck checkout with `DATABASE_URL` pointing at production:

```bash
npx tsx scripts/agent-key.ts create --name echo-player --scopes player:state
```

The key is printed once. It acts only in its owner's room, and with `player:state` it can only read the state and report finished tracks.

## 3. Settings

All settings come from the environment. The names are listed in [`.env.example`](.env.example). Keep the real file outside the repo, readable only by the service.

| Name | Required | Default | |
| --- | --- | --- | --- |
| `DISCORD_PLAYER_TOKEN` | yes | | The Echo Player bot token |
| `DISCORD_GUILD_ID` | yes | | Server id |
| `DISCORD_VOICE_CHANNEL_ID` | yes | | The one voice channel to play in |
| `ECHODECK_PLAYER_KEY` | yes | | Key with only `player:state` |
| `ECHODECK_BASE_URL` | no | `https://echodeck.avianage.in` | Must be `https://`, no path |
| `POLL_INTERVAL_MS` | no | `2500` | 2000 to 60000. The API allows 60 requests a minute per key |
| `EMPTY_GRACE_SECONDS` | no | `300` | How long to stay in an empty channel |
| `YTDLP_PATH` | no | `yt-dlp` | |
| `FFMPEG_PATH` | no | `ffmpeg` | |
| `YTDLP_COOKIES_FILE` | no | | Absolute path, outside this folder |
| `YTDLP_EXTRA_ARGS` | no | | Extra yt-dlp options, separated by spaces |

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

Update yt-dlp now and then (`yt-dlp -U`, or download it again). Most playback failures are an old yt-dlp.

## 4b. Or run with Docker

```bash
docker build -t echo-player player/
docker run -d --name echo-player --restart unless-stopped \
  --env-file /etc/echo-player/echo-player.env echo-player
```

The image contains no secrets. For cookies, mount the file and set `YTDLP_COOKIES_FILE` to its path inside the container.

## Development

```bash
cd player
npm ci
npm test
```

The tests use a fake EchoDeck room and a fake voice connection. They don't need Discord, yt-dlp, ffmpeg or a key.
