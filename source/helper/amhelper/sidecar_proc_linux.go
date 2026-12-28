//go:build linux

package main

import (
	"os/exec"
	"syscall"
)

// configureAmdlCmd ensures the kernel sends SIGTERM to amdl if amhelper dies
// unexpectedly (e.g. host crash or single-process SIGKILL), preventing orphan
// amdl processes from holding amdl.db locks on Linux.
func configureAmdlCmd(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.Pdeathsig = syscall.SIGTERM
}
