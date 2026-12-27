//go:build windows

package main

import (
	"os/exec"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

const (
	createNoWindow                   = 0x08000000
	jobObjectExtendedLimitInfoClass  = 9
	jobObjectLimitKillOnJobClose     = 0x00002000
	processSetQuota                  = 0x0100
	processTerminate                 = 0x0001
)

var (
	modKernel32              = syscall.NewLazyDLL("kernel32.dll")
	procCreateJobObjectW     = modKernel32.NewProc("CreateJobObjectW")
	procSetInfoJobObject     = modKernel32.NewProc("SetInformationJobObject")
	procAssignProcessToJob   = modKernel32.NewProc("AssignProcessToJobObject")
)

type jobObjectBasicLimitInfo struct {
	PerProcessUserTimeLimit int64
	PerJobUserTimeLimit     int64
	LimitFlags              uint32
	MinimumWorkingSetSize   uintptr
	MaximumWorkingSetSize   uintptr
	ActiveProcessLimit      uint32
	Affinity                uintptr
	PriorityClass           uint32
	SchedulingClass         uint32
}

type jobObjectIOCounters struct {
	ReadOperationCount  uint64
	WriteOperationCount uint64
	OtherOperationCount uint64
	ReadTransferCount   uint64
	WriteTransferCount  uint64
	OtherTransferCount  uint64
}

type jobObjectExtendedLimitInfo struct {
	BasicLimitInformation jobObjectBasicLimitInfo
	IoInfo                jobObjectIOCounters
	ProcessMemoryLimit    uintptr
	JobMemoryLimit        uintptr
	PeakProcessMemoryUsed uintptr
	PeakJobMemoryUsed     uintptr
}

type amdlJobHandle struct {
	mu     sync.Mutex
	handle syscall.Handle
}

func ensureAmdlExecutable(bin string) {
	_ = bin
}

func configureAmdlCmd(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: createNoWindow,
	}
}

// attachAmdlJob binds the started amdl.exe to a Windows Job Object with
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE so even a hard kill or crash of
// amhelper.exe cannot leave an orphaned amdl.exe holding amdl.db locks.
// Failures degrade silently so older/restricted Windows environments still work.
func attachAmdlJob(cmd *exec.Cmd) *amdlJobHandle {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	job, _, _ := procCreateJobObjectW.Call(0, 0)
	if job == 0 {
		return nil
	}
	var info jobObjectExtendedLimitInfo
	info.BasicLimitInformation.LimitFlags = jobObjectLimitKillOnJobClose
	ok, _, _ := procSetInfoJobObject.Call(
		job,
		uintptr(jobObjectExtendedLimitInfoClass),
		uintptr(unsafe.Pointer(&info)),
		unsafe.Sizeof(info),
	)
	if ok == 0 {
		_ = syscall.CloseHandle(syscall.Handle(job))
		return nil
	}
	procHandle, err := syscall.OpenProcess(processSetQuota|processTerminate, false, uint32(cmd.Process.Pid))
	if err != nil {
		_ = syscall.CloseHandle(syscall.Handle(job))
		return nil
	}
	assigned, _, _ := procAssignProcessToJob.Call(job, uintptr(procHandle))
	_ = syscall.CloseHandle(procHandle)
	if assigned == 0 {
		_ = syscall.CloseHandle(syscall.Handle(job))
		return nil
	}
	return &amdlJobHandle{handle: syscall.Handle(job)}
}

func closeAmdlJob(h *amdlJobHandle) {
	if h == nil {
		return
	}
	h.mu.Lock()
	handle := h.handle
	h.handle = 0
	h.mu.Unlock()
	if handle != 0 {
		_ = syscall.CloseHandle(handle)
	}
}

func terminateAmdlProc(cmd *exec.Cmd, done <-chan struct{}) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	_ = cmd.Process.Kill()
	select {
	case <-done:
	case <-time.After(1200 * time.Millisecond):
	}
}
