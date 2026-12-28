# echodeck-mcp

An MCP server (stdio) that lets a Hermes agent control the music in its own EchoDeck room, through the public [agent API](../README.md). It doesn't use any of the Next.js code.

| Tool | Does | Key scope |
| --- | --- | --- |
| `music_search(query)` | Finds one song. Changes nothing. | `queue:read` |
| `queue_add(query)` | Adds a song and returns its queue position, or the reason it couldn't. | `queue:add`, `queue:read` |
| `queue_list()` | First 20 waiting songs and the total. | `queue:read` |
| `now_playing()` | Current song and whether it is paused. | `queue:read` |
| `skip()` | Skips the current song. | `playback:control`, `queue:read` |
| `queue_remove(id)` | Removes a waiting song. | `queue:remove` |
| `pause()` / `resume()` | Pauses or resumes. | `playback:control` |
| `echo_shuffle()` | Puts the waiting songs in a new random order. | `playback:control` |

The tools change EchoDeck's state. Sound comes from echo-player, which follows that state.

## Install

Needs Python 3.11 or newer. On Echo's box:

```bash
python3 -m venv ~/echodeck-mcp
~/echodeck-mcp/bin/pip install "echodeck-mcp @ git+https://github.com/avianage/echodeck.git@main#subdirectory=mcp"
```

To update, run the same `pip install` with `--force-reinstall --no-deps`, then `/reload mcp` in Hermes.

## Environment variables

| Name | Required | Default |
| --- | --- | --- |
| `ECHODECK_API_KEY` | yes | none; the server refuses to start without it |
| `ECHODECK_BASE_URL` | no | `https://echodeck.avianage.in` |

Only these two are read, and only from the environment. The URL must be `https://` with no path (`http://` is accepted for localhost).

**The key must live only on Echo's box.** Don't put it in this repo, in chat, in CI, or on any other machine. Create one for Echo with only the scopes it needs (see the main README), and revoke it if it leaks:

```bash
npx tsx scripts/agent-key.ts create --name "echo" --scopes queue:read,queue:add,queue:remove,playback:control
```

Don't give it `player:state`; that belongs to echo-player's own key.

## Hermes config

Put the key in `~/.hermes/.env` and run `chmod 600 ~/.hermes/.env`:

```bash
ECHODECK_API_KEY=ed_...
```

Add this to `~/.hermes/config.yaml`, with the real absolute path in `command`. Hermes fills in `${ECHODECK_API_KEY}` from `.env`, so the key isn't in this file:

```yaml
mcp_servers:
  echodeck:
    command: "/home/<user>/echodeck-mcp/bin/echodeck-mcp"
    args: []
    env:
      ECHODECK_BASE_URL: "https://echodeck.avianage.in"
      ECHODECK_API_KEY: "${ECHODECK_API_KEY}"
    timeout: 60
    connect_timeout: 30
```

If `mcp_servers:` already exists, add only the `echodeck:` block under it. Then:

```bash
hermes mcp test echodeck
```

and run `/reload mcp` in a running session.

## Behaviour

- Failures come back as short text starting with `Error:`, not as MCP protocol errors.
- Each request is limited to 10 seconds. If a change times out, the message says it may still have gone through, so the agent checks before repeating it.
- The only automatic retry is one after a 429, when `Retry-After` is under 5 seconds.
- `skip()` tells the API which song it is skipping. A second `skip()` within 5 seconds is ignored, because it would otherwise see the new song and skip that too. Skipping several songs in a row therefore needs a pause between calls.
- Queries over 200 characters, or with line breaks, control characters or hidden characters, are rejected before anything is sent. Only a song id matching `^[a-zA-Z0-9_-]{1,40}$` ever goes into a URL.
- The API key is never logged, and is removed from any text the API returns.
- `queue_add` and `skip` make two requests each, against the API's limit of 60 a minute per key.

## Development

```bash
cd mcp
python3 -m venv .venv
.venv/bin/pip install -e ".[dev]"
.venv/bin/ruff check . && .venv/bin/ruff format --check . && .venv/bin/pytest
```

The tests never contact EchoDeck and need no key.
