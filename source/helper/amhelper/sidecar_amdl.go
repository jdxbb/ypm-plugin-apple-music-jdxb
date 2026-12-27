package main

// Managed amdl v2.7 subprocess lifecycle (lazy startup, loopback port discovery,
// platform-aware binary resolution including Windows ARM64 -> x64 emulation
// fallback, and clean shutdown on EOF/signal).

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"
)

var amdlAddrRe = regexp.MustCompile(`addr=127\.0\.0\.1:(\d+)`)

type amdlStatusInfo struct {
	State          string   `json:"state"`
	Regions        []string `json:"regions"`
	Ready          bool     `json:"ready"`
	LoggedIn       bool     `json:"logged_in"`
	LoginSupported bool     `json:"loginSupported"`
}

type amdlInstance struct {
	base       string
	dataDir    string
	cmd        *exec.Cmd
	job        *amdlJobHandle
	closeJobFn func()
	done       chan struct{}

	mu     sync.RWMutex
	status amdlStatusInfo
}

func (a *amdlInstance) closeJob() {
	if a == nil {
		return
	}
	if a.closeJobFn != nil {
		a.closeJobFn()
		return
	}
	closeAmdlJob(a.job)
}

func (a *amdlInstance) closeProc() {
	if a == nil {
		return
	}
	if a.cmd != nil {
		terminateAmdlProc(a.cmd, a.done)
	}
	a.closeJob()
}

func (a *amdlInstance) alive() bool {
	if a == nil {
		return false
	}
	if a.done == nil {
		return true
	}
	select {
	case <-a.done:
		return false
	default:
		return true
	}
}

func (a *amdlInstance) getStatus() amdlStatusInfo {
	a.mu.RLock()
	defer a.mu.RUnlock()
	return a.status
}

func (a *amdlInstance) setStatus(st amdlStatusInfo) {
	a.mu.Lock()
	a.status = st
	a.mu.Unlock()
}

func amdlCandidateNames(goos, goarch string) []string {
	switch goos {
	case "darwin":
		if goarch == "arm64" {
			return []string{"amdl-darwin-arm64"}
		}
		return []string{"amdl-darwin-amd64"}
	case "linux":
		if goarch == "arm64" {
			return []string{"amdl-linux-arm64"}
		}
		return []string{"amdl-linux-amd64"}
	case "windows":
		if goarch == "arm64" {
			// Windows 11 on ARM runs x64 binaries natively via Prism emulation.
			return []string{"amdl-windows-arm64.exe", "amdl-windows-amd64.exe"}
		}
		return []string{"amdl-windows-amd64.exe"}
	default:
		return nil
	}
}

func resolveAmdlBinaryFor(goos, goarch string, cfg sidecarConfig, exePath string) string {
	if cfg.AmdlBinary != "" {
		if fi, err := os.Stat(cfg.AmdlBinary); err == nil && !fi.IsDir() {
			return cfg.AmdlBinary
		}
		return ""
	}
	var dirs []string
	if cfg.AmdlDir != "" {
		dirs = append(dirs, cfg.AmdlDir)
	} else if exePath != "" {
		exeDir := filepath.Dir(exePath)
		// Standard plugin layout: bin/amhelper* -> ../helper/amdl/
		dirs = append(dirs,
			filepath.Join(exeDir, "..", "helper", "amdl"),
			filepath.Join(exeDir, "helper", "amdl"),
		)
	}
	names := amdlCandidateNames(goos, goarch)
	for _, dir := range dirs {
		for _, name := range names {
			full := filepath.Join(dir, name)
			if fi, err := os.Stat(full); err == nil && !fi.IsDir() {
				return full
			}
		}
	}
	return ""
}

func queryAmdlStatus(parent context.Context, client *http.Client, base string, timeout time.Duration) amdlStatusInfo {
	if base == "" {
		return amdlStatusInfo{State: "down", Regions: []string{}}
	}
	if parent == nil {
		parent = context.Background()
	}
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/api/v1/wrapper/status", nil)
	if err != nil {
		return amdlStatusInfo{State: "down", Regions: []string{}}
	}
	res, err := client.Do(req)
	if err != nil {
		return amdlStatusInfo{State: "down", Regions: []string{}}
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return amdlStatusInfo{State: "down", Regions: []string{}}
	}
	var body struct {
		Ready          bool     `json:"ready"`
		LoggedIn       *bool    `json:"logged_in"`
		Regions        []string `json:"regions"`
		LoginSupported bool     `json:"login_supported"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&body); err != nil || body.LoggedIn == nil {
		return amdlStatusInfo{State: "down", Regions: []string{}}
	}
	state := "down"
	if *body.LoggedIn {
		state = "ready"
	} else if body.Ready {
		state = "login-required"
	}
	regions := body.Regions
	if regions == nil {
		regions = []string{}
	}
	return amdlStatusInfo{
		State:          state,
		Regions:        regions,
		Ready:          body.Ready,
		LoggedIn:       *body.LoggedIn,
		LoginSupported: body.LoginSupported,
	}
}

type amdlStartCall struct {
	done chan struct{}
	inst *amdlInstance
	err  error
}

type amdlManager struct {
	cfg        sidecarConfig
	client     *http.Client
	stopCtx    context.Context
	stopCancel context.CancelFunc

	mu           sync.Mutex
	inst         *amdlInstance
	starting     *amdlStartCall
	startFailure string
	stopped      bool
}

func startupReason(err error) string {
	switch {
	case err == nil:
		return ""
	case errors.Is(err, os.ErrPermission):
		return "engine_permission"
	case errors.Is(err, os.ErrNotExist), strings.HasPrefix(err.Error(), "AMDL_BINARY_NOT_FOUND"):
		return "engine_missing"
	case errors.Is(err, context.DeadlineExceeded), strings.Contains(err.Error(), "启动超时"):
		return "engine_timeout"
	case strings.HasPrefix(err.Error(), "mkdir amdl"):
		return "data_dir_failed"
	default:
		return "engine_start_failed"
	}
}

func (m *amdlManager) unavailableReason() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.startFailure != "" {
		return m.startFailure
	}
	return "engine_status_failed"
}

func newAmdlManager(cfg sidecarConfig, client *http.Client) *amdlManager {
	ctx, cancel := context.WithCancel(context.Background())
	return &amdlManager{
		cfg:        cfg,
		client:     client,
		stopCtx:    ctx,
		stopCancel: cancel,
	}
}

// ensure returns a running amdl instance and whether it was just started (so
// its status was freshly probed during startup). Both the first caller and
// concurrent callers respect ctx.Done() while startup runs in the background.
func (m *amdlManager) ensure(ctx context.Context) (*amdlInstance, bool) {
	if ctx == nil {
		ctx = context.Background()
	}
	for {
		m.mu.Lock()
		if m.stopped {
			m.mu.Unlock()
			return nil, false
		}
		if m.inst != nil {
			if m.inst.alive() {
				inst := m.inst
				m.mu.Unlock()
				return inst, false
			}
			// Drop dead instance that exited before m.inst was cleared and release any Job handle.
			dead := m.inst
			m.inst = nil
			m.mu.Unlock()
			dead.closeJob()
			continue
		}
		call := m.starting
		isStarter := false
		if call == nil {
			call = &amdlStartCall{done: make(chan struct{})}
			m.starting = call
			m.startFailure = ""
			isStarter = true
			go func(c *amdlStartCall) {
				inst, err := m.startOnce(m.stopCtx)
				if err == nil && inst != nil && !inst.alive() {
					err = errors.New("amdl exited during startup")
					inst.closeProc()
					inst = nil
				}

				var toKill *amdlInstance
				m.mu.Lock()
				m.startFailure = startupReason(err)
				if err == nil && !m.stopped && inst != nil && inst.alive() {
					m.inst = inst
				} else if inst != nil {
					toKill = inst
					inst = nil
				}
				m.mu.Unlock()

				if toKill != nil {
					toKill.closeProc()
				}

				if err != nil && !errors.Is(err, context.Canceled) {
					fmt.Fprintf(os.Stderr, "[amdl] 启动失败: %s\n", startupReason(err))
				}

				m.mu.Lock()
				c.inst = inst
				c.err = err
				if m.starting == c {
					m.starting = nil
				}
				close(c.done)
				m.mu.Unlock()
			}(call)
		}
		m.mu.Unlock()

		select {
		case <-call.done:
			if call.err != nil {
				return nil, false
			}
			if isStarter && call.inst != nil && call.inst.alive() {
				return call.inst, true
			}
			if !isStarter && call.inst == nil {
				return nil, false
			}
			continue
		case <-ctx.Done():
			return nil, false
		}
	}
}

func (m *amdlManager) ensureFresh(ctx context.Context) *amdlInstance {
	inst, fresh := m.ensure(ctx)
	if inst == nil || fresh {
		return inst
	}
	return m.refresh(ctx, inst)
}

func filterAmdlEnv(environ []string) []string {
	out := make([]string, 0, len(environ))
	for _, kv := range environ {
		key, _, hasEq := strings.Cut(kv, "=")
		if !hasEq {
			continue
		}
		if strings.HasPrefix(strings.ToUpper(strings.TrimSpace(key)), "AMDL_") {
			continue
		}
		out = append(out, kv)
	}
	return out
}

func sanitizeDiagnosticLine(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	lower := strings.ToLower(s)
	for _, sensitive := range []string{"token", "password", "cookie", "authorization", "secret", "bearer", "://"} {
		if strings.Contains(lower, sensitive) {
			return "[redacted]"
		}
	}
	if len(s) > 120 {
		s = s[:120] + "..."
	}
	return s
}

func (m *amdlManager) startOnce(ctx context.Context) (*amdlInstance, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if strings.TrimSpace(m.cfg.AmdlBase) != "" {
		base := strings.TrimRight(strings.TrimSpace(m.cfg.AmdlBase), "/")
		st := queryAmdlStatus(ctx, m.client, base, 4*time.Second)
		inst := &amdlInstance{base: base}
		inst.setStatus(st)
		return inst, nil
	}

	exePath, _ := os.Executable()
	bin := resolveAmdlBinaryFor(runtime.GOOS, runtime.GOARCH, m.cfg, exePath)
	if bin == "" {
		return nil, errors.New("AMDL_BINARY_NOT_FOUND:未找到 amdl 二进制(helper/amdl/),当前平台未随包分发")
	}

	dataDir := m.cfg.AmdlDataDir
	if dataDir == "" {
		baseDir := m.cfg.CacheDir
		if baseDir == "" {
			baseDir = os.TempDir()
		}
		dataDir = filepath.Join(baseDir, "amdl")
	}
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, fmt.Errorf("mkdir amdl data dir: %w", err)
	}

	dbPath := filepath.Join(dataDir, "amdl.db")
	ensureAmdlExecutable(bin)
	cmd := exec.Command(bin, "serve", "--listen", "127.0.0.1:0", "--db", dbPath, "--no-console")
	cmd.Dir = dataDir
	cmd.Env = filterAmdlEnv(os.Environ())
	configureAmdlCmd(cmd)

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	job := attachAmdlJob(cmd)
	var jobOnce sync.Once
	closeJob := func() {
		jobOnce.Do(func() {
			closeAmdlJob(job)
		})
	}

	// Drain stderr continuously so amdl never stalls on a full pipe; retain only a
	// sanitized last-line hint for early-exit diagnostics (never store/log secrets).
	var errLineMu sync.Mutex
	lastErrLine := ""
	go func() {
		sc := bufio.NewScanner(stderr)
		sc.Buffer(make([]byte, 0, 4096), 64*1024)
		for sc.Scan() {
			if cleaned := sanitizeDiagnosticLine(sc.Text()); cleaned != "" {
				errLineMu.Lock()
				lastErrLine = cleaned
				errLineMu.Unlock()
			}
		}
		_, _ = io.Copy(io.Discard, stderr)
	}()

	done := make(chan struct{})
	portCh := make(chan string, 1)
	go func() {
		reader := bufio.NewReader(stdout)
		var buf strings.Builder
		found := false
		tmp := make([]byte, 4096)
		for {
			n, rerr := reader.Read(tmp)
			if n > 0 && !found {
				buf.Write(tmp[:n])
				if m := amdlAddrRe.FindStringSubmatch(buf.String()); m != nil {
					found = true
					portCh <- "http://127.0.0.1:" + m[1]
					buf.Reset()
				} else if buf.Len() > 64*1024 {
					s := buf.String()
					buf.Reset()
					buf.WriteString(s[len(s)-4096:])
				}
			}
			if rerr != nil {
				return
			}
		}
	}()

	var waitErrMu sync.Mutex
	var waitErr error
	go func() {
		werr := cmd.Wait()
		waitErrMu.Lock()
		waitErr = werr
		waitErrMu.Unlock()
		close(done)
		closeJob()
		m.mu.Lock()
		if m.inst != nil && m.inst.cmd == cmd {
			m.inst = nil
		}
		m.mu.Unlock()
	}()

	select {
	case base := <-portCh:
		st := queryAmdlStatus(ctx, m.client, base, 4*time.Second)
		inst := &amdlInstance{base: base, dataDir: dataDir, cmd: cmd, job: job, closeJobFn: closeJob, done: done}
		if ctx.Err() != nil || !inst.alive() {
			inst.closeProc()
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, errors.New("amdl exited during startup")
		}
		inst.setStatus(st)
		fmt.Fprintf(os.Stderr, "[amdl] 已启动 %s state=%s\n", base, st.State)
		return inst, nil
	case <-ctx.Done():
		terminateAmdlProc(cmd, done)
		closeJob()
		return nil, ctx.Err()
	case <-done:
		closeJob()
		waitErrMu.Lock()
		werr := waitErr
		waitErrMu.Unlock()
		errLineMu.Lock()
		hint := lastErrLine
		errLineMu.Unlock()
		if hint != "" && hint != "[redacted]" {
			return nil, fmt.Errorf("amdl 提前退出 (%v): %s", werr, hint)
		}
		if werr != nil {
			return nil, fmt.Errorf("amdl 提前退出 (%v)", werr)
		}
		return nil, errors.New("amdl 提前退出")
	case <-time.After(20 * time.Second):
		terminateAmdlProc(cmd, done)
		closeJob()
		return nil, errors.New("amdl 启动超时(20s)")
	}
}

func (m *amdlManager) refresh(ctx context.Context, inst *amdlInstance) *amdlInstance {
	if inst != nil && inst.base != "" {
		inst.setStatus(queryAmdlStatus(ctx, m.client, inst.base, 4*time.Second))
	}
	return inst
}

func (m *amdlManager) stop() {
	m.mu.Lock()
	m.stopped = true
	cancel := m.stopCancel
	starting := m.starting
	inst := m.inst
	m.inst = nil
	m.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if starting != nil {
		<-starting.done
	}
	m.mu.Lock()
	if m.inst != nil {
		if inst == nil {
			inst = m.inst
		}
		m.inst = nil
	}
	m.mu.Unlock()
	if inst != nil {
		inst.closeProc()
	}
}
