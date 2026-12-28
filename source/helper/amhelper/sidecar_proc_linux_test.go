//go:build linux

package main

import (
	"os/exec"
	"syscall"
	"testing"
)

func TestConfigureAmdlCmdSetsLinuxPdeathsig(t *testing.T) {
	cmd := exec.Command("/bin/true")
	configureAmdlCmd(cmd)
	if cmd.SysProcAttr == nil || cmd.SysProcAttr.Pdeathsig != syscall.SIGTERM {
		t.Fatalf("expected Pdeathsig=SIGTERM, got %+v", cmd.SysProcAttr)
	}
}
