//go:build !linux

package wireguard

import (
	"context"
	"runtime"
	"strconv"
	"strings"
	"time"

	"brandbrowser/tools/vpn-bridge/internal/childprocess"
)

func ownsListener(ctx context.Context, pid int, address string) bool {
	ctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	process := strconv.Itoa(pid)
	if runtime.GOOS == "windows" {
		output, err := childprocess.Command(ctx, "netstat.exe", "-ano", "-p", "tcp").Output()
		if err != nil {
			return false
		}
		for _, line := range strings.Split(string(output), "\n") {
			fields := strings.Fields(line)
			if len(fields) >= 5 && fields[1] == address && fields[2] == "0.0.0.0:0" && fields[len(fields)-1] == process {
				return true
			}
		}
		return false
	}
	out, err := childprocess.Command(ctx, "lsof", "-nP", "-a", "-p", process, "-iTCP@"+address, "-sTCP:LISTEN", "-Fn").Output()
	return err == nil && strings.Contains("\n"+string(out), "\nn"+address+"\n")
}
