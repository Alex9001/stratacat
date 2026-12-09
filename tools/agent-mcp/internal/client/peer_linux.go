package client

import (
	"errors"
	"net"
	"os"
	"syscall"
)

func verifyPeer(conn *net.UnixConn, pid int) error {
	raw, err := conn.SyscallConn()
	if err != nil {
		return err
	}
	var cred *syscall.Ucred
	var socketErr error
	if err := raw.Control(func(fd uintptr) {
		cred, socketErr = syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
	}); err != nil {
		return err
	}
	if socketErr != nil {
		return socketErr
	}
	if cred.Uid != uint32(os.Getuid()) {
		return errors.New("agent socket peer is owned by a different user")
	}
	if pid != 0 && int(cred.Pid) != pid {
		return errors.New("agent socket peer PID differs from discovery record")
	}
	return nil
}
