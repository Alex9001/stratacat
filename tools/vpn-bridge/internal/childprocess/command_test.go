package childprocess

import (
	"context"
	"slices"
	"strings"
	"testing"
)

func TestCommandEnvironment(t *testing.T) {
	t.Setenv(ControlTokenEnv, "current")
	t.Setenv(legacyControlTokenEnv, "legacy")
	t.Setenv("BRIDGE_CHILD_SETTING", "keep")
	cmd := Command(context.Background(), "child")
	for _, entry := range cmd.Env {
		name, _, _ := strings.Cut(entry, "=")
		if strings.EqualFold(name, ControlTokenEnv) || strings.EqualFold(name, legacyControlTokenEnv) {
			t.Fatalf("child inherited %s", name)
		}
	}
	if !slices.Contains(cmd.Env, "BRIDGE_CHILD_SETTING=keep") {
		t.Fatal("child lost unrelated setting")
	}
}
