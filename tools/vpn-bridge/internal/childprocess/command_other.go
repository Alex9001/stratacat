//go:build !linux

package childprocess

import "os/exec"

func bindToParent(*exec.Cmd) {}
