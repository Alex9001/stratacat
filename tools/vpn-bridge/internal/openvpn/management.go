package openvpn

import (
	"bufio"
	"context"
	"errors"
	"net"
	"slices"
	"strings"
	"time"

	"brandbrowser/tools/vpn-bridge/internal/childprocess"
)

func (systemRunner) RunOpenVPN(ctx context.Context, command Command, state func(bool), reconnect <-chan struct{}) error {
	i := slices.Index(command.Args, "--management")
	if i < 0 || i+1 >= len(command.Args) {
		return errors.New("missing OpenVPN management socket")
	}
	run, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := childprocess.Command(run, command.Name, command.Args...)
	if err := cmd.Start(); err != nil {
		return err
	}
	done := make(chan struct{})
	go func() { defer close(done); monitorManagement(run, command.Args[i+1], state, reconnect) }()
	err := cmd.Wait()
	cancel()
	<-done
	return err
}

func monitorManagement(ctx context.Context, path string, state func(bool), reconnect <-chan struct{}) {
	var conn net.Conn
	dialer := net.Dialer{}
	ticker := time.NewTicker(50 * time.Millisecond)
	defer ticker.Stop()
	for {
		var err error
		conn, err = dialer.DialContext(ctx, "unix", path)
		if err == nil {
			break
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
	handleManagement(ctx, conn, state, reconnect)
}

func handleManagement(ctx context.Context, conn net.Conn, state func(bool), reconnect <-chan struct{}) {
	defer conn.Close()
	defer state(false)
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	if _, err := conn.Write([]byte("state on\nstate\n")); err != nil {
		return
	}
	finished := make(chan struct{})
	defer close(finished)
	go func() {
		for {
			select {
			case <-finished:
				return
			case <-reconnect:
				if _, err := conn.Write([]byte("signal SIGUSR1\n")); err != nil {
					conn.Close()
					return
				}
			}
		}
	}()
	scanner := bufio.NewScanner(conn)
	for scanner.Scan() {
		// The one-shot state response has the same CSV layout without >STATE:.
		line := strings.TrimPrefix(scanner.Text(), ">STATE:")
		if len(line) == 0 || line[0] < '0' || line[0] > '9' {
			continue
		}
		fields := strings.SplitN(line, ",", 4)
		if len(fields) >= 3 {
			state(fields[1] == "CONNECTED" && fields[2] == "SUCCESS")
		}
	}
}
