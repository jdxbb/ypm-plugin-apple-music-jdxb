//go:build !windows

package main

import (
	"os"
	"os/exec"
	"syscall"
	"time"
)

// ensureAmdlExecutable restores user execute permission (u+x) when a host's zip
// extractor strips POSIX mode bits on macOS/Linux (e.g. Dart File.writeAsBytes).
func ensureAmdlExecutable(bin string) {
	info, err := os.Stat(bin)
	if err != nil || info.IsDir() {
		return
	}
	if info.Mode()&0o100 == 0 {
		_ = os.Chmod(bin, info.Mode()|0o100)
	}
}

func configureAmdlCmd(cmd *exec.Cmd) {
	// No special process creation flags required on Unix.
	_ = cmd
}

type amdlJobHandle struct{}

func attachAmdlJob(cmd *exec.Cmd) *amdlJobHandle {
	_ = cmd
	return nil
}

func closeAmdlJob(h *amdlJobHandle) {
	_ = h
}

func terminateAmdlProc(cmd *exec.Cmd, done <-chan struct{}) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	_ = cmd.Process.Signal(syscall.SIGTERM)
	select {
	case <-done:
		return
	case <-time.After(1200 * time.Millisecond):
	}
	_ = cmd.Process.Kill()
	select {
	case <-done:
	case <-time.After(500 * time.Millisecond):
	}
}
