// Package cli provides the stratacat-agent command line.
package cli

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"

	"brandbrowser-agent/internal/browser"
	"brandbrowser-agent/internal/client"
	"brandbrowser-agent/internal/fsbroker"
	"brandbrowser-agent/internal/mcp"
)

type options struct {
	target           client.Target
	session          browser.SessionHandle
	compact, noCache bool
}

func (o *options) flags(fs *flag.FlagSet) {
	fs.StringVar(&o.target.Socket, "socket", o.target.Socket, "Browser agent socket path")
	fs.StringVar(&o.target.Profile, "profile", o.target.Profile, "Browser profile name or hash")
	fs.StringVar(&o.session.ID, "session", o.session.ID, "Agent session ID")
	fs.StringVar(&o.session.Token, "token", o.session.Token, "Agent session token")
	fs.BoolVar(&o.compact, "json", o.compact, "Print compact JSON")
	fs.BoolVar(&o.noCache, "no-cache", o.noCache, "Skip the persistent CLI session handle")
}

func Run(ctx context.Context, args []string, in io.Reader, out, stderr io.Writer) int {
	err := run(ctx, args, in, out, stderr)
	if err == nil || errors.Is(err, flag.ErrHelp) {
		return 0
	}
	fmt.Fprintln(stderr, "error:", err)
	return 1
}

func run(ctx context.Context, args []string, in io.Reader, out, stderr io.Writer) error {
	o := options{session: browser.SessionHandle{
		ID:    envOrLegacy("STRATACAT_SESSION", "BRANDBROWSER_SESSION"),
		Token: envOrLegacy("STRATACAT_SESSION_TOKEN", "BRANDBROWSER_SESSION_TOKEN"),
	}}
	global := flag.NewFlagSet("stratacat-agent", flag.ContinueOnError)
	global.SetOutput(stderr)
	global.Usage = func() { usage(stderr) }
	o.flags(global)
	if err := global.Parse(args); err != nil {
		return err
	}
	args = global.Args()
	if len(args) == 0 {
		usage(stderr)
		return errors.New("a subcommand is required")
	}

	name, args := args[0], args[1:]
	if name == "help" {
		usage(out)
		return nil
	}
	if name == "session" {
		if len(args) == 0 {
			return errors.New("usage: stratacat-agent session start|status|stop")
		}
		name, args = name+" "+args[0], args[1:]
	}
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.SetOutput(stderr)
	o.flags(fs)
	switch name {
	case "mcp", "discover":
		if err := parseFlags(fs, args); err != nil {
			return err
		}
		if fs.NArg() != 0 {
			return fmt.Errorf("%s takes no positional arguments", name)
		}
		if name == "mcp" {
			return mcp.Serve(ctx, in, out, mcp.Options{Target: o.target, Session: o.session})
		}
		if o.target.Socket != "" || o.target.Profile != "" || client.AgentSocketEnv() != "" {
			found, err := o.target.Resolve()
			if err != nil {
				return err
			}
			return printJSON(out, []client.Discovery{found}, o.compact)
		}
		return printJSON(out, client.Discover(), o.compact)
	case "stage-file":
		root := fs.String("root", "", "Session upload root")
		path := fs.String("path", "", "File to stage relative to the root, or an absolute path beneath it")
		dest := fs.String("dest", "", "Private staging directory")
		limit := fs.Int64("max-bytes", fsbroker.DefaultMaxSize, "Maximum upload size in bytes")
		if err := parseFlags(fs, args); err != nil {
			return err
		}
		if fs.NArg() != 0 {
			return errors.New("stage-file requires --root, --path, and --dest")
		}
		asset, err := fsbroker.StageFileWithLimit(*root, *path, *dest, *limit)
		if err != nil {
			return err
		}
		return printJSON(out, asset, true)
	}

	cmd, ok := commands[name]
	if !ok {
		return fmt.Errorf("unknown command %q", name)
	}
	tool, _ := browser.Lookup(cmd.tool)
	params, output, err := commandArgs(fs, args, cmd, tool)
	if err != nil {
		return err
	}
	return runCommand(ctx, o, tool, params, output, out, stderr)
}

func runCommand(ctx context.Context, o options, tool browser.Tool, params map[string]json.RawMessage, output string, out, stderr io.Writer) error {
	if tool.Session && !o.noCache {
		if err := o.useCachedSession(); err != nil {
			return err
		}
	}
	if tool.Session {
		if o.session.ID == "" {
			return errors.New("no active session; run session start or supply --session")
		}
		params["session_id"], _ = json.Marshal(o.session.ID)
	}
	ctx, cancel := context.WithTimeout(ctx, browser.CallTimeout(params))
	defer cancel()
	conn, err := client.Connect(ctx, o.target, o.session.Token)
	if err != nil {
		return err
	}
	defer conn.Close()

	var result json.RawMessage
	if err := conn.Call(ctx, tool.Method, params, &result); err != nil {
		return err
	}
	switch tool.Method {
	case "session.start":
		var started browser.SessionHandle
		if err := json.Unmarshal(result, &started); err != nil || started.ID == "" || started.Token == "" {
			return errors.New("browser did not return a reconnectable session handle")
		}
		if !o.noCache {
			if err := saveSession(cachedSession{SessionHandle: started, Socket: conn.SocketPath()}); err != nil {
				fmt.Fprintln(stderr, "could not save session handle:", err)
			}
		}
	case "session.stop":
		if !o.noCache {
			if err := clearSession(o.session.ID, conn.SocketPath()); err != nil {
				fmt.Fprintln(stderr, "could not clear session handle:", err)
			}
		}
	case "page.screenshot":
		if output != "" {
			return writeScreenshot(output, result)
		}
	}
	return printJSON(out, result, o.compact)
}

func writeScreenshot(path string, result json.RawMessage) error {
	var image browser.Screenshot
	if err := json.Unmarshal(result, &image); err != nil {
		return err
	}
	if image.Base64 == "" || (image.MIMEType != "image/png" && image.MIMEType != "image/webp") {
		return errors.New("browser returned an invalid screenshot")
	}
	data, err := base64.StdEncoding.DecodeString(image.Base64)
	if err != nil {
		return fmt.Errorf("decode screenshot: %w", err)
	}
	return os.WriteFile(path, data, 0600)
}

func printJSON(w io.Writer, value any, compact bool) error {
	enc := json.NewEncoder(w)
	if !compact {
		enc.SetIndent("", "  ")
	}
	return enc.Encode(value)
}

func envOrLegacy(primary, legacy string) string {
	if value := os.Getenv(primary); value != "" {
		return value
	}
	return os.Getenv(legacy)
}

func usage(w io.Writer) {
	fmt.Fprint(w, `Usage: stratacat-agent [options] command [arguments]
Commands:
  mcp, discover, stage-file
  brands, session start|status|stop, tabs, open, close, release, navigate
  snapshot, extract, fetch, screenshot, click, hover, drag, scroll
  fill, insert, press, select, batch, upload, wait, dialog, handoff

Options: --socket PATH, --profile NAME, --session ID, --token TOKEN, --json, --no-cache
Run a command with --help for its flags.
`)
}

// parseFlags allows flags before or after positional arguments.
func parseFlags(fs *flag.FlagSet, args []string) error {
	var flags, positional []string
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			positional = append(positional, args[i+1:]...)
			break
		}
		if !strings.HasPrefix(arg, "-") || arg == "-" {
			positional = append(positional, arg)
			continue
		}
		flags = append(flags, arg)
		name, _, assigned := strings.Cut(strings.TrimLeft(arg, "-"), "=")
		f := fs.Lookup(name)
		if assigned || f == nil {
			continue
		}
		if b, ok := f.Value.(interface{ IsBoolFlag() bool }); ok && b.IsBoolFlag() {
			continue
		}
		if i+1 < len(args) {
			i++
			flags = append(flags, args[i])
		}
	}
	if len(positional) > 0 {
		flags = append(append(flags, "--"), positional...)
	}
	return fs.Parse(flags)
}
