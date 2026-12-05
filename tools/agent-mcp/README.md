# Brand Browser agent

This standalone Go 1.22 module builds `brandbrowser-agent` with the standard library. Enable agent access in Brand Browser and allow the target brand before starting a session.

```sh
go build -C tools/agent-mcp ./cmd/brandbrowser-agent
tools/agent-mcp/brandbrowser-agent discover
tools/agent-mcp/brandbrowser-agent --profile Work session start "Example Brand"
tools/agent-mcp/brandbrowser-agent open https://example.com
tools/agent-mcp/brandbrowser-agent snapshot --tab TAB_ID
tools/agent-mcp/brandbrowser-agent click --tab TAB_ID --ref ELEMENT_REF
tools/agent-mcp/brandbrowser-agent screenshot --tab TAB_ID -o screenshot.png
tools/agent-mcp/brandbrowser-agent session stop
```

Use `brandbrowser-agent mcp` as the command for a local MCP stdio server. Call `session_start` once to reuse its session across tools. The server stops its active session when stdin closes or the process receives SIGINT or SIGTERM.

The agent discovers live sockets in `$XDG_RUNTIME_DIR/bb` and `/tmp/bb-<uid>`. Use `--profile` when more than one browser profile is live. Use `--socket` or `BRANDBROWSER_AGENT_SOCK` to select a socket path directly. `--json` prints compact JSON. Run any command with `--help` for flags and use `--flag=false` for an explicit boolean false. Repeat array flags such as `upload --path file1 --path file2` or pass a JSON array.

CLI session starts save the socket, session ID, and reconnect token to a mode-0600 file at `$XDG_CACHE_HOME/brandbrowser-agent/session.json` or `~/.cache/brandbrowser-agent/session.json`. Use `--no-cache` to disable persistence and `--session` and `--token` (or `BRANDBROWSER_SESSION` and `BRANDBROWSER_SESSION_TOKEN`) to supply a handle explicitly.

The browser can call the same file broker through the CLI. Staging requires Linux amd64 or arm64 with `openat2` and defaults to a limit of 256 MiB per file. Use `--max-bytes` to override that cap.

```sh
brandbrowser-agent stage-file --root /path/to/upload-root --path nested/file.txt --dest /path/to/staging
```
