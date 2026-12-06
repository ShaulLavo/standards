//go:build unix

package baseline

import (
	"errors"
	"os"
	"syscall"
)

func isMissingOrNotDir(err error) bool {
	return errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOTDIR)
}
