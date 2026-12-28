//go:build !windows && !linux

package main

import "os/exec"

func configureAmdlCmd(cmd *exec.Cmd) {
	// Non-Linux Unix systems (e.g. macOS) do not support Pdeathsig.
	_ = cmd
}
