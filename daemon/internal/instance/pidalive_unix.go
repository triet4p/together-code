//go:build !windows

package instance

import (
	"errors"
	"os"
	"syscall"
)

// pidStateDefault reports the liveness of pid. Only ESRCH — no such
// process — confirms death; EPERM proves the pid exists but belongs
// to another user, so it counts as alive rather than dead.
func pidStateDefault(pid int) pidState {
	if pid <= 0 {
		return pidUnknown
	}
	proc, err := os.FindProcess(pid)
	if err != nil {
		if errors.Is(err, syscall.ESRCH) {
			return pidDead
		}
		return pidUnknown
	}
	err = proc.Signal(syscall.Signal(0))
	if err == nil {
		return pidAlive
	}
	if errors.Is(err, syscall.ESRCH) {
		return pidDead
	}
	if errors.Is(err, syscall.EPERM) {
		return pidAlive
	}
	return pidUnknown
}
