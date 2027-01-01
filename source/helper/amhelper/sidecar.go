package main

// Online ALAC / Hi-Res sidecar mode (replaces bin/amserver + helper/server/*.js).
// Pure Go implementation: embeds login-page.html, manages amdl child process,
// resolves fMP4 plans, decrypts CBCS samples with crypto/aes, and serves
// progressive MP4 with exact Range/206/416 support on 127.0.0.1.

import (
	"context"
	"crypto/rand"
	_ "embed"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

//go:embed login-page.html
var sidecarLoginPageHTML []byte

const sidecarAppleUA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"

type sidecarConfig struct {
	Port           int    `json:"port"`
	CacheDir       string `json:"cacheDir"`
	Storefront     string `json:"storefront"`
	AudioPolicy    string `json:"audioPolicy"`
	Language       string `json:"language"`
	DeveloperToken string `json:"developerToken"`
	AmdlBase       string `json:"amdlBase"`
	AmdlBinary     string `json:"amdlBinary"`
	AmdlDir        string `json:"amdlDir"`
	AmdlDataDir    string `json:"amdlDataDir"`
	AmpApiBase     string `json:"ampApiBase"`
}

type amdlKeyMaterial struct {
	Key []byte
	IV  []byte
}

type amdlFragment struct {
	URL        string
	Samples    []sidecarSample
	MdatOffset int64
	MdatLen    int64
	KeyURI     string
}

type amdlPlanMeta struct {
	Codec            string
	BitDepth         int
	SampleRate       int
	Bitrate          int
	DurationMs       int
	Quality          string
	RequestedQuality string
	FallbackReason   string
}

type amdlPlan struct {
	InitInfo     *sidecarInitInfo
	Head         []byte
	Fragments    []amdlFragment
	Samples      []sidecarSample
	TotalPayload int64
	Keys         map[string]amdlKeyMaterial
	IVSource     []byte
	Meta         amdlPlanMeta
	Loudness     *Loudness
	ExpiresAt    time.Time
}

type planCall struct {
	done chan struct{}
	plan *amdlPlan
	err  error
}

const (
	maxCachedPlans      = 64
	maxSidecarLogBytes  = 2 << 20  // 2 MiB cap for sidecar.log
	maxSidecarInitBytes = 16 << 20 // 16 MiB cap for init segment
	maxSidecarMoofBytes = 16 << 20 // 16 MiB cap for single moof box
)

type sidecarServer struct {
	cfgMu        sync.RWMutex
	cfg          sidecarConfig
	secretPrefix string
	amdl         *amdlManager
	amdlClient   *http.Client // Loopback-only client for local amdl backend (Proxy: nil)
	extClient    *http.Client // External client for amp-api & Apple CDN (ProxyFromEnvironment + HTTP/2)

	logMu              sync.Mutex
	planMu             sync.Mutex
	planEpoch          uint64
	loginProbe         string // guarded by planMu, scoped to login epoch
	detectedStorefront string // guarded by planMu, scoped to login epoch
	planCtx            context.Context
	planCancel         context.CancelFunc
	plans              map[string]*amdlPlan
	inflight           map[string]*planCall
	songEpochs         map[string]uint64
}

func newSidecarServer(cfg sidecarConfig, secret string) *sidecarServer {
	if cfg.Storefront == "" {
		cfg.Storefront = "cn"
	}
	amdlTransport := &http.Transport{
		Proxy:               nil, // Never send 127.0.0.1 amdl traffic through a system/env proxy
		DialContext:         (&net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		MaxIdleConns:        16,
		MaxIdleConnsPerHost: 8,
		IdleConnTimeout:     30 * time.Second,
	}
	amdlClient := &http.Client{Transport: amdlTransport}

	extTransport := http.DefaultTransport.(*http.Transport).Clone()
	extTransport.MaxIdleConns = 32
	extTransport.MaxIdleConnsPerHost = 12
	extTransport.TLSHandshakeTimeout = 5 * time.Second
	extTransport.ResponseHeaderTimeout = 10 * time.Second
	extTransport.IdleConnTimeout = 30 * time.Second
	extClient := &http.Client{Transport: extTransport}

	planCtx, planCancel := context.WithCancel(context.Background())

	return &sidecarServer{
		cfg:          cfg,
		secretPrefix: "/" + secret,
		amdl:         newAmdlManager(cfg, amdlClient),
		amdlClient:   amdlClient,
		extClient:    extClient,
		planCtx:      planCtx,
		planCancel:   planCancel,
		plans:        map[string]*amdlPlan{},
		inflight:     map[string]*planCall{},
		songEpochs:   map[string]uint64{},
	}
}

func (s *sidecarServer) getConfig() sidecarConfig {
	s.cfgMu.RLock()
	defer s.cfgMu.RUnlock()
	return s.cfg
}

func (s *sidecarServer) updateConfig(patch struct {
	AudioPolicy    *string `json:"audioPolicy"`
	Language       *string `json:"language"`
	DeveloperToken *string `json:"developerToken"`
	Storefront     *string `json:"storefront"`
}) {
	s.cfgMu.Lock()
	defer s.cfgMu.Unlock()
	if patch.AudioPolicy != nil {
		s.cfg.AudioPolicy = *patch.AudioPolicy
	}
	if patch.Language != nil {
		s.cfg.Language = *patch.Language
	}
	if patch.DeveloperToken != nil && *patch.DeveloperToken != "" {
		s.cfg.DeveloperToken = *patch.DeveloperToken
	}
	if patch.Storefront != nil && *patch.Storefront != "" {
		s.cfg.Storefront = *patch.Storefront
	}
}

func sanitizeLogField(s string) string {
	s = strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' || r < 0x20 || r == 0x7f {
			return ' '
		}
		return r
	}, strings.TrimSpace(s))
	if len(s) > 64 {
		s = s[:64]
	}
	return s
}

// withoutURL strips *url.Error wrappers so signed/authenticated CDN or API URLs
// never leak into sidecar.log, stderr, or JSON error responses.
func withoutURL(err error) error {
	if err == nil {
		return nil
	}
	var ue *url.Error
	if errors.As(err, &ue) {
		inner := withoutURL(ue.Err)
		if ue.Op != "" {
			return fmt.Errorf("%s: %w", ue.Op, inner)
		}
		return inner
	}
	return err
}

func sanitizeErrForLog(err error) string {
	if err == nil {
		return ""
	}
	msg := withoutURL(err).Error()
	msg = strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' || r < 0x20 || r == 0x7f {
			return ' '
		}
		return r
	}, strings.TrimSpace(msg))
	if idx := strings.Index(msg, "://"); idx >= 0 {
		msg = "[redacted-url]"
	}
	if len(msg) > 160 {
		msg = msg[:160] + "..."
	}
	return msg
}

func (s *sidecarServer) clearPlans() {
	s.planMu.Lock()
	s.planEpoch++
	s.loginProbe = ""
	s.detectedStorefront = ""
	clear(s.plans)
	clear(s.inflight)
	clear(s.songEpochs)
	oldCancel := s.planCancel
	s.planCtx, s.planCancel = context.WithCancel(context.Background())
	s.planMu.Unlock()
	if oldCancel != nil {
		oldCancel()
	}
}

func (s *sidecarServer) evictPlansForSong(adamID string) int {
	if adamID == "" {
		return 0
	}
	prefix := adamID + ":"
	s.planMu.Lock()
	defer s.planMu.Unlock()
	if s.songEpochs == nil {
		s.songEpochs = map[string]uint64{}
	}
	s.songEpochs[adamID]++
	if len(s.songEpochs) > 1024 {
		// Keep bounded memory if many unique songs are refreshed over a long session.
		clear(s.songEpochs)
		s.songEpochs[adamID] = 1
	}
	evicted := 0
	for k := range s.plans {
		if strings.HasPrefix(k, prefix) {
			delete(s.plans, k)
			evicted++
		}
	}
	for k := range s.inflight {
		if strings.HasPrefix(k, prefix) {
			delete(s.inflight, k)
			evicted++
		}
	}
	return evicted
}

func validStorefrontCode(raw string) string {
	sf := strings.ToLower(strings.TrimSpace(raw))
	if len(sf) == 2 && sf[0] >= 'a' && sf[0] <= 'z' && sf[1] >= 'a' && sf[1] <= 'z' {
		return sf
	}
	return ""
}

func (s *sidecarServer) setDetectedStorefront(sf string) {
	if clean := validStorefrontCode(sf); clean != "" {
		s.planMu.Lock()
		s.detectedStorefront = clean
		s.planMu.Unlock()
	}
}

func (s *sidecarServer) getDetectedStorefront() string {
	s.planMu.Lock()
	defer s.planMu.Unlock()
	return s.detectedStorefront
}

func (s *sidecarServer) perfLog(line string) {
	dir := s.getConfig().CacheDir
	if dir == "" {
		dir = filepath.Join(os.TempDir(), "amserver")
	}
	s.logMu.Lock()
	defer s.logMu.Unlock()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return
	}
	logPath := filepath.Join(dir, "sidecar.log")
	flags := os.O_CREATE | os.O_WRONLY | os.O_APPEND
	if fi, err := os.Stat(logPath); err == nil && fi.Size() >= maxSidecarLogBytes {
		flags = os.O_CREATE | os.O_WRONLY | os.O_TRUNC
	}
	f, err := os.OpenFile(logPath, flags, 0o600)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = fmt.Fprintf(f, "[%s] %s\n", time.Now().UTC().Format(time.RFC3339Nano), line)
}

func sidecarSendJSON(w http.ResponseWriter, status int, data any) {
	body, _ := json.Marshal(data)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func (s *sidecarServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	pathname := r.URL.Path
	if s.secretPrefix != "" {
		if !strings.HasPrefix(pathname, s.secretPrefix+"/") {
			sidecarSendJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
			return
		}
		pathname = strings.TrimPrefix(pathname, s.secretPrefix)
	}

	if strings.HasPrefix(pathname, "/apple-music") && pathname != "/apple-music/diag" {
		safePath := sanitizeLogField(pathname)
		rng := sanitizeLogField(r.Header.Get("Range"))
		if len(rng) > 40 {
			rng = rng[:40]
		}
		suffix := ""
		if rng != "" {
			suffix = " Range:" + rng
		}
		fmt.Fprintf(os.Stderr, "[req] %s %s%s\n", r.Method, safePath, suffix)
		s.perfLog(fmt.Sprintf("req %s %s%s", r.Method, safePath, suffix))
	}

	switch {
	case pathname == "/login" && r.Method == http.MethodGet:
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Security-Policy",
			"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(sidecarLoginPageHTML)

	case pathname == "/apple-music/amdl/login" && r.Method == http.MethodPost:
		s.handleAmdlLogin(w, r, false)

	case pathname == "/apple-music/amdl/login/2fa" && r.Method == http.MethodPost:
		s.handleAmdlLogin(w, r, true)

	case pathname == "/" || pathname == "/apple-music":
		a, _ := s.amdl.ensure(r.Context())
		cfg := s.getConfig()
		state := "down"
		var amdlURL any = nil
		if a != nil {
			state = a.getStatus().State
			amdlURL = a.base
		}
		sidecarSendJSON(w, http.StatusOK, map[string]any{
			"service":   "apple-music-plugin-server",
			"amdlState": state,
			"amdlUrl":   amdlURL,
			"config": map[string]any{
				"port":       cfg.Port,
				"cacheDir":   cfg.CacheDir,
				"storefront": cfg.Storefront,
			},
		})

	case pathname == "/apple-music/amdl/config" && r.Method == http.MethodPost:
		var patch struct {
			AudioPolicy    *string `json:"audioPolicy"`
			Language       *string `json:"language"`
			DeveloperToken *string `json:"developerToken"`
			Storefront     *string `json:"storefront"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&patch); err != nil {
			sidecarSendJSON(w, http.StatusBadRequest, map[string]any{"code": 400, "message": "invalid JSON body"})
			return
		}
		s.updateConfig(patch)
		sidecarSendJSON(w, http.StatusOK, map[string]any{"code": 200, "ok": true})

	case pathname == "/apple-music/amdl/status":
		a := s.amdl.ensureFresh(r.Context())
		cfg := s.getConfig()
		state := "down"
		regions := []string{}
		loginSupported := false
		var amdlURL any = nil
		if a != nil {
			st := a.getStatus()
			state = st.State
			regions = st.Regions
			loginSupported = st.LoginSupported
			amdlURL = a.base
		}
		sidecarSendJSON(w, http.StatusOK, map[string]any{
			"code":           200,
			"state":          state,
			"regions":        regions,
			"loginSupported": loginSupported,
			"amdlUrl":        amdlURL,
			"tier":           cfg.AudioPolicy,
			"language":       cfg.Language,
		})

	case pathname == "/apple-music/status":
		a := s.amdl.ensureFresh(r.Context())
		amdlState := "down"
		var amdlURL any = nil
		if a != nil {
			amdlState = a.getStatus().State
			amdlURL = a.base
		}
		s.planMu.Lock()
		loginProbe := s.loginProbe
		s.planMu.Unlock()
		reason := ""
		if amdlState == "down" {
			reason = s.amdl.unavailableReason()
		}
		if amdlState != "ready" {
			loginProbe = ""
		}
		stStr := "logout"
		if amdlState == "ready" {
			stStr = "login"
		}
		sidecarSendJSON(w, http.StatusOK, map[string]any{
			"code":          200,
			"status":        stStr,
			"amdlState":     amdlState,
			"loginProbe":    loginProbe,
			"startupReason": reason,
			"amdlUrl":       amdlURL,
		})

	case pathname == "/apple-music/amdl/songUrl" && r.Method == http.MethodPost:
		s.handleSongURL(w, r)

	case pathname == "/apple-music/amdl/refresh" && r.Method == http.MethodPost:
		s.handleRefreshSong(w, r)

	case pathname == "/apple-music/amdl/probe" && r.Method == http.MethodPost:
		s.handleProbe(w, r)

	case pathname == "/apple-music/amdl/account" && (r.Method == http.MethodGet || r.Method == http.MethodPost):
		s.handleAccount(w, r)

	case pathname == "/apple-music/amdl/token" && r.Method == http.MethodGet:
		s.handleToken(w, r)

	case pathname == "/apple-music/amdl/logout" && r.Method == http.MethodPost:
		s.handleLogout(w, r)

	case pathname == "/apple-music/stream-amdl" && (r.Method == http.MethodGet || r.Method == http.MethodHead):
		s.handleStream(w, r)

	case pathname == "/apple-music/diag" && r.Method == http.MethodGet:
		s.handleDiag(w, r)

	default:
		sidecarSendJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
	}
}

func (s *sidecarServer) handleAmdlLogin(w http.ResponseWriter, r *http.Request, twoStep bool) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, 1<<16))
	if err != nil {
		sidecarSendJSON(w, http.StatusBadRequest, map[string]any{
			"error": map[string]string{"code": "invalid_request", "message": "invalid body"},
		})
		return
	}
	var body map[string]any
	if len(strings.TrimSpace(string(raw))) == 0 {
		body = map[string]any{}
	} else if err := json.Unmarshal(raw, &body); err != nil {
		sidecarSendJSON(w, http.StatusBadRequest, map[string]any{
			"error": map[string]string{"code": "invalid_request", "message": "invalid JSON body"},
		})
		return
	}

	var targetPath string
	var payload map[string]string
	if !twoStep {
		username := strings.TrimSpace(fmt.Sprint(defaultVal(body["username"], "")))
		password := fmt.Sprint(defaultVal(body["password"], ""))
		if username == "" || strings.TrimSpace(password) == "" {
			sidecarSendJSON(w, http.StatusBadRequest, map[string]any{
				"error": map[string]string{"code": "invalid_request", "message": "username and password are required"},
			})
			return
		}
		targetPath = "/api/v1/wrapper/login"
		payload = map[string]string{"username": username, "password": password}
	} else {
		loginID := strings.TrimSpace(fmt.Sprint(defaultVal(body["login_id"], "")))
		code := strings.TrimSpace(fmt.Sprint(defaultVal(body["code"], "")))
		if loginID == "" || code == "" {
			sidecarSendJSON(w, http.StatusBadRequest, map[string]any{
				"error": map[string]string{"code": "invalid_request", "message": "login_id and code are required"},
			})
			return
		}
		targetPath = "/api/v1/wrapper/login/" + url.PathEscape(loginID) + "/2fa"
		payload = map[string]string{"two_step_code": code}
	}

	a, _ := s.amdl.ensure(r.Context())
	if a == nil {
		sidecarSendJSON(w, http.StatusServiceUnavailable, map[string]any{
			"error": map[string]string{"code": "amdl_unavailable", "message": "amdl backend is not available"},
		})
		return
	}

	payloadBytes, _ := json.Marshal(payload)
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.base+targetPath, strings.NewReader(string(payloadBytes)))
	if err != nil {
		sidecarSendJSON(w, http.StatusBadGateway, map[string]any{
			"error": map[string]string{"code": "amdl_login_failed", "message": sanitizeErrForLog(err)},
		})
		return
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := s.amdlClient.Do(req)
	if err != nil {
		sidecarSendJSON(w, http.StatusBadGateway, map[string]any{
			"error": map[string]string{"code": "amdl_login_failed", "message": sanitizeErrForLog(err)},
		})
		return
	}
	defer resp.Body.Close()

	respRaw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	var out map[string]any
	if err := json.Unmarshal(respRaw, &out); err != nil {
		sidecarSendJSON(w, http.StatusBadGateway, map[string]any{
			"error": map[string]string{"code": "amdl_bad_response", "message": "amdl returned an unreadable response"},
		})
		return
	}

	tag := "amdlLogin"
	if twoStep {
		tag = "amdlLogin2fa"
	}
	statusNote := fmt.Sprint(defaultVal(out["status"], ""))
	if statusNote == "" {
		if errObj, ok := out["error"].(map[string]any); ok {
			statusNote = fmt.Sprint(defaultVal(errObj["code"], ""))
		}
	}
	switch statusNote {
	case "logged_in", "needs_2fa", "authentication_failed", "account_limit_reached", "device_limit_reached", "session_expired", "reauth_required", "invalid_request", "upstream_timeout":
	default:
		statusNote = "unclassified"
	}
	s.perfLog(fmt.Sprintf("%s %d %s", tag, resp.StatusCode, statusNote))
	if resp.StatusCode == http.StatusOK {
		if statusNote == "logged_in" {
			s.clearPlans()
		}
		refCtx, refCancel := context.WithTimeout(r.Context(), 2*time.Second)
		s.amdl.refresh(refCtx, a)
		refCancel()
	}
	sidecarSendJSON(w, resp.StatusCode, out)
}

func defaultVal(v any, fallback any) any {
	if v == nil {
		return fallback
	}
	return v
}

func (s *sidecarServer) handleAccount(w http.ResponseWriter, r *http.Request) {
	a := s.amdl.ensureFresh(r.Context())
	t0 := time.Now()
	if a == nil || a.getStatus().State == "down" {
		sidecarSendJSON(w, http.StatusOK, map[string]any{
			"code": 503, "message": "AMDL_UNAVAILABLE reason=" + s.amdl.unavailableReason(),
		})
		return
	}
	if a.getStatus().State == "login-required" {
		sidecarSendJSON(w, http.StatusOK, map[string]any{
			"code": 503, "message": "AMDL_LOGIN_REQUIRED:amdl 未登录 Apple ID",
		})
		return
	}
	cfg := s.getConfig()
	dev := cfg.DeveloperToken
	if dev == "" {
		s.perfLog(fmt.Sprintf("amdlAccount fail %dms AMDL_NO_DEV_TOKEN", time.Since(t0).Milliseconds()))
		sidecarSendJSON(w, http.StatusOK, map[string]any{
			"code": 503, "message": "AMDL_NO_DEV_TOKEN:缺少 Apple Music 开发者令牌",
		})
		return
	}

	tokCtx, tokCancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer tokCancel()
	tokReq, _ := http.NewRequestWithContext(tokCtx, http.MethodGet, a.base+"/api/v1/amdl/media-user-token", nil)
	tokRes, err := s.amdlClient.Do(tokReq)
	if err != nil {
		safeErr := sanitizeErrForLog(err)
		s.perfLog(fmt.Sprintf("amdlAccount fail %dms %s", time.Since(t0).Milliseconds(), safeErr))
		sidecarSendJSON(w, http.StatusOK, map[string]any{"code": 502, "message": safeErr})
		return
	}
	defer tokRes.Body.Close()
	var tj struct {
		Token string `json:"token"`
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	_ = json.NewDecoder(io.LimitReader(tokRes.Body, 1<<20)).Decode(&tj)
	if tokRes.StatusCode < 200 || tokRes.StatusCode >= 300 || tj.Token == "" {
		msg := "token unavailable"
		if tj.Error != nil && tj.Error.Message != "" {
			msg = tj.Error.Message
		}
		s.perfLog(fmt.Sprintf("amdlAccount fail %dms token %d", time.Since(t0).Milliseconds(), tokRes.StatusCode))
		sidecarSendJSON(w, http.StatusOK, map[string]any{"code": 502, "message": msg})
		return
	}

	ampBase := strings.TrimRight(cfg.AmpApiBase, "/")
	if ampBase == "" {
		ampBase = "https://amp-api.music.apple.com"
	}
	apiCtx, apiCancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer apiCancel()
	apiReq, err := http.NewRequestWithContext(apiCtx, http.MethodGet, ampBase+"/v1/me/storefront", nil)
	if err != nil {
		sidecarSendJSON(w, http.StatusOK, map[string]any{"code": 502, "message": sanitizeErrForLog(err)})
		return
	}
	apiReq.Header.Set("Authorization", "Bearer "+dev)
	apiReq.Header.Set("Origin", "https://music.apple.com")
	apiReq.Header.Set("Referer", "https://music.apple.com/")
	apiReq.Header.Set("User-Agent", sidecarAppleUA)
	apiReq.Header.Set("Accept", "application/json")
	apiReq.Header.Set("media-user-token", tj.Token)

	apiRes, err := s.extClient.Do(apiReq)
	if err != nil {
		safeErr := sanitizeErrForLog(err)
		s.perfLog(fmt.Sprintf("amdlAccount fail %dms %s", time.Since(t0).Milliseconds(), safeErr))
		sidecarSendJSON(w, http.StatusOK, map[string]any{"code": 502, "message": safeErr})
		return
	}
	defer apiRes.Body.Close()

	var sfBody struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	decodeErr := json.NewDecoder(io.LimitReader(apiRes.Body, 1<<20)).Decode(&sfBody)
	if apiRes.StatusCode >= 200 && apiRes.StatusCode < 300 {
		sf := ""
		if len(sfBody.Data) > 0 {
			sf = sfBody.Data[0].ID
		}
		// Mirror account.mjs readStorefront. A 2xx alone cannot verify a session.
		if decodeErr != nil || validStorefrontCode(sf) == "" {
			s.perfLog("amdlAccount fail AMDL_INVALID_STOREFRONT")
			sidecarSendJSON(w, http.StatusOK, map[string]any{"code": 502, "message": "AMDL_INVALID_STOREFRONT"})
			return
		}
		s.setDetectedStorefront(sf)
		s.perfLog(fmt.Sprintf("amdlAccount ok %dms", time.Since(t0).Milliseconds()))
		sidecarSendJSON(w, http.StatusOK, map[string]any{"code": 200, "storefront": sf})
		return
	}
	s.perfLog(fmt.Sprintf("amdlAccount fail %dms http=%d", time.Since(t0).Milliseconds(), apiRes.StatusCode))
	sidecarSendJSON(w, http.StatusOK, map[string]any{
		"code":    apiRes.StatusCode,
		"message": fmt.Sprintf("HTTP %d", apiRes.StatusCode),
	})
}

func (s *sidecarServer) handleToken(w http.ResponseWriter, r *http.Request) {
	a := s.amdl.ensureFresh(r.Context())
	if a == nil || a.getStatus().State == "down" {
		sidecarSendJSON(w, http.StatusOK, map[string]any{
			"code": 503, "message": "AMDL_UNAVAILABLE reason=" + s.amdl.unavailableReason(),
		})
		return
	}
	if a.getStatus().State == "login-required" {
		sidecarSendJSON(w, http.StatusOK, map[string]any{
			"code": 503, "message": "AMDL_LOGIN_REQUIRED:amdl 未登录 Apple ID",
		})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, a.base+"/api/v1/amdl/media-user-token", nil)
	res, err := s.amdlClient.Do(req)
	if err != nil {
		safeErr := sanitizeErrForLog(err)
		s.perfLog(fmt.Sprintf("amdlToken fail %s", safeErr))
		sidecarSendJSON(w, http.StatusOK, map[string]any{"code": 502, "message": safeErr})
		return
	}
	defer res.Body.Close()
	var body struct {
		Token   string `json:"token"`
		Account string `json:"account"`
		Region  string `json:"region"`
		Source  string `json:"source"`
	}
	decodeErr := json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&body)
	if decodeErr == nil && res.StatusCode >= 200 && res.StatusCode < 300 && body.Token != "" {
		s.perfLog("amdlToken ok")
		sidecarSendJSON(w, http.StatusOK, map[string]any{
			"code":    200,
			"token":   body.Token,
			"account": body.Account,
			"region":  body.Region,
			"source":  body.Source,
		})
		return
	}
	code := res.StatusCode
	if code < 400 {
		code = 502
	}
	s.perfLog(fmt.Sprintf("amdlToken fail http=%d", res.StatusCode))
	sidecarSendJSON(w, http.StatusOK, map[string]any{"code": code, "message": "AMDL_TOKEN_UNAVAILABLE"})
}

func (s *sidecarServer) handleLogout(w http.ResponseWriter, r *http.Request) {
	s.clearPlans()
	fail := func(reason string) {
		s.perfLog("amdlLogout unconfirmed reason=" + reason)
		sidecarSendJSON(w, http.StatusOK, map[string]any{"code": 502, "ok": false, "reason": reason})
	}
	a := s.amdl.ensureFresh(r.Context())
	if a == nil || a.getStatus().State == "down" {
		fail("engine_down")
		return
	}
	if a.getStatus().State == "login-required" {
		sidecarSendJSON(w, http.StatusOK, map[string]any{"code": 200, "ok": true, "skipped": true})
		return
	}
	var body struct {
		Account string `json:"account"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&body); err != nil {
		fail("invalid_request")
		return
	}
	accountID := strings.TrimSpace(body.Account)
	if accountID == "" {
		// Logged-out rows remain in the engine's list. Never guess which
		// account to sign out when more than one live record is present.
		accounts, ok := s.engineAccounts(r.Context(), a.base, 5*time.Second)
		if !ok {
			fail("list_error")
			return
		}
		if len(accounts) > 1 {
			fail("ambiguous")
			return
		}
		if len(accounts) != 1 || accounts[0].ID == "" {
			fail("no_account_record")
			return
		}
		accountID = accounts[0].ID
	}
	payload, _ := json.Marshal(map[string]string{"account_id": accountID})
	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, a.base+"/api/v1/wrapper/logout", strings.NewReader(string(payload)))
	req.Header.Set("Content-Type", "application/json")
	res, err := s.amdlClient.Do(req)
	if err == nil {
		io.Copy(io.Discard, io.LimitReader(res.Body, 1<<16))
		res.Body.Close()
	}
	// Read back even on transport failure. Do not retry the write.
	s.clearPlans()
	s.amdl.refresh(r.Context(), a)
	switch a.getStatus().State {
	case "login-required":
		s.perfLog("amdlLogout confirmed")
		sidecarSendJSON(w, http.StatusOK, map[string]any{"code": 200, "ok": true})
	case "ready":
		fail("still_logged_in")
	default:
		fail("status_unavailable")
	}
}

// Only allow enumerated diagnostic fields across the host boundary.
// A wrapper login record alone says nothing about playback authorization.
type resolveFailure struct {
	Details struct {
		Cause string `json:"cause"`
	} `json:"details"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

type engineAccount struct {
	ID         string `json:"id"`
	State      string `json:"state"`
	NeedsLogin bool   `json:"needs_login"`
	Limited    bool   `json:"device_limit_reached"`
}

func (s *sidecarServer) engineAccounts(ctx context.Context, base string, timeout time.Duration) ([]engineAccount, bool) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/api/v1/accounts", nil)
	if err != nil {
		return nil, false
	}
	res, err := s.amdlClient.Do(req)
	if err != nil {
		return nil, false
	}
	defer res.Body.Close()
	var data struct {
		Accounts []engineAccount `json:"accounts"`
	}
	if res.StatusCode != 200 || json.NewDecoder(io.LimitReader(res.Body, 1<<18)).Decode(&data) != nil || data.Accounts == nil {
		return nil, false
	}
	active := data.Accounts[:0]
	for _, a := range data.Accounts {
		switch a.State {
		case "active", "":
			active = append(active, a)
		case "missing":
			continue
		default:
			return nil, false
		}
	}
	return active, true
}

func (s *sidecarServer) accountHint(ctx context.Context, base string) string {
	accounts, ok := s.engineAccounts(ctx, base, 1200*time.Millisecond)
	if !ok {
		return "status_unavailable"
	}
	switch len(accounts) {
	case 0:
		return "no_account_record"
	case 1:
		a := accounts[0]
		if a.Limited && a.NeedsLogin {
			return "multiple_flags"
		}
		if a.Limited {
			return "device_limit_reached"
		}
		if a.NeedsLogin {
			return "needs_login"
		}
		return "unspecified"
	default:
		return "multiple_accounts"
	}
}

const (
	defaultProbeSongID       = "944321451"  // CN/TW 《听见下雨的声音》
	overseasProbeSongID      = "1721458367" // Overseas equivalent (ISRC TWK971401112)
	globalFallbackProbeSong1 = "1702071019" // Global Hi-Res fallback 1
	globalFallbackProbeSong2 = "300855110"  // Global Hi-Res fallback 2
)

func isDigitsOnly(s string) bool {
	if s == "" || len(s) > 32 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func (s *sidecarServer) lookupEquivalentProbeSong(ctx context.Context, storefront, songID string) string {
	sf := validStorefrontCode(storefront)
	cfg := s.getConfig()
	if sf == "" || cfg.DeveloperToken == "" || !isDigitsOnly(songID) {
		return ""
	}
	ampBase := strings.TrimRight(cfg.AmpApiBase, "/")
	if ampBase == "" {
		ampBase = "https://amp-api.music.apple.com"
	}
	eqCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	reqURL := fmt.Sprintf("%s/v1/catalog/%s/songs?filter%%5Bequivalents%%5D=%s", ampBase, sf, url.QueryEscape(songID))
	req, err := http.NewRequestWithContext(eqCtx, http.MethodGet, reqURL, nil)
	if err != nil {
		return ""
	}
	req.Header.Set("Authorization", "Bearer "+cfg.DeveloperToken)
	req.Header.Set("Origin", "https://music.apple.com")
	req.Header.Set("Referer", "https://music.apple.com/")
	req.Header.Set("User-Agent", sidecarAppleUA)
	req.Header.Set("Accept", "application/json")
	res, err := s.extClient.Do(req)
	if err != nil {
		return ""
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		io.Copy(io.Discard, io.LimitReader(res.Body, 1<<16))
		return ""
	}
	var payload struct {
		Meta struct {
			Filters struct {
				Equivalents map[string][]struct {
					ID   string `json:"id"`
					Type string `json:"type"`
				} `json:"equivalents"`
			} `json:"filters"`
		} `json:"meta"`
		Data []struct {
			ID   string `json:"id"`
			Type string `json:"type"`
		} `json:"data"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 1<<19)).Decode(&payload); err != nil {
		return ""
	}
	for _, entry := range payload.Meta.Filters.Equivalents[songID] {
		if (entry.Type == "" || entry.Type == "songs") && isDigitsOnly(entry.ID) {
			return entry.ID
		}
	}
	for _, entry := range payload.Data {
		if (entry.Type == "" || entry.Type == "songs") && isDigitsOnly(entry.ID) {
			return entry.ID
		}
	}
	return ""
}

func (s *sidecarServer) probeCandidates(ctx context.Context, requestedID, storefront string, regions []string, defaultProbe bool) []string {
	if !defaultProbe && requestedID != defaultProbeSongID {
		return []string{requestedID}
	}
	sf := validStorefrontCode(storefront)
	if sf == "" && len(regions) == 1 {
		sf = validStorefrontCode(regions[0])
	}
	if sf == "" {
		sf = s.getDetectedStorefront()
	}
	var out []string
	add := func(id string) {
		if id == "" {
			return
		}
		for _, existing := range out {
			if existing == id {
				return
			}
		}
		out = append(out, id)
	}
	if requestedID != defaultProbeSongID {
		add(requestedID)
		add(overseasProbeSongID)
		add(globalFallbackProbeSong1)
		add(globalFallbackProbeSong2)
		return out
	}
	if sf == "" || sf == "cn" || sf == "tw" {
		add(defaultProbeSongID)
		add(overseasProbeSongID)
		add(globalFallbackProbeSong1)
		add(globalFallbackProbeSong2)
		return out
	}
	if eq := s.lookupEquivalentProbeSong(ctx, sf, defaultProbeSongID); eq != "" {
		add(eq)
	}
	add(overseasProbeSongID)
	add(globalFallbackProbeSong1)
	add(globalFallbackProbeSong2)
	return out
}

func isRegionalProbeMiss(status int, failure *resolveFailure) bool {
	if status == http.StatusNotAcceptable {
		return true
	}
	if failure == nil {
		return false
	}
	switch failure.Details.Cause {
	case "apple_3046", "apple_3076", "apple_3077", "apple_-1002":
		return true
	}
	return false
}

func (s *sidecarServer) resolveDiagnostic(ctx context.Context, base string, status int, failure *resolveFailure) string {
	prefix := fmt.Sprintf("AMDL_HTTP_%d", status)
	if failure == nil {
		return prefix + " category=unknown"
	}
	switch failure.Details.Cause {
	case "apple_3006", "apple_3046", "apple_3062", "apple_3076", "apple_3077", "apple_5113", "apple_-1002", "apple_-29004":
		category := failure.Message
		switch category {
		case "account", "quality", "unavailable", "play":
		default:
			category = "unknown"
		}
		return prefix + " category=" + category + " reason=store_refusal apple_code=" + strings.TrimPrefix(failure.Details.Cause, "apple_")
	case "amd_clock_rejected":
		category := failure.Message
		switch category {
		case "account", "quality", "unavailable", "play":
		default:
			category = "unknown"
		}
		return prefix + " category=" + category + " reason=amd_clock_rejected"
	}
	if failure.Code == "authentication_failed" && failure.Message == "account" {
		// A later account snapshot cannot identify the cause of this request.
		account := prefix + " category=account reason="
		if status == http.StatusForbidden {
			switch failure.Details.Cause {
			case "apple_3058":
				return account + "device_limit_reached apple_code=3058"
			case "session_expired", "subscription_inactive", "reauth_required", "device_cooldown", "no_playback_account":
				return account + failure.Details.Cause
			}
		}
		return account + s.accountHint(ctx, base) + " source=snapshot"
	}
	switch failure.Message {
	case "network", "quality", "unavailable", "rateLimited", "play":
		return prefix + " category=" + failure.Message
	}
	switch failure.Code {
	case "resolve_failed", "authentication_failed", "feature_unavailable", "upstream_error", "upstream_rate_limited", "invalid_song_id":
		return "AMDL_RESOLVE_" + failure.Code + " " + prefix
	}
	return prefix + " category=unknown"
}

func (s *sidecarServer) handleProbe(w http.ResponseWriter, r *http.Request) {
	var params struct {
		LoginCheck   bool   `json:"loginCheck"`
		DefaultProbe bool   `json:"defaultProbe"`
		ID           string `json:"id"`
		MaxRate      int    `json:"maxRate"`
		Storefront   string `json:"storefront"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&params); err != nil {
		sidecarSendJSON(w, http.StatusOK, map[string]any{"code": 400, "message": "invalid JSON body"})
		return
	}
	if params.ID == "" {
		sidecarSendJSON(w, http.StatusOK, map[string]any{"code": 404, "message": "missing id"})
		return
	}
	s.planMu.Lock()
	epoch := s.planEpoch
	s.planMu.Unlock()
	report := func(code int, message string) {
		if params.LoginCheck {
			s.planMu.Lock()
			if epoch == s.planEpoch {
				s.loginProbe = message
			}
			s.planMu.Unlock()
		}
		sidecarSendJSON(w, http.StatusOK, map[string]any{"code": code, "message": message})
	}
	safeID := sanitizeLogField(params.ID)
	a := s.amdl.ensureFresh(r.Context())
	t0 := time.Now()
	if a == nil || a.getStatus().State == "down" {
		s.perfLog(fmt.Sprintf("amdlProbe %s fail %dms AMDL_UNAVAILABLE", safeID, time.Since(t0).Milliseconds()))
		report(503, "AMDL_UNAVAILABLE reason="+s.amdl.unavailableReason())
		return
	}
	if a.getStatus().State == "login-required" {
		s.perfLog(fmt.Sprintf("amdlProbe %s fail %dms AMDL_LOGIN_REQUIRED", safeID, time.Since(t0).Milliseconds()))
		report(503, "AMDL_LOGIN_REQUIRED")
		return
	}
	level := "lossless"
	if params.MaxRate >= 192000 {
		level = "hires"
	}

	probeCtx, probeCancel := context.WithTimeout(r.Context(), 12*time.Second)
	defer probeCancel()
	candidates := s.probeCandidates(probeCtx, params.ID, params.Storefront, a.getStatus().Regions, params.DefaultProbe)
	lastMsg := "AMDL_INVALID_RESPONSE"
	lastTried := safeID

	for i, candID := range candidates {
		lastTried = sanitizeLogField(candID)
		rpcBody, _ := json.Marshal(map[string]any{
			"method": "resolve",
			"params": map[string]string{"song_id": candID, "level": level},
		})
		reqCtx, reqCancel := context.WithTimeout(probeCtx, 8*time.Second)
		req, _ := http.NewRequestWithContext(reqCtx, http.MethodPost, a.base+"/api/v1/rpc/player", strings.NewReader(string(rpcBody)))
		req.Header.Set("Content-Type", "application/json")
		res, err := s.amdlClient.Do(req)
		if err != nil {
			reqCancel()
			safeErr := "AMDL_TRANSPORT"
			if errors.Is(err, context.DeadlineExceeded) {
				safeErr = "AMDL_TIMEOUT"
			}
			s.perfLog(fmt.Sprintf("amdlProbe %s fail %dms %s", lastTried, time.Since(t0).Milliseconds(), safeErr))
			report(502, safeErr)
			return
		}
		var body struct {
			Error  *resolveFailure `json:"error"`
			Result *struct {
				Codec            string `json:"codec"`
				SampleRate       int    `json:"sample_rate"`
				BitDepth         int    `json:"bit_depth"`
				Quality          string `json:"quality"`
				RequestedQuality string `json:"requested_quality"`
				FallbackReason   string `json:"fallback_reason"`
			} `json:"result"`
		}
		decodeErr := json.NewDecoder(io.LimitReader(res.Body, 4<<20)).Decode(&body)
		res.Body.Close()
		reqCancel()
		if res.StatusCode < 200 || res.StatusCode >= 300 || body.Error != nil {
			lastMsg = s.resolveDiagnostic(probeCtx, a.base, res.StatusCode, body.Error)
			if i+1 < len(candidates) && isRegionalProbeMiss(res.StatusCode, body.Error) && probeCtx.Err() == nil {
				continue
			}
			s.perfLog(fmt.Sprintf("amdlProbe %s fail %dms %s", lastTried, time.Since(t0).Milliseconds(), lastMsg))
			report(502, lastMsg)
			return
		}
		codec, quality, requested, fallback := "", "", "", ""
		rate, bits := 0, 0
		if body.Result != nil {
			codec = body.Result.Codec
			rate = body.Result.SampleRate
			bits = body.Result.BitDepth
			quality = body.Result.Quality
			requested = body.Result.RequestedQuality
			fallback = body.Result.FallbackReason
		}
		if decodeErr != nil || body.Result == nil || codec == "" {
			report(502, "AMDL_INVALID_RESPONSE")
			return
		}
		verdict := "non_alac"
		if strings.EqualFold(codec, "alac") {
			verdict = "tier_mismatch"
			if quality == level && ((level == "hires" && rate > 48000 && rate <= 192000) || (level == "lossless" && rate > 0 && rate <= 48000)) {
				verdict = "alac"
			}
		}
		if params.LoginCheck {
			s.planMu.Lock()
			if epoch == s.planEpoch {
				s.loginProbe = verdict
			}
			s.planMu.Unlock()
		}
		s.perfLog(fmt.Sprintf("amdlProbe %s result=%s %dms level=%s rate=%d bits=%d",
			lastTried, verdict, time.Since(t0).Milliseconds(), level, rate, bits))
		sidecarSendJSON(w, http.StatusOK, map[string]any{
			"code":      200,
			"songId":    candID,
			"codec":     codec,
			"verdict":   verdict,
			"rate":      rate,
			"bits":      bits,
			"quality":   quality,
			"requested": requested,
			"fallback":  fallback,
		})
		return
	}
	s.perfLog(fmt.Sprintf("amdlProbe %s fail %dms %s", lastTried, time.Since(t0).Milliseconds(), lastMsg))
	report(502, lastMsg)
}

func (s *sidecarServer) fetchRange(ctx context.Context, targetURL string, offset, length int64) ([]byte, error) {
	if length <= 0 {
		return []byte{}, nil
	}
	rangeHeader := fmt.Sprintf("bytes=%d-%d", offset, offset+length-1)
	// Small header/moof probes (<= 64 KiB) use a short per-attempt timeout so a
	// single stalled CDN socket aborts and retries promptly instead of burning
	// the entire songUrl preparation budget.
	attemptTimeout := 25 * time.Second
	if length <= 64*1024 {
		attemptTimeout = 4 * time.Second
	}
	var lastErr error
	for attempt := 0; attempt <= 3; attempt++ {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		reqCtx, cancel := context.WithTimeout(ctx, attemptTimeout)
		req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, targetURL, nil)
		if err != nil {
			cancel()
			return nil, withoutURL(err)
		}
		req.Header.Set("Range", rangeHeader)
		if attempt > 0 && length <= 64*1024 {
			// Avoid reusing a half-dead keep-alive connection after a stall.
			req.Close = true
		}
		res, err := s.extClient.Do(req)
		if err == nil {
			if res.StatusCode == http.StatusPartialContent || (res.StatusCode == http.StatusOK && offset == 0) {
				// Cap read to length+1 so a CDN ignoring Range never causes OOM.
				data, rerr := io.ReadAll(io.LimitReader(res.Body, length+1))
				res.Body.Close()
				cancel()
				if rerr == nil {
					if int64(len(data)) == length {
						return data, nil
					}
					if res.StatusCode == http.StatusOK && int64(len(data)) > length {
						lastErr = errors.New("CDN_IGNORED_RANGE")
					} else {
						lastErr = fmt.Errorf("CDN_RANGE_LEN_%d_WANT_%d", len(data), length)
					}
				} else {
					lastErr = withoutURL(rerr)
				}
			} else if res.StatusCode == http.StatusOK {
				res.Body.Close()
				cancel()
				lastErr = errors.New("CDN_IGNORED_RANGE")
			} else {
				res.Body.Close()
				cancel()
				lastErr = fmt.Errorf("CDN_HTTP_%d", res.StatusCode)
			}
		} else {
			cancel()
			lastErr = withoutURL(err)
		}
		if attempt < 3 {
			backoff := time.Duration(150*(attempt+1)) * time.Millisecond
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(backoff):
			}
		}
	}
	return nil, lastErr
}

func (s *sidecarServer) loadAmdlPlan(ctx context.Context, amdlBase, adamID, level string) (*amdlPlan, error) {
	rpcBody, _ := json.Marshal(map[string]any{
		"method": "resolve",
		"params": map[string]string{"song_id": adamID, "level": level},
	})
	rpcCtx, rpcCancel := context.WithTimeout(ctx, 20*time.Second)
	defer rpcCancel()
	req, err := http.NewRequestWithContext(rpcCtx, http.MethodPost, amdlBase+"/api/v1/rpc/player", strings.NewReader(string(rpcBody)))
	if err != nil {
		return nil, withoutURL(err)
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := s.amdlClient.Do(req)
	if err != nil {
		return nil, withoutURL(err)
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		var failed struct {
			Error *resolveFailure `json:"error"`
		}
		_ = json.NewDecoder(io.LimitReader(res.Body, 1<<16)).Decode(&failed)
		return nil, errors.New(s.resolveDiagnostic(ctx, amdlBase, res.StatusCode, failed.Error))
	}
	var body struct {
		Error  *resolveFailure `json:"error"`
		Result *struct {
			Codec            string `json:"codec"`
			BitDepth         int    `json:"bit_depth"`
			SampleRate       int    `json:"sample_rate"`
			Bitrate          int    `json:"bitrate"`
			DurationMs       int    `json:"duration_ms"`
			Quality          string `json:"quality"`
			RequestedQuality string `json:"requested_quality"`
			FallbackReason   string `json:"fallback_reason"`
			MediaURL         string `json:"media_url"`
			InitRange        *struct {
				Offset int64 `json:"offset"`
				Length int64 `json:"length"`
			} `json:"init_range"`
			Segments []struct {
				URI    string `json:"uri"`
				Offset int64  `json:"offset"`
				Length int64  `json:"length"`
				KeyURI string `json:"key_uri"`
			} `json:"segments"`
			Keys []struct {
				URI string `json:"uri"`
				Key string `json:"key"`
				IV  string `json:"iv"`
			} `json:"keys"`
		} `json:"result"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 16<<20)).Decode(&body); err != nil {
		return nil, err
	}
	if body.Error != nil {
		return nil, errors.New(s.resolveDiagnostic(ctx, amdlBase, res.StatusCode, body.Error))
	}
	r := body.Result
	if r == nil || r.MediaURL == "" || r.InitRange == nil {
		return nil, errors.New("AMDL_RESOLVE_EMPTY")
	}
	if r.InitRange.Offset < 0 || r.InitRange.Length <= 0 || r.InitRange.Length > maxSidecarInitBytes {
		return nil, errors.New("AMDL_BAD_INIT_RANGE")
	}

	keys := map[string]amdlKeyMaterial{}
	for _, k := range r.Keys {
		if k.URI == "" || k.Key == "" {
			continue
		}
		keyBytes, err := base64.StdEncoding.DecodeString(k.Key)
		if err != nil {
			continue
		}
		var ivBytes []byte
		if k.IV != "" {
			ivBytes, _ = base64.StdEncoding.DecodeString(k.IV)
		}
		keys[k.URI] = amdlKeyMaterial{Key: keyBytes, IV: ivBytes}
	}

	initBytes, err := s.fetchRange(ctx, r.MediaURL, r.InitRange.Offset, r.InitRange.Length)
	if err != nil {
		return nil, err
	}
	initInfo, err := sidecarParseInit(initBytes)
	if err != nil {
		return nil, err
	}
	var loudness *Loudness
	if l, ok := readLoudness(initBytes); ok {
		lCopy := l
		loudness = &lCopy
	}
	// Never serve a non-ALAC (e.g. AAC) stream on the online lossless path.
	if initInfo.Codec != "alac" {
		return nil, fmt.Errorf("STREAM_NOT_ALAC:init codec is %s", initInfo.Codec)
	}
	if len(r.Segments) == 0 {
		return nil, errors.New("AMDL_NO_SEGMENTS")
	}
	var ivSource []byte
	if initInfo.Sinf != nil && initInfo.Sinf.Tenc != nil {
		if initInfo.Sinf.Tenc.PerSampleIVSize > 0 {
			return nil, errors.New("AMDL_PER_SAMPLE_IV_UNSUPPORTED:该流使用逐样本 IV,当前不支持")
		}
		ivSource = initInfo.Sinf.Tenc.ConstantIV
	}

	baseURL, err := url.Parse(r.MediaURL)
	if err != nil {
		return nil, withoutURL(err)
	}

	segs := r.Segments
	built := make([]amdlFragment, len(segs))
	errs := make([]error, len(segs))
	workers := 8
	if len(segs) < workers {
		workers = len(segs)
	}
	segCtx, cancelSeg := context.WithCancel(ctx)
	defer cancelSeg()
	var idxMu sync.Mutex
	nextIdx := 0
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				if segCtx.Err() != nil {
					return
				}
				idxMu.Lock()
				i := nextIdx
				nextIdx++
				idxMu.Unlock()
				if i >= len(segs) {
					return
				}
				seg := segs[i]
				if seg.Offset < 0 || seg.Length <= 0 {
					errs[i] = errors.New("AMDL_BAD_SEG_RANGE")
					cancelSeg()
					return
				}
				segURL := r.MediaURL
				if seg.URI != "" {
					if rel, perr := url.Parse(seg.URI); perr == nil {
						segURL = baseURL.ResolveReference(rel).String()
					}
				}
				headLen := seg.Length
				if headLen > 8*1024 {
					headLen = 8 * 1024
				}
				head, ferr := s.fetchRange(segCtx, segURL, seg.Offset, headLen)
				if ferr != nil {
					errs[i] = ferr
					cancelSeg()
					return
				}
				moofOff, moofSize, foundMoof := findMoofInHead(head)
				if !foundMoof || moofOff < 0 || moofSize <= 0 ||
					moofOff >= seg.Length || moofSize > seg.Length-moofOff ||
					moofSize > maxSidecarMoofBytes {
					errs[i] = errors.New("AMDL_NO_MOOF_IN_HEAD")
					cancelSeg()
					return
				}
				moofEnd := moofOff + moofSize
				var moofBytes []byte
				if int64(len(head)) >= moofEnd {
					moofBytes = head[moofOff:moofEnd]
				} else {
					moofBytes, ferr = s.fetchRange(segCtx, segURL, seg.Offset+moofOff, moofSize)
					if ferr != nil {
						errs[i] = ferr
						cancelSeg()
						return
					}
				}
				moofParsed, perr := sidecarParseMoof(moofBytes)
				if perr != nil {
					errs[i] = perr
					cancelSeg()
					return
				}
				fragSamples, fragTotal, serr := sidecarBuildSamplePlan(moofParsed)
				if serr != nil {
					errs[i] = serr
					cancelSeg()
					return
				}
				remainAfterMoof := seg.Length - moofEnd
				if remainAfterMoof < 8 {
					errs[i] = errors.New("BAD_MDAT")
					cancelSeg()
					return
				}
				wantMdatHdr := int64(16)
				if remainAfterMoof < wantMdatHdr {
					wantMdatHdr = remainAfterMoof
				}
				mdatHeadStart := seg.Offset + moofEnd
				var mdatHeadBytes []byte
				if int64(len(head)) >= moofEnd+wantMdatHdr {
					mdatHeadBytes = head[moofEnd : moofEnd+wantMdatHdr]
				} else {
					mdatHeadBytes, ferr = s.fetchRange(segCtx, segURL, mdatHeadStart, wantMdatHdr)
					if ferr != nil {
						errs[i] = ferr
						cancelSeg()
						return
					}
				}
				mdatHdr, merr := sidecarMdatHeaderSize(mdatHeadBytes)
				if merr != nil || int64(mdatHdr) > remainAfterMoof {
					if merr == nil {
						merr = errors.New("BAD_MDAT")
					}
					errs[i] = merr
					cancelSeg()
					return
				}
				if int64(fragTotal) > remainAfterMoof-int64(mdatHdr) {
					errs[i] = fmt.Errorf("AMDL_FRAG_SIZE_MISMATCH @%d", seg.Offset)
					cancelSeg()
					return
				}
				mdatOffset := mdatHeadStart + int64(mdatHdr)
				built[i] = amdlFragment{
					URL:        segURL,
					Samples:    fragSamples,
					MdatOffset: mdatOffset,
					MdatLen:    int64(fragTotal),
					KeyURI:     seg.KeyURI,
				}
			}
		}()
	}
	wg.Wait()
	for _, ferr := range errs {
		if ferr != nil {
			return nil, ferr
		}
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}

	// Verify encryption key/IV availability up front so missing/bad keys fail
	// cleanly during songUrl preflight (allowing AAC fallback) instead of
	// aborting mid-stream after HTTP 200 headers are already flushed.
	var totalSamples uint64
	var totalPayload int64
	var totalDuration uint64
	for i := range built {
		km, ok := keys[built[i].KeyURI]
		if !ok {
			return nil, errors.New("AMDL_KEY_MISSING")
		}
		iv := km.IV
		if len(iv) != 16 {
			iv = ivSource
		}
		if len(km.Key) != 16 || len(iv) != 16 {
			return nil, errors.New("CBCS_INVALID_KEY_OR_IV")
		}
		totalSamples += uint64(len(built[i].Samples))
		if totalSamples > maxSidecarSamples {
			return nil, errors.New("MP4_TOO_MANY_SAMPLES")
		}
		totalPayload += built[i].MdatLen
		for j := range built[i].Samples {
			totalDuration += uint64(built[i].Samples[j].Duration)
		}
	}
	if totalDuration == 0 && initInfo.AlacFrameLength > 0 {
		for i := range built {
			for j := range built[i].Samples {
				built[i].Samples[j].Duration = initInfo.AlacFrameLength
			}
		}
	}
	allSamples := make([]sidecarSample, 0, int(totalSamples))
	for i := range built {
		allSamples = append(allSamples, built[i].Samples...)
	}

	mp4Head, _, err := sidecarBuildMp4Head(initInfo, allSamples, loudness)
	if err != nil {
		return nil, err
	}

	return &amdlPlan{
		InitInfo:     initInfo,
		Head:         mp4Head,
		Fragments:    built,
		Samples:      allSamples,
		TotalPayload: totalPayload,
		Keys:         keys,
		IVSource:     ivSource,
		Meta: amdlPlanMeta{
			Codec:            r.Codec,
			BitDepth:         r.BitDepth,
			SampleRate:       r.SampleRate,
			Bitrate:          r.Bitrate,
			DurationMs:       r.DurationMs,
			Quality:          r.Quality,
			RequestedQuality: r.RequestedQuality,
			FallbackReason:   r.FallbackReason,
		},
		Loudness:  loudness,
		ExpiresAt: time.Now().Add(10 * time.Minute),
	}, nil
}

func findMoofInHead(head []byte) (int64, int64, bool) {
	off := int64(0)
	n := int64(len(head))
	for off+8 <= n {
		sz := int64(binary.BigEndian.Uint32(head[off : off+4]))
		boxType := string(head[off+4 : off+8])
		hdr := int64(8)
		if sz == 1 {
			if off+16 > n {
				return 0, 0, false
			}
			sz = int64(binary.BigEndian.Uint64(head[off+8 : off+16]))
			hdr = 16
		} else if sz == 0 {
			if boxType == "moof" {
				return off, n - off, true
			}
			return 0, 0, false
		}
		if sz < hdr {
			return 0, 0, false
		}
		if boxType == "moof" {
			return off, sz, true
		}
		if sz > n-off {
			return 0, 0, false
		}
		off += sz
	}
	return 0, 0, false
}

func (s *sidecarServer) storePlanLocked(key string, plan *amdlPlan, now time.Time) {
	for k, p := range s.plans {
		if p == nil || !now.Before(p.ExpiresAt) {
			delete(s.plans, k)
		}
	}
	if _, exists := s.plans[key]; !exists {
		for len(s.plans) >= maxCachedPlans {
			var oldestKey string
			var oldestExp time.Time
			for k, p := range s.plans {
				if oldestKey == "" || p.ExpiresAt.Before(oldestExp) {
					oldestKey = k
					oldestExp = p.ExpiresAt
				}
			}
			if oldestKey == "" {
				break
			}
			delete(s.plans, oldestKey)
		}
	}
	s.plans[key] = plan
}

func (s *sidecarServer) getAmdlPlan(ctx context.Context, amdlBase, adamID, level string) (*amdlPlan, error) {
	key := adamID + ":" + level
	now := time.Now()
	s.planMu.Lock()
	if p, ok := s.plans[key]; ok {
		if now.Before(p.ExpiresAt) {
			s.planMu.Unlock()
			return p, nil
		}
		delete(s.plans, key)
	}
	if call, ok := s.inflight[key]; ok {
		s.planMu.Unlock()
		select {
		case <-call.done:
			return call.plan, call.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	call := &planCall{done: make(chan struct{})}
	s.inflight[key] = call
	epoch := s.planEpoch
	songEpoch := s.songEpochs[adamID]
	parentCtx := s.planCtx
	s.planMu.Unlock()

	go func() {
		loadCtx, cancel := context.WithTimeout(parentCtx, 25*time.Second)
		plan, err := s.loadAmdlPlan(loadCtx, amdlBase, adamID, level)
		cancel()

		s.planMu.Lock()
		if s.inflight[key] == call {
			delete(s.inflight, key)
		}
		if err == nil && s.planEpoch == epoch && s.songEpochs[adamID] == songEpoch {
			s.storePlanLocked(key, plan, time.Now())
		}
		call.plan = plan
		call.err = err
		close(call.done)
		s.planMu.Unlock()
	}()

	select {
	case <-call.done:
		return call.plan, call.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (s *sidecarServer) handleSongURL(w http.ResponseWriter, r *http.Request) {
	var params struct {
		ID      string `json:"id"`
		MaxRate int    `json:"maxRate"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&params)
	if params.ID == "" {
		sidecarSendJSON(w, http.StatusOK, map[string]any{"code": 404, "message": "missing id"})
		return
	}
	safeID := sanitizeLogField(params.ID)
	a := s.amdl.ensureFresh(r.Context())
	t0 := time.Now()
	if a == nil || a.getStatus().State == "down" {
		s.perfLog(fmt.Sprintf("amdlSongUrl %s fail %dms AMDL_UNAVAILABLE", safeID, time.Since(t0).Milliseconds()))
		sidecarSendJSON(w, http.StatusOK, map[string]any{
			"code": 503, "message": "AMDL_UNAVAILABLE reason=" + s.amdl.unavailableReason(),
		})
		return
	}
	if a.getStatus().State == "login-required" {
		s.perfLog(fmt.Sprintf("amdlSongUrl %s fail %dms AMDL_LOGIN_REQUIRED", safeID, time.Since(t0).Milliseconds()))
		sidecarSendJSON(w, http.StatusOK, map[string]any{
			"code": 503, "message": "AMDL_LOGIN_REQUIRED:amdl 未登录 Apple ID",
		})
		return
	}
	level := "lossless"
	if params.MaxRate >= 192000 {
		level = "hires"
	}
	planCtx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	plan, err := s.getAmdlPlan(planCtx, a.base, params.ID, level)
	if err != nil {
		safeErr := sanitizeErrForLog(err)
		s.perfLog(fmt.Sprintf("amdlSongUrl %s fail %dms %s", safeID, time.Since(t0).Milliseconds(), safeErr))
		sidecarSendJSON(w, http.StatusOK, map[string]any{"code": 502, "message": safeErr})
		return
	}
	totalSize := int64(len(plan.Head)) + plan.TotalPayload
	codec := plan.InitInfo.Codec
	s.perfLog(fmt.Sprintf("amdlSongUrl %s ok %dms level=%s codec=%s rate=%d bits=%d q=%s req=%s fallback=%s size=%d fragments=%d",
		safeID, time.Since(t0).Milliseconds(), level, sanitizeLogField(plan.Meta.Codec),
		plan.Meta.SampleRate, plan.Meta.BitDepth, sanitizeLogField(plan.Meta.Quality),
		sanitizeLogField(plan.Meta.RequestedQuality), sanitizeLogField(plan.Meta.FallbackReason), totalSize, len(plan.Fragments)))
	streamURL := fmt.Sprintf("http://127.0.0.1:%d%s/apple-music/stream-amdl?adamId=%s&level=%s",
		s.getConfig().Port, s.secretPrefix, url.QueryEscape(params.ID), level)
	bitRate := plan.Meta.Bitrate
	if bitRate <= 0 && totalSize > 0 && plan.Meta.DurationMs > 0 {
		bitRate = int((totalSize * 8 * 1000) / int64(plan.Meta.DurationMs))
	}
	resp := map[string]any{
		"code":  200,
		"url":   streamURL,
		"codec": codec,
		"size":  totalSize,
	}
	if bitRate > 0 {
		resp["bitRate"] = bitRate
	}
	if plan.Loudness != nil {
		resp["loudness"] = plan.Loudness
	}
	sidecarSendJSON(w, http.StatusOK, resp)
}

func (s *sidecarServer) handleRefreshSong(w http.ResponseWriter, r *http.Request) {
	var params struct {
		ID string `json:"id"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&params)
	id := strings.TrimSpace(params.ID)
	if id == "" {
		sidecarSendJSON(w, http.StatusBadRequest, map[string]any{"code": 400, "message": "missing id"})
		return
	}
	evicted := s.evictPlansForSong(id)
	s.perfLog(fmt.Sprintf("amdlRefresh %s evicted=%d", sanitizeLogField(id), evicted))
	sidecarSendJSON(w, http.StatusOK, map[string]any{"code": 200, "ok": true, "evicted": evicted})
}

func sidecarParseRange(header string, size int64) (int64, int64, bool) {
	if size <= 0 || !strings.HasPrefix(header, "bytes=") {
		return 0, 0, false
	}
	spec := strings.TrimPrefix(header, "bytes=")
	if strings.Contains(spec, ",") {
		return 0, 0, false
	}
	a, b, ok := strings.Cut(spec, "-")
	if !ok {
		return 0, 0, false
	}
	var from, to int64 = 0, size
	var err error
	if a == "" {
		n, perr := strconv.ParseInt(b, 10, 64)
		if perr != nil || n <= 0 {
			return 0, 0, false
		}
		if n < size {
			from = size - n
		}
	} else {
		if from, err = strconv.ParseInt(a, 10, 64); err != nil || from < 0 {
			return 0, 0, false
		}
		if b != "" {
			last, perr := strconv.ParseInt(b, 10, 64)
			if perr != nil || last < from {
				return 0, 0, false
			}
			if last+1 < size {
				to = last + 1
			}
		}
	}
	if from < 0 || from >= size {
		return 0, 0, false
	}
	return from, to, true
}

func (s *sidecarServer) handleStream(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	adamID := q.Get("adamId")
	if adamID == "" {
		sidecarSendJSON(w, http.StatusBadRequest, map[string]string{"error": "missing adamId"})
		return
	}
	level := q.Get("level")
	if level != "hires" {
		level = "lossless"
	}
	a, _ := s.amdl.ensure(r.Context())
	if a == nil {
		sidecarSendJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "amdl unavailable"})
		return
	}
	plan, err := s.getAmdlPlan(r.Context(), a.base, adamID, level)
	if err != nil {
		sidecarSendJSON(w, http.StatusBadGateway, map[string]string{"error": sanitizeErrForLog(err)})
		return
	}

	headLen := int64(len(plan.Head))
	total := headLen + plan.TotalPayload
	start := int64(0)
	end := total - 1
	status := http.StatusOK
	if rng := r.Header.Get("Range"); rng != "" {
		from, to, ok := sidecarParseRange(rng, total)
		if !ok {
			w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", total))
			w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
			return
		}
		start = from
		end = to - 1
		status = http.StatusPartialContent
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, total))
	}
	contentLen := end - start + 1
	w.Header().Set("Content-Type", "audio/x-m4a")
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Length", strconv.FormatInt(contentLen, 10))
	w.WriteHeader(status)
	if r.Method == http.MethodHead {
		return
	}

	flusher, _ := w.(http.Flusher)
	written := int64(0)
	writeSlice := func(chunk []byte) bool {
		if len(chunk) == 0 {
			return true
		}
		remain := contentLen - written
		if remain <= 0 {
			return false
		}
		if int64(len(chunk)) > remain {
			chunk = chunk[:remain]
		}
		n, werr := w.Write(chunk)
		written += int64(n)
		if flusher != nil {
			flusher.Flush()
		}
		return werr == nil && written < contentLen
	}

	if start < headLen {
		headEnd := headLen
		if end+1 < headEnd {
			headEnd = end + 1
		}
		if !writeSlice(plan.Head[start:headEnd]) {
			return
		}
	}
	if written >= contentLen {
		return
	}

	startPayload := int64(0)
	if start > headLen {
		startPayload = start - headLen
	}

	streamCtx, cancelStream := context.WithCancel(r.Context())
	defer cancelStream()

	type prefetchOutcome struct {
		data []byte
		err  error
	}
	type prefetchRes struct {
		index int
		ch    chan prefetchOutcome
	}
	var pf *prefetchRes
	startPrefetch := func(idx int) {
		if idx >= len(plan.Fragments) {
			return
		}
		frag := plan.Fragments[idx]
		ch := make(chan prefetchOutcome, 1)
		pf = &prefetchRes{index: idx, ch: ch}
		go func() {
			data, ferr := s.fetchRange(streamCtx, frag.URL, frag.MdatOffset, frag.MdatLen)
			ch <- prefetchOutcome{data: data, err: ferr}
			close(ch)
		}()
	}

	abortStream := func(reason string) {
		fmt.Fprintf(os.Stderr, "[stream-amdl] 失败 %s: %s\n", sanitizeLogField(adamID), sanitizeLogField(reason))
		if streamCtx.Err() == nil {
			panic(http.ErrAbortHandler)
		}
	}

	payloadPos := int64(0)
	for fi, frag := range plan.Fragments {
		if streamCtx.Err() != nil || written >= contentLen {
			return
		}
		fragEnd := payloadPos + frag.MdatLen
		if startPayload > 0 && fragEnd <= startPayload {
			payloadPos = fragEnd
			continue
		}

		var mdat []byte
		var ferr error
		if pf != nil && pf.index == fi {
			out := <-pf.ch
			mdat, ferr = out.data, out.err
		} else {
			mdat, ferr = s.fetchRange(streamCtx, frag.URL, frag.MdatOffset, frag.MdatLen)
		}
		pf = nil
		if ferr != nil {
			abortStream(sanitizeErrForLog(ferr))
			return
		}
		// Only prefetch the next fragment if the requested range extends into it.
		if fi+1 < len(plan.Fragments) && headLen+fragEnd <= end {
			startPrefetch(fi + 1)
		}

		km, ok := plan.Keys[frag.KeyURI]
		if !ok {
			abortStream("AMDL_KEY_MISSING")
			return
		}
		iv := km.IV
		if len(iv) != 16 {
			iv = plan.IVSource
		}

		plain := make([]byte, frag.MdatLen)
		pos := 0
		for _, smp := range frag.Samples {
			if pos+smp.Size > len(mdat) {
				abortStream("short mdat")
				return
			}
			dec, derr := cbcsDecryptSample(km.Key, iv, mdat[pos:pos+smp.Size], smp.SubSamples)
			if derr != nil {
				abortStream(derr.Error())
				return
			}
			copy(plain[pos:pos+smp.Size], dec)
			pos += smp.Size
		}

		sliceStart := int64(0)
		if startPayload > payloadPos {
			sliceStart = startPayload - payloadPos
		}
		if sliceStart < int64(len(plain)) {
			if !writeSlice(plain[sliceStart:]) {
				return
			}
		}
		payloadPos = fragEnd
	}
}

func runSidecar(cfg sidecarConfig, eof <-chan struct{}) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		log.Fatalf("sidecar listen: %v", err)
	}
	defer listener.Close()

	cfg.Port = listener.Addr().(*net.TCPAddr).Port
	var nonce [16]byte
	_, _ = rand.Read(nonce[:])
	secret := hex.EncodeToString(nonce[:])

	s := newSidecarServer(cfg, secret)
	srvCtx, srvCancel := context.WithCancel(context.Background())
	srv := &http.Server{
		Handler:           s,
		BaseContext:       func(net.Listener) context.Context { return srvCtx },
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
		ErrorLog:          log.New(io.Discard, "", 0),
	}

	done := make(chan struct{})
	var stopOnce sync.Once
	shutdown := func() {
		stopOnce.Do(func() {
			srvCancel()
			_ = srv.Close()
			s.clearPlans()
			s.amdl.stop()
			close(done)
		})
	}

	// Exit cleanly when the host closes stdin OR sends SIGINT/SIGTERM.
	go func() {
		<-eof
		shutdown()
	}()
	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	go func() {
		<-sigCh
		shutdown()
	}()

	go func() {
		_ = srv.Serve(listener)
	}()

	// Handshake line (exact same protocol as amhelper / server.js --handshake).
	fmt.Printf("{\"port\":%d,\"secret\":%q}\n", cfg.Port, secret)
	<-done
}

var (
	diagURLRe      = regexp.MustCompile(`(?i)https?://\S+`)
	diagEmailRe    = regexp.MustCompile(`[A-Za-z0-9._%+\-*]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`)
	diagJWTRe      = regexp.MustCompile(`eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+`)
	diagUnixPathRe = regexp.MustCompile(`/(?:Users|var/home|home|root|run/user)/[^\s"'<>]+`)
	diagWinPathRe  = regexp.MustCompile(`[A-Za-z]:\\Users\\[^\s"'<>]+`)
	diagSecretRe   = regexp.MustCompile(`(?i)\b(?:bearer|token|secret|password|cookie|authorization|media-user-token)\s*[:=]\s*[^\s,;"]+`)
	diagCodeNumRe  = regexp.MustCompile(`(?i)\b(?:failureType|errorCode|status|HTTP)["'\s:=]+(-?\d{3,6})\b`)
	diagRFC3339Re  = regexp.MustCompile(`^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$`)
)

func scrubDiagLine(line string) string {
	s := sanitizeLogField(line)
	s = diagURLRe.ReplaceAllString(s, "<url>")
	s = diagJWTRe.ReplaceAllString(s, "<jwt>")
	s = diagEmailRe.ReplaceAllString(s, "<email>")
	s = diagUnixPathRe.ReplaceAllString(s, "<path>")
	s = diagWinPathRe.ReplaceAllString(s, "<path>")
	s = diagSecretRe.ReplaceAllString(s, "<redacted>")
	if len(s) > 240 {
		s = s[:240]
	}
	return strings.TrimSpace(s)
}

func readTailLines(path string, maxBytes int64, maxLines int) []string {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || fi.Size() <= 0 {
		return nil
	}
	start := int64(0)
	if fi.Size() > maxBytes {
		start = fi.Size() - maxBytes
		if _, err := f.Seek(start, io.SeekStart); err != nil {
			return nil
		}
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxBytes))
	if err != nil || len(raw) == 0 {
		return nil
	}
	text := string(raw)
	if start > 0 {
		if nl := strings.IndexByte(text, '\n'); nl >= 0 {
			text = text[nl+1:]
		}
	}
	parts := strings.Split(text, "\n")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p != "" {
			out = append(out, p)
		}
	}
	if len(out) > maxLines {
		out = out[len(out)-maxLines:]
	}
	return out
}

func extractAmdlDiagTags(text string) string {
	if text == "" {
		return ""
	}
	lower := strings.ToLower(text)
	seen := map[string]bool{}
	var tags []string
	add := func(tag string) {
		if tag != "" && !seen[tag] {
			seen[tag] = true
			tags = append(tags, tag)
		}
	}
	checks := []struct {
		needle string
		tag    string
	}{
		{"device slot limit reached (3058)", "3058"},
		{"slotlimitreachedfuseoffline", "SlotLimitReachedFuseOffline"},
		{"amd-action:subplaybackdispatch", "amd_clock_rejected"},
		{"store session expired", "session_expired"},
		{"subscription inactive", "subscription_inactive"},
		{"subscription keybag", "subscription_refresh"},
		{"sbsync refresh refused", "subscription_refresh"},
		{"regional refusal", "region"},
		{"storefront mismatch", "region"},
		{"regionally unavailable", "region"},
		{"context deadline exceeded", "timeout"},
		{"timed out", "timeout"},
		{"connection refused", "network"},
		{"no such host", "network"},
		{"subplaybackdispatch", "playback_dispatch"},
		{"/music/fps", "playback_authorization"},
	}
	for _, c := range checks {
		if strings.Contains(lower, c.needle) {
			add(c.tag)
		}
	}
	allowedCodes := map[string]bool{
		"3058": true, "3006": true, "3062": true, "3046": true, "3076": true, "3077": true,
		"5113": true, "5008": true, "-1002": true, "-22947": true, "-29004": true,
		"401": true, "403": true, "406": true, "429": true, "503": true,
	}
	for _, m := range diagCodeNumRe.FindAllStringSubmatch(text, -1) {
		if len(m) >= 2 && allowedCodes[m[1]] {
			add(m[1])
		}
	}
	return strings.Join(tags, "+")
}

// summarizeAmdlDiagnostics projects amdl's local diagnostics.jsonl(.1) into a
// strictly allowlisted summary containing ONLY timestamps, stage/category enums,
// HTTP status codes, and known Apple/transport tags. Raw messages, local paths,
// emails, account IDs, peer IPs, tokens, and URLs are never copied.
func summarizeAmdlDiagnostics(dataDir string, maxEntries int) []string {
	if dataDir == "" {
		return nil
	}
	type entry struct {
		ts   time.Time
		line string
	}
	dedup := make(map[string]time.Time)
	for _, name := range []string{"diagnostics.jsonl.1", "diagnostics.jsonl"} {
		lines := readTailLines(filepath.Join(dataDir, "logs", name), 512<<10, 1500)
		for _, raw := range lines {
			if len(raw) > 131072 {
				continue
			}
			var rec struct {
				Time       string         `json:"time"`
				Level      string         `json:"level"`
				Message    string         `json:"message"`
				Attributes map[string]any `json:"attributes"`
			}
			if err := json.Unmarshal([]byte(raw), &rec); err != nil {
				continue
			}
			if !diagRFC3339Re.MatchString(rec.Time) {
				continue
			}
			parsedTime, err := time.Parse(time.RFC3339Nano, rec.Time)
			if err != nil {
				continue
			}
			tsText := parsedTime.UTC().Format(time.RFC3339)
			var label string
			switch rec.Message {
			case "player resolve failed":
				stage := "unknown"
				if s, ok := rec.Attributes["stage"].(string); ok && (s == "select" || s == "keys") {
					stage = s
				}
				cat := "unknown"
				if c, ok := rec.Attributes["category"].(string); ok {
					switch c {
					case "account", "play", "quality", "network", "rateLimited", "unavailable":
						cat = c
					}
				}
				statusStr := "?"
				if f, ok := rec.Attributes["status"].(float64); ok && f >= 100 && f <= 599 && float64(int(f)) == f {
					statusStr = strconv.Itoa(int(f))
				}
				errStr, _ := rec.Attributes["error"].(string)
				tags := extractAmdlDiagTags(errStr)
				if tags == "" {
					tags = "unknown"
				}
				label = fmt.Sprintf("resolve_failed stage=%s category=%s status=%s tags=%s", stage, cat, statusStr, tags)
			case "account hit Apple's 10-device authorization limit (3058); unbind an unused device to recover":
				label = "account_warning 3058"
			case "account needs to log in again: its Apple session expired":
				label = "account_warning session_expired"
			default:
				lvl := strings.ToUpper(strings.TrimSpace(rec.Level))
				if lvl != "ERROR" && lvl != "WARN" && lvl != "WARNING" {
					continue
				}
				errStr, _ := rec.Attributes["error"].(string)
				tags := extractAmdlDiagTags(rec.Message + " " + errStr)
				if tags == "" {
					continue
				}
				label = fmt.Sprintf("engine_%s tags=%s", strings.ToLower(lvl), tags)
			}
			key := tsText + " " + label
			dedup[key] = parsedTime
		}
	}
	if len(dedup) == 0 {
		return nil
	}
	rows := make([]entry, 0, len(dedup))
	for line, ts := range dedup {
		rows = append(rows, entry{ts: ts, line: line})
	}
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].ts.Equal(rows[j].ts) {
			return rows[i].line < rows[j].line
		}
		return rows[i].ts.Before(rows[j].ts)
	})
	if len(rows) > maxEntries {
		rows = rows[len(rows)-maxEntries:]
	}
	out := make([]string, len(rows))
	for i, r := range rows {
		out[i] = r.line
	}
	return out
}

func (s *sidecarServer) handleDiag(w http.ResponseWriter, _ *http.Request) {
	cfg := s.getConfig()
	cacheDir := cfg.CacheDir
	if cacheDir == "" {
		cacheDir = filepath.Join(os.TempDir(), "amserver")
	}
	amdlDataDir := cfg.AmdlDataDir
	if amdlDataDir == "" {
		amdlDataDir = filepath.Join(cacheDir, "amdl")
	}

	rawSidecar := readTailLines(filepath.Join(cacheDir, "sidecar.log"), 128<<10, 200)
	sidecarLines := make([]string, 0, len(rawSidecar))
	for _, line := range rawSidecar {
		if clean := scrubDiagLine(line); clean != "" {
			sidecarLines = append(sidecarLines, clean)
		}
	}

	amdlLines := summarizeAmdlDiagnostics(amdlDataDir, 100)

	amdlState := "idle"
	var regions []string
	s.amdl.mu.Lock()
	inst := s.amdl.inst
	reason := s.amdl.startFailure
	s.amdl.mu.Unlock()
	if inst != nil && inst.alive() {
		st := inst.getStatus()
		amdlState = st.State
		for _, r := range st.Regions {
			if sf := validStorefrontCode(r); sf != "" {
				regions = append(regions, sf)
			}
		}
	} else if reason != "" {
		amdlState = "down"
	}

	s.planMu.Lock()
	loginProbe := s.loginProbe
	detectedSF := s.detectedStorefront
	s.planMu.Unlock()

	sidecarSendJSON(w, http.StatusOK, map[string]any{
		"code":               200,
		"amdlState":          amdlState,
		"regions":            regions,
		"loginProbe":         scrubDiagLine(loginProbe),
		"startupReason":      scrubDiagLine(reason),
		"detectedStorefront": validStorefrontCode(detectedSF),
		"sidecar":            sidecarLines,
		"amdl":               amdlLines,
	})
}
