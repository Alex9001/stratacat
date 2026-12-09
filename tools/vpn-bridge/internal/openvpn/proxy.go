package openvpn

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"time"

	"brandbrowser/tools/vpn-bridge/internal/childprocess"
)

type ProxyConfig struct {
	Device   string
	DNS      string
	Username string
	Password string
}

// StartProxy passes a host loopback socket into the network namespace so the
// browser can connect without exposing a listener on the VPN's interfaces.
type ProxyProcess struct {
	Wait    func() error
	Control io.WriteCloser
}

func StartProxy(ctx context.Context, plan *LaunchPlan, executable string, listener *net.TCPListener, cfg ProxyConfig) (*ProxyProcess, error) {
	file, err := listener.File()
	if err != nil {
		return nil, errors.New("failed duplicating OpenVPN SOCKS listener")
	}
	defer file.Close()
	args := []string{"netns", "exec", plan.Namespace, executable, "_netns-socks"}
	cmd := childprocess.Command(ctx, plan.OpenVPN.Name, args...)
	cmd.ExtraFiles = append(cmd.ExtraFiles, file)
	settings, err := json.Marshal(cfg)
	if err != nil {
		return nil, errors.New("failed encoding OpenVPN SOCKS settings")
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, errors.New("failed opening OpenVPN SOCKS settings pipe")
	}
	ready, err := cmd.StdoutPipe()
	if err != nil {
		stdin.Close()
		return nil, errors.New("failed opening OpenVPN SOCKS readiness pipe")
	}
	if err := cmd.Start(); err != nil {
		return nil, errors.New("failed launching OpenVPN SOCKS process")
	}
	started := make(chan error, 1)
	go func() {
		if _, err := stdin.Write(append(settings, '\n')); err != nil {
			started <- err
			return
		}
		var signal [1]byte
		_, err := io.ReadFull(ready, signal[:])
		if err == nil && signal[0] != 1 {
			err = errors.New("unexpected OpenVPN SOCKS readiness response")
		}
		started <- err
	}()
	timer := time.NewTimer(3 * time.Second)
	defer timer.Stop()
	select {
	case err := <-started:
		if err == nil {
			return &ProxyProcess{Wait: cmd.Wait, Control: stdin}, nil
		}
	case <-ctx.Done():
	case <-timer.C:
	}
	_ = cmd.Process.Kill()
	_ = cmd.Wait()
	return nil, errors.New("OpenVPN SOCKS process did not become ready")
}
