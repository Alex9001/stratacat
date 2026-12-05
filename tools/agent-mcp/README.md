# Brand Browser agent

This standalone Go 1.22 module builds `brandbrowser-agent` with the standard library. Enable agent access in Brand Browser and allow the target brand before starting a session.

```sh
go build -C tools/agent-mcp ./cmd/brandbrowser-agent
tools/agent-mcp/brandbrowser-agent discover
tools/agent-mcp/brandbrowser-agent --profile Work session start "Example Brand"
tools/agent-mcp/brandbrowser-agent open --block-media https://example.com
tools/agent-mcp/brandbrowser-agent extract --tab TAB_ID --mode markdown --max-chars 12000
tools/agent-mcp/brandbrowser-agent fetch --tab TAB_ID https://example.com/api --cache no-cache --response-type json
tools/agent-mcp/brandbrowser-agent batch --tab TAB_ID --steps '[{"action":"click","ref":"e1"},{"action":"fill","ref":"e2","text":"hello"}]' --snapshot-after
tools/agent-mcp/brandbrowser-agent snapshot --tab TAB_ID --format compact --max-nodes 500
tools/agent-mcp/brandbrowser-agent click --tab TAB_ID --ref ELEMENT_REF
tools/agent-mcp/brandbrowser-agent screenshot --tab TAB_ID -o screenshot.png
tools/agent-mcp/brandbrowser-agent release --tab TAB_ID
tools/agent-mcp/brandbrowser-agent session stop
```

Use `brandbrowser-agent mcp` as the command for a local MCP stdio server. Call `session_start` once to reuse its session across tools. The server stops its active session when stdin closes or the process receives SIGINT or SIGTERM. It exposes 26 tools.

For token-efficient, cookie/cache-aware browsing, prefer `extract` for page content and `brand_fetch` (`fetch` in the CLI) for requests that need the tab's browser cookies or cache. Use `snapshot` with `format: "compact"` and `max_nodes` when element references are needed, and `batch_actions` (`batch` in the CLI) to combine multi-step interactions into one call. `open_tab` accepts `block_media` to reduce bandwidth. Use `release_tab` (`release` in the CLI) to return a user-shared tab without closing it; use `close_tab` only for agent-owned tabs that should be closed.

The agent discovers live sockets in `$XDG_RUNTIME_DIR/bb` and `/tmp/bb-<uid>`. Use `--profile` when more than one browser profile is live. Use `--socket` or `BRANDBROWSER_AGENT_SOCK` to select a socket path directly. `--json` prints compact JSON. Run any command with `--help` for flags and use `--flag=false` for an explicit boolean false. Repeat array flags such as `upload --path file1 --path file2` or pass a JSON array. `batch --steps` accepts a JSON array of objects (or repeated JSON object flags), and `fetch --headers` accepts a JSON object.

CLI session starts save the socket, session ID, and reconnect token to a mode-0600 file at `$XDG_CACHE_HOME/brandbrowser-agent/session.json` or `~/.cache/brandbrowser-agent/session.json`. Use `--no-cache` to disable persistence and `--session` and `--token` (or `BRANDBROWSER_SESSION` and `BRANDBROWSER_SESSION_TOKEN`) to supply a handle explicitly.

The browser can call the same file broker through the CLI. Staging requires Linux amd64 or arm64 with `openat2` and defaults to a limit of 256 MiB per file. Use `--max-bytes` to override that cap.

```sh
brandbrowser-agent stage-file --root /path/to/upload-root --path nested/file.txt --dest /path/to/staging
```
