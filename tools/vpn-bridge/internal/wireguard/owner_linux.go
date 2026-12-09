package wireguard

import (
	"context"
	"encoding/binary"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// /proc/PID/net/tcp lists the whole network namespace. Match the exact
// listener inode against the child's file descriptors before trusting it.
func ownsListener(ctx context.Context, pid int, address string) bool {
	host, port, err := net.SplitHostPort(address)
	if err != nil || host != "127.0.0.1" || ctx.Err() != nil {
		return false
	}
	p, err := strconv.ParseUint(port, 10, 16)
	if err != nil {
		return false
	}
	needle := fmt.Sprintf("%08X:%04X", binary.NativeEndian.Uint32([]byte{127, 0, 0, 1}), p)
	proc := filepath.Join("/proc", strconv.Itoa(pid))
	table, err := os.ReadFile(filepath.Join(proc, "net/tcp"))
	if err != nil {
		return false
	}
	for _, line := range strings.Split(string(table), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 10 || fields[1] != needle || fields[3] != "0A" {
			continue
		}
		fds, err := os.ReadDir(filepath.Join(proc, "fd"))
		if err != nil {
			return false
		}
		want := "socket:[" + fields[9] + "]"
		for _, fd := range fds {
			if target, _ := os.Readlink(filepath.Join(proc, "fd", fd.Name())); target == want {
				return true
			}
		}
	}
	return false
}
