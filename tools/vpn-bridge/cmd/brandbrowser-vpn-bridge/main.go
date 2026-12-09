package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"brandbrowser/tools/vpn-bridge/internal/childprocess"
	"brandbrowser/tools/vpn-bridge/internal/control"
	"brandbrowser/tools/vpn-bridge/internal/openvpn"
	"brandbrowser/tools/vpn-bridge/internal/wireguard"
)

const version = "0.1.0"

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

func run(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		usage(stderr)
		return 2
	}
	var err error
	switch args[0] {
	case "validate":
		err = runValidate(args[1:], stdout)
	case "generate-wireproxy":
		err = runGenerateWireproxy(args[1:], stdout)
	case "serve-control":
		err = runServeControl(args[1:], stdout, stderr)
	case "_netns-socks":
		err = openvpn.ServeProxy(os.Stdin, os.Stdout)
	case "version":
		fmt.Fprintf(stdout, "stratacat-vpn-bridge %s\n", version)
	case "help", "-h", "--help":
		usage(stdout)
	default:
		err = fmt.Errorf("unknown subcommand %q", args[0])
	}
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	return 0
}

func usage(w io.Writer) {
	fmt.Fprint(w, `stratacat-vpn-bridge - local VPN bridge sidecar

Usage:
  stratacat-vpn-bridge validate -type wireguard|openvpn -config PATH
  stratacat-vpn-bridge generate-wireproxy -config PATH -output PATH [-print-credentials]
  stratacat-vpn-bridge serve-control [-addr 127.0.0.1:PORT | -socket PATH] -token-file PATH [-workdir DIR]
  stratacat-vpn-bridge version

The control bearer token may also be supplied with STRATACAT_VPN_BRIDGE_TOKEN
(BRANDBROWSER_VPN_BRIDGE_TOKEN remains accepted).
`)
}

type stringListFlag []string

func (f *stringListFlag) String() string {
	return strings.Join(*f, ",")
}

func (f *stringListFlag) Set(value string) error {
	for _, item := range strings.Split(value, ",") {
		item = strings.TrimSpace(item)
		if item == "" {
			return errors.New("empty directive name")
		}
		*f = append(*f, item)
	}
	return nil
}

func runValidate(args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("validate", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	typeName := fs.String("type", "", "tunnel type: wireguard or openvpn")
	configPath := fs.String("config", "", "configuration path")
	var allowDangerous stringListFlag
	fs.Var(&allowDangerous, "allow-dangerous", "explicitly allow dangerous OpenVPN directive (repeatable or comma-separated)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *typeName == "" || *configPath == "" {
		return errors.New("validate requires -type and -config")
	}
	data, err := os.ReadFile(*configPath)
	if err != nil {
		return fmt.Errorf("read config: %w", err)
	}
	switch strings.ToLower(*typeName) {
	case "wireguard", "wireproxy", "wg":
		_, err = wireguard.Parse(data)
	case "openvpn", "ovpn":
		_, err = openvpn.ParseWithOptions(data, openvpn.ValidateOptions{AllowDangerous: allowDangerous})
	default:
		return errors.New("unsupported tunnel type")
	}
	if err != nil {
		return err
	}
	return json.NewEncoder(stdout).Encode(map[string]any{"valid": true, "type": strings.ToLower(*typeName)})
}

func runGenerateWireproxy(args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("generate-wireproxy", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	configPath := fs.String("config", "", "WireGuard configuration path")
	outputPath := fs.String("output", "", "wireproxy output path")
	printCredentials := fs.Bool("print-credentials", false, "print generated SOCKS5 credentials")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *configPath == "" || *outputPath == "" {
		return errors.New("generate-wireproxy requires -config and -output")
	}
	data, err := os.ReadFile(*configPath)
	if err != nil {
		return fmt.Errorf("read config: %w", err)
	}
	cfg, err := wireguard.Parse(data)
	if err != nil {
		return err
	}
	generated, err := wireguard.Generate(cfg, wireguard.GenerateOptions{})
	if err != nil {
		return err
	}
	if err := wireguard.WriteFile(*outputPath, generated); err != nil {
		return err
	}
	response := map[string]any{
		"output":       *outputPath,
		"bind_address": generated.BindAddress,
	}
	if *printCredentials {
		response["username"] = generated.Username
		response["password"] = generated.Password
	}
	return json.NewEncoder(stdout).Encode(response)
}

func runServeControl(args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("serve-control", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	address := fs.String("addr", "127.0.0.1:0", "loopback TCP listen address")
	socketPath := fs.String("socket", "", "UNIX socket path")
	token := fs.String("token", "", "bearer token (prefer -token-file or environment)")
	tokenFile := fs.String("token-file", "", "file containing bearer token")
	workdir := fs.String("workdir", "", "runtime work directory")
	wireproxyPath := fs.String("wireproxy", "wireproxy", "wireproxy binary")
	openvpnPath := fs.String("openvpn", "openvpn", "openvpn binary")
	ipPath := fs.String("ip", "ip", "ip binary")
	var openvpnAllowDangerous stringListFlag
	fs.Var(&openvpnAllowDangerous, "allow-openvpn-directive", "permit control clients to opt into a named OpenVPN directive")
	if err := fs.Parse(args); err != nil {
		return errors.New("invalid serve-control arguments")
	}
	if *socketPath != "" {
		explicitAddress := false
		fs.Visit(func(f *flag.Flag) { explicitAddress = explicitAddress || f.Name == "addr" })
		if explicitAddress {
			return errors.New("serve-control accepts only one of -addr or -socket")
		}
		*address = ""
	}

	resolvedToken, err := resolveToken(*token, *tokenFile)
	if err != nil {
		return err
	}
	if *workdir == "" {
		cacheDir, err := os.UserCacheDir()
		if err != nil {
			return errors.New("workdir is required when user cache directory is unavailable")
		}
		*workdir = filepath.Join(cacheDir, "stratacat", "vpn-bridge")
	}
	manager, err := control.NewManager(control.ManagerConfig{
		WorkDir:               *workdir,
		WireproxyPath:         *wireproxyPath,
		OpenVPNPath:           *openvpnPath,
		IPPath:                *ipPath,
		OpenVPNAllowDangerous: openvpnAllowDangerous,
	})
	if err != nil {
		return err
	}
	server, err := control.NewServer(control.ServerConfig{
		Token:      resolvedToken,
		Address:    *address,
		UnixSocket: *socketPath,
		Version:    version,
	}, manager)
	if err != nil {
		return err
	}
	if err := server.Start(); err != nil {
		return err
	}
	if *socketPath != "" {
		fmt.Fprintf(stdout, "control socket: %s\n", *socketPath)
	} else {
		fmt.Fprintf(stdout, "control address: %s\n", server.Addr())
	}
	fmt.Fprintln(stderr, "control server started")

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	<-ctx.Done()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	serverErr := server.Close(shutdownCtx)
	tunnelCtx, stopTunnels := context.WithTimeout(context.Background(), 15*time.Second)
	defer stopTunnels()
	return errors.Join(serverErr, manager.Close(tunnelCtx))
}

func resolveToken(flagToken, tokenFile string) (string, error) {
	if flagToken != "" {
		return flagToken, nil
	}
	if tokenFile != "" {
		data, err := os.ReadFile(tokenFile)
		if err != nil {
			return "", fmt.Errorf("read token file: %w", err)
		}
		return strings.TrimSpace(string(data)), nil
	}
	for _, key := range []string{childprocess.ControlTokenEnv, "BRANDBROWSER_VPN_BRIDGE_TOKEN"} {
		if env := strings.TrimSpace(os.Getenv(key)); env != "" {
			return env, nil
		}
	}
	return "", errors.New("serve-control requires -token-file, -token, or STRATACAT_VPN_BRIDGE_TOKEN")
}
