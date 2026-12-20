//go:build windows

package instance

import (
	"errors"
	"syscall"
)

// processQueryInformation is PROCESS_QUERY_INFORMATION (0x0400), not
// exported by the standard syscall package on this platform.
const processQueryInformation = 0x0400

// stillActive is the exit code GetExitCodeProcess reports for a
// process that has not terminated.
const stillActive = 259

var (
	errInvalidParameter = syscall.Errno(87) // ERROR_INVALID_PARAMETER
	errAccessDenied     = syscall.Errno(5)  // ERROR_ACCESS_DENIED
)

// pidStateDefault reports the liveness of pid using only the standard
// syscall surface. A pid this process may not query still exists, so
// access denied counts as alive rather than dead; only the outcome
// that proves no such process remains counts as confirmed dead.
func pidStateDefault(pid int) pidState {
	if pid <= 0 {
		return pidUnknown
	}
	handle, err := syscall.OpenProcess(processQueryInformation, false, uint32(pid))
	if err != nil {
		var errno syscall.Errno
		if errors.As(err, &errno) {
			switch errno {
			case errInvalidParameter:
				// No such process: the pid is gone.
				return pidDead
			case errAccessDenied:
				// The process exists but cannot be queried with
				// these rights; never treat it as dead.
				return pidAlive
			}
		}
		return pidUnknown
	}
	defer func() { _ = syscall.CloseHandle(handle) }()
	var code uint32
	if err := syscall.GetExitCodeProcess(handle, &code); err != nil {
		return pidUnknown
	}
	if code != stillActive {
		return pidDead
	}
	return pidAlive
}
