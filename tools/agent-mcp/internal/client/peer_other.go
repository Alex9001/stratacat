//go:build !linux

package client

import (
	"net"
	"path/filepath"
)

func verifyPeer(conn *net.UnixConn, pid int) error {
	return verifyPrivateDir(filepath.Dir(conn.RemoteAddr().String()))
}
