//go:build !linux

package openvpn

import (
	"errors"
	"io"
)

func ServeProxy(io.Reader, io.Writer) error {
	return errors.New("OpenVPN network namespaces require Linux")
}
