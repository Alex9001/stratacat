// Package childprocess starts sidecar subprocesses with the control token
// removed from their environment.
package childprocess

import (
	"context"
	"os/exec"
	"slices"
	"strings"
)

const (
	ControlTokenEnv       = "STRATACAT_VPN_BRIDGE_TOKEN"
	legacyControlTokenEnv = "BRANDBROWSER_VPN_BRIDGE_TOKEN"
)

func Command(ctx context.Context, binary string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, binary, args...)
	bindToParent(cmd)
	cmd.Env = slices.DeleteFunc(cmd.Environ(), func(entry string) bool {
		key, _, _ := strings.Cut(entry, "=")
		return strings.EqualFold(key, ControlTokenEnv) || strings.EqualFold(key, legacyControlTokenEnv)
	})
	return cmd
}
