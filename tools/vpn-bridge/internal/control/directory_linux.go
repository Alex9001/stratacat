package control

import (
	"fmt"
	"os"
)

// Only the bridge uses this path. External processes receive realPath.
func directoryPath(file *os.File, _ string) string {
	return fmt.Sprintf("/proc/self/fd/%d", file.Fd())
}
