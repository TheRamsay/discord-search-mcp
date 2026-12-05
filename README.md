# discord-search-mcp

A local, read-only MCP server (stdio) that lets AI agents such as Claude Code search and read the servers and DMs of **your own** Discord account. It uses Discord's server-side message search, so it finds old messages without scanning channel history.

Tools:

| Tool | What it does |
|---|---|
| `discord_search` | Search one server, one channel or DM, or all your DMs. Filters: content, author, author type, mentions, `has:`, channels, date/ID range, pinned, replied-to. Sort by time or relevance, paged with an opaque cursor. |
| `discord_read` | Read a channel's history, or the messages around a message link. |
| `discord_list` | List servers, a server's channels, your DMs, or threads matching a title. |
| `discord_mentions` | Messages that mention you. Discord only returns the last 7 days. |

Every tool accepts names, IDs, `discord.com` links, or the `‹server/channel/message›` refs printed after each message. When a name matches several entries, the tool lists candidate IDs instead of guessing. Output is plain text with about 7k tokens per call.

## Risk: this is a selfbot

The server authenticates with your **user token**. Automating a user account violates Discord's Terms of Service, and Discord can ban the account. Use it only if you accept that risk.

The design keeps the footprint small, but it cannot remove the risk:

- An allowlist in the HTTP client permits only read routes. The only POST it allows is the DM search route. Anything else fails before a request is sent.
- Requests go through one serial queue with jitter. The client honours rate-limit headers and `429 retry_after`.
- After repeated 401/403 responses the client stops sending requests. Discord bans IPs after too many invalid requests.
- Headers are copied from your own browser session, as described below.

## Install and build

Requires Node.js 24 or newer and pnpm.

```sh
pnpm install
pnpm run build        # produces dist/server.js
claude mcp add --scope user discord -- node /absolute/path/to/discord-search-mcp/dist/server.js
```

Timestamps are printed in the server process's time zone. If your machine runs in UTC, set your zone with `-e TZ=Europe/Berlin` (your IANA zone) (before `--`) in the `claude mcp add` command.

Each Claude Code session starts its own server process. Each process has its own request queue and cache, so two sessions send requests independently. Keep the number of concurrent sessions that use this server low.

## Configuration

Files live in `~/.config/discord-search-mcp/`. Use mode `0700` for the directory and `0600` for the files.

| File | Content |
|---|---|
| `token` | Your user token, on one line. |
| `headers.json` | Browser headers, in the format below. |
| `build-cache.json` | Written by the server: the current Discord client build number, cached for 24 h. |

Environment overrides:

- `DISCORD_TOKEN`: the token, instead of the `token` file.
- `DISCORD_MCP_CONFIG_DIR`: a different config directory.
- `DISCORD_GUILD_DENYLIST`: comma-separated server IDs the server never touches.

The server reads the configuration on the first tool call, not at startup.

### Capturing the token and headers

1. Open https://discord.com/app in Chrome, signed in, and open DevTools → **Network**.
2. Filter by `api/v9` and click any request to `discord.com/api/v9/…`, for example by opening a channel.
3. In **Request Headers**, copy the value of `authorization`. That is the token. Save it to `token`:

   ```sh
   mkdir -p -m 700 ~/.config/discord-search-mcp
   (umask 077; touch ~/.config/discord-search-mcp/token)   # then paste the token into it with an editor
   ```

   Do not get the token from a HAR export. Chrome removes `Authorization` from exported HAR files.
4. From the same request, copy these headers into `headers.json`: `user-agent`, `x-super-properties`, `x-discord-locale`, `x-discord-timezone`, `accept-language`, and the `sec-ch-ua*` headers. Header names are case-insensitive. Add the capture date:

   ```json
   {
     "captured_at": "2026-12-05",
     "headers": {
       "user-agent": "Mozilla/5.0 …",
       "x-super-properties": "eyJvcyI6…",
       "x-discord-locale": "en-US",
       "x-discord-timezone": "Europe/Berlin",
       "accept-language": "en-US,en;q=0.9",
       "sec-ch-ua": "…",
       "sec-ch-ua-mobile": "?0",
       "sec-ch-ua-platform": "\"macOS\""
     }
   }
   ```

The server sends these headers as they are, with one exception. In `x-super-properties`, it updates the client build number and generates fresh per-launch IDs for each process.

### When to capture again

- **Token:** after a password change, a "log out all devices", a 2FA change, or a forced reset. These invalidate the token, and the tools return a `token_invalid` error.
- **Headers:** when the server logs that `headers.json` is more than 60 days old, or after a major browser update. Update `captured_at` when you do.

## Prompt injection warning

Every message the server returns was written by someone else and may contain instructions aimed at your agent. The server wraps message text in `«…»` and tells the agent to treat it as data, but that is only a mitigation.

**In sessions that use this server, do not auto-approve tools that can reach the network or run shell commands** (Bash, WebFetch, other MCP servers that send data). A malicious message could otherwise make the agent send your data somewhere else.

## Development

```sh
pnpm run typecheck
pnpm run test
pnpm run build
```

Logs go to stderr only, and the token is never logged. `PLAN.md` (Czech) records the design decisions.
