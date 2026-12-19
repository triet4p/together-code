//go:build windows

package instance

import "syscall"

// processQueryInformation is PROCESS_QUERY_INFORMATION (0x0400), not
// exported by the standard syscall package on this platform.
const processQueryInformation = 0x0400

func pidAliveDefault(pid int) bool {
	if pid <= 0 {
		return false
	}
	handle, err := syscall.OpenProcess(processQueryInformation, false, uint32(pid))
	if err != nil {
		return false
	}
	_ = syscall.CloseHandle(handle)
	return true
}
