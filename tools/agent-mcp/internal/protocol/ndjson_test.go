package protocol

import (
	"errors"
	"io"
	"strings"
	"testing"
	"testing/iotest"
)

func TestScannerRequiresCompleteFrames(t *testing.T) {
	scanner := Scanner(iotest.OneByteReader(strings.NewReader("{}\r\n[]\nnull")))
	for _, want := range []string{"{}\r", "[]"} {
		if !scanner.Scan() || scanner.Text() != want {
			t.Fatalf("frame = %q, want %q (%v)", scanner.Text(), want, scanner.Err())
		}
	}
	if scanner.Scan() || !errors.Is(scanner.Err(), io.ErrUnexpectedEOF) {
		t.Fatalf("expected a truncated frame error, got %v", scanner.Err())
	}
}
