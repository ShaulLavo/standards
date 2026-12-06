//go:build !unix

package baseline

import (
	"errors"
	"os"
	"syscall"
)

// windowsErrorDirectory is Win32 ERROR_DIRECTORY (267): "The directory name is invalid."
const windowsErrorDirectory = syscall.Errno(267)

func isMissingOrNotDir(err error) bool {
	return errors.Is(err, os.ErrNotExist) || errors.Is(err, windowsErrorDirectory)
}
