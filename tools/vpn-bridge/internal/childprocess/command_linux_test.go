package childprocess

import (
	"context"
	"syscall"
	"testing"
)

func TestCommandParentDeathSignal(t *testing.T) {
	cmd := Command(context.Background(), "child")
	if cmd.SysProcAttr == nil || cmd.SysProcAttr.Pdeathsig != syscall.SIGKILL {
		t.Fatal("child must receive SIGKILL on parent death")
	}
}
