package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestUploadsOrphanPartCleanup(t *testing.T) {
	dir := t.TempDir()
	stale := filepath.Join(dir, "upload-i.stale123.part")
	kept := filepath.Join(dir, "upload-i.kept456.m4a")
	if err := os.WriteFile(stale, []byte("partial"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(kept, []byte("complete"), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = newUploads(context.Background(), dir, http.DefaultClient)
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatalf("expected orphaned .part file to be removed, err=%v", err)
	}
	if _, err := os.Stat(kept); err != nil {
		t.Fatalf("expected completed .m4a file to remain, err=%v", err)
	}
}

func TestLocalModeSecurityAndVersioning(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "123456.m4a")
	payload := []byte("0123456789abcdef-alac-fixture")
	if err := os.WriteFile(target, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(dir, "789.m4a")); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()

	token := "0123456789abcdef0123456789abcdef"
	srv := httptest.NewServer(serveLocalDir(root, token))
	defer srv.Close()

	// Wrong secret or invalid names or symlink or POST -> 404.
	for _, tc := range []struct{ method, path string }{
		{http.MethodGet, "/123456.m4a"},
		{http.MethodGet, "/" + token + "/abc.m4a"},
		{http.MethodGet, "/" + token + "/789.m4a"},
		{http.MethodPost, "/" + token + "/123456.m4a"},
	} {
		req, _ := http.NewRequest(tc.method, srv.URL+tc.path, nil)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusNotFound {
			t.Fatalf("%s %s: got %d, want 404", tc.method, tc.path, res.StatusCode)
		}
	}

	// HEAD yields X-File-Version.
	headRes, err := http.Head(srv.URL + "/" + token + "/123456.m4a")
	if err != nil {
		t.Fatal(err)
	}
	headRes.Body.Close()
	if headRes.StatusCode != http.StatusOK {
		t.Fatalf("HEAD status=%d, want 200", headRes.StatusCode)
	}
	ver := headRes.Header.Get("X-File-Version")
	if ver == "" {
		t.Fatal("missing X-File-Version")
	}

	// GET without ?v= -> 412.
	noVer, err := http.Get(srv.URL + "/" + token + "/123456.m4a")
	if err != nil {
		t.Fatal(err)
	}
	noVer.Body.Close()
	if noVer.StatusCode != http.StatusPreconditionFailed {
		t.Fatalf("GET without v: got %d, want 412", noVer.StatusCode)
	}

	// GET with ?v= + Range -> 206 exact slice.
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/"+token+"/123456.m4a?v="+ver, nil)
	req.Header.Set("Range", "bytes=4-11")
	rngRes, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var got bytes.Buffer
	_, _ = got.ReadFrom(rngRes.Body)
	rngRes.Body.Close()
	if rngRes.StatusCode != http.StatusPartialContent || got.String() != "456789ab" {
		t.Fatalf("range got status=%d body=%q", rngRes.StatusCode, got.String())
	}

	// Modify file -> old ?v= returns 412.
	if err := os.WriteFile(target, []byte("shorter"), 0o600); err != nil {
		t.Fatal(err)
	}
	staleRes, err := http.Get(srv.URL + "/" + token + "/123456.m4a?v=" + ver)
	if err != nil {
		t.Fatal(err)
	}
	staleRes.Body.Close()
	if staleRes.StatusCode != http.StatusPreconditionFailed {
		t.Fatalf("stale GET: got %d, want 412", staleRes.StatusCode)
	}
}

func testEncryptAppleStyle(t *testing.T, key, iv, plain []byte) []byte {
	t.Helper()
	out := make([]byte, len(plain))
	full := (len(plain) / aes.BlockSize) * aes.BlockSize
	if full > 0 {
		blk, err := aes.NewCipher(key)
		if err != nil {
			t.Fatal(err)
		}
		cipher.NewCBCEncrypter(blk, iv).CryptBlocks(out[:full], plain[:full])
	}
	copy(out[full:], plain[full:])
	return out
}

func TestCbcsDecryptRoundTrip(t *testing.T) {
	key := make([]byte, 16)
	iv := make([]byte, 16)
	_, _ = rand.Read(key)
	_, _ = rand.Read(iv)

	for _, n := range []int{0, 7, 16, 32, 100, 999, 4097} {
		plain := make([]byte, n)
		_, _ = rand.Read(plain)
		enc := testEncryptAppleStyle(t, key, iv, plain)
		got, err := cbcsDecryptSample(key, iv, enc, nil)
		if err != nil {
			t.Fatalf("len=%d err=%v", n, err)
		}
		if !bytes.Equal(got, plain) {
			t.Fatalf("len=%d round-trip mismatch", n)
		}
	}

	// Multi-subsample regions: [clear 5][protected 32][clear 3][protected 16]
	p0, p1, p2, p3 := make([]byte, 5), make([]byte, 32), make([]byte, 3), make([]byte, 16)
	_, _ = rand.Read(p0)
	_, _ = rand.Read(p1)
	_, _ = rand.Read(p2)
	_, _ = rand.Read(p3)
	plain := bytes.Join([][]byte{p0, p1, p2, p3}, nil)
	enc := bytes.Join([][]byte{
		p0,
		testEncryptAppleStyle(t, key, iv, p1),
		p2,
		testEncryptAppleStyle(t, key, iv, p3),
	}, nil)
	got, err := cbcsDecryptSample(key, iv, enc, []cbcsSubSample{
		{Clear: 5, Protected: 32},
		{Clear: 3, Protected: 16},
	})
	if err != nil || !bytes.Equal(got, plain) {
		t.Fatalf("multi-subsample round-trip failed: err=%v", err)
	}

	// Wrong key must change output.
	wrongKey := make([]byte, 16)
	_, _ = rand.Read(wrongKey)
	sample := make([]byte, 64)
	_, _ = rand.Read(sample)
	bad, err := cbcsDecryptSample(wrongKey, iv, testEncryptAppleStyle(t, key, iv, sample), nil)
	if err != nil || bytes.Equal(bad, sample) {
		t.Fatal("wrong key unexpectedly matched plaintext")
	}
}

func TestAmdlBinaryResolution(t *testing.T) {
	root := t.TempDir()
	binDir := filepath.Join(root, "bin")
	amdlDir := filepath.Join(root, "helper", "amdl")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(amdlDir, 0o755); err != nil {
		t.Fatal(err)
	}
	macBin := filepath.Join(amdlDir, "amdl-darwin-arm64")
	winBin := filepath.Join(amdlDir, "amdl-windows-amd64.exe")
	_ = os.WriteFile(macBin, []byte("mac"), 0o755)
	_ = os.WriteFile(winBin, []byte("win"), 0o644)

	exeMac := filepath.Join(binDir, "amhelper")
	exeWin := filepath.Join(binDir, "amhelper.exe")

	if got := resolveAmdlBinaryFor("darwin", "arm64", sidecarConfig{}, exeMac); got != macBin {
		t.Fatalf("darwin/arm64 got %q, want %q", got, macBin)
	}
	if got := resolveAmdlBinaryFor("windows", "amd64", sidecarConfig{}, exeWin); got != winBin {
		t.Fatalf("windows/amd64 got %q, want %q", got, winBin)
	}
	if got := resolveAmdlBinaryFor("windows", "arm64", sidecarConfig{}, exeWin); got != winBin {
		t.Fatalf("windows/arm64 fallback got %q, want %q", got, winBin)
	}
	if got := resolveAmdlBinaryFor("linux", "amd64", sidecarConfig{}, exeMac); got != "" {
		t.Fatalf("linux/amd64 without binary got %q, want empty", got)
	}
	if got := resolveAmdlBinaryFor("darwin", "amd64", sidecarConfig{}, exeMac); got != "" {
		t.Fatalf("darwin/amd64 without binary got %q, want empty", got)
	}

	// Secondary distribution bundle layout (Linux x64 + macOS Intel).
	altRoot := t.TempDir()
	altBinDir := filepath.Join(altRoot, "bin")
	altAmdlDir := filepath.Join(altRoot, "helper", "amdl")
	if err := os.MkdirAll(altBinDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(altAmdlDir, 0o755); err != nil {
		t.Fatal(err)
	}
	linuxBin := filepath.Join(altAmdlDir, "amdl-linux-amd64")
	intelBin := filepath.Join(altAmdlDir, "amdl-darwin-amd64")
	_ = os.WriteFile(linuxBin, []byte("linux"), 0o755)
	_ = os.WriteFile(intelBin, []byte("intel"), 0o755)
	exeLinux := filepath.Join(altBinDir, "amhelper-linux-x64")
	exeIntel := filepath.Join(altBinDir, "amhelper-macos-x64")

	if got := resolveAmdlBinaryFor("linux", "amd64", sidecarConfig{}, exeLinux); got != linuxBin {
		t.Fatalf("linux/amd64 got %q, want %q", got, linuxBin)
	}
	if got := resolveAmdlBinaryFor("darwin", "amd64", sidecarConfig{}, exeIntel); got != intelBin {
		t.Fatalf("darwin/amd64 got %q, want %q", got, intelBin)
	}
	if got := resolveAmdlBinaryFor("darwin", "arm64", sidecarConfig{}, exeIntel); got != "" {
		t.Fatalf("darwin/arm64 on alt bundle got %q, want empty", got)
	}
	if got := resolveAmdlBinaryFor("linux", "arm64", sidecarConfig{}, exeLinux); got != "" {
		t.Fatalf("linux/arm64 got %q, want empty", got)
	}
}

func TestSidecarRoutesAndSecretIsolation(t *testing.T) {
	const secretTok = "SECRET-MEDIA-USER-TOKEN-999"
	loggedIn := true
	mockBackend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/wrapper/status":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ready": true, "logged_in": loggedIn, "regions": []string{"cn"}, "login_supported": true,
			})
		case "/api/v1/amdl/media-user-token":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"token": secretTok, "account": "a1", "region": "cn", "source": "wrapper",
			})
		case "/v1/me/storefront":
			if r.Header.Get("Authorization") != "Bearer dev-ok" || r.Header.Get("media-user-token") != secretTok {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"data": []map[string]string{{"id": "cn"}}})
		case "/api/v1/accounts":
			_ = json.NewEncoder(w).Encode(map[string]any{"accounts": []map[string]any{{"id": "a1", "default": true}}})
		case "/api/v1/wrapper/logout":
			loggedIn = false
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "logged_out"})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer mockBackend.Close()

	cacheDir := t.TempDir()
	secret := "fedcba9876543210fedcba9876543210"
	s := newSidecarServer(sidecarConfig{
		CacheDir:       cacheDir,
		AudioPolicy:    "hires",
		Language:       "zh-CN",
		DeveloperToken: "dev-ok",
		AmdlBase:       mockBackend.URL,
		AmpApiBase:     mockBackend.URL,
	}, secret)
	srv := httptest.NewServer(s)
	defer srv.Close()

	// No secret prefix -> 404.
	bare, _ := http.Get(srv.URL + "/login")
	bare.Body.Close()
	if bare.StatusCode != http.StatusNotFound {
		t.Fatalf("bare /login status=%d, want 404", bare.StatusCode)
	}

	// Embedded login page.
	loginRes, err := http.Get(srv.URL + "/" + secret + "/login")
	if err != nil {
		t.Fatal(err)
	}
	var htmlBuf bytes.Buffer
	_, _ = htmlBuf.ReadFrom(loginRes.Body)
	loginRes.Body.Close()
	if loginRes.StatusCode != http.StatusOK || !strings.Contains(htmlBuf.String(), "apple-music/amdl/login") {
		t.Fatalf("login page invalid: status=%d", loginRes.StatusCode)
	}

	// Token + Account routes work and NEVER write token to sidecar.log.
	tokRes, _ := http.Get(srv.URL + "/" + secret + "/apple-music/amdl/token")
	var tokBody map[string]any
	_ = json.NewDecoder(tokRes.Body).Decode(&tokBody)
	tokRes.Body.Close()
	if tokBody["token"] != secretTok {
		t.Fatalf("unexpected token response: %+v", tokBody)
	}

	accRes, _ := http.Post(srv.URL+"/"+secret+"/apple-music/amdl/account", "application/json", strings.NewReader("{}"))
	var accBody map[string]any
	_ = json.NewDecoder(accRes.Body).Decode(&accBody)
	accRes.Body.Close()
	if accBody["storefront"] != "cn" {
		t.Fatalf("unexpected account response: %+v", accBody)
	}

	logBytes, err := os.ReadFile(filepath.Join(cacheDir, "sidecar.log"))
	if err != nil {
		t.Fatalf("sidecar.log missing: %v", err)
	}
	if strings.Contains(string(logBytes), secretTok) || strings.Contains(string(logBytes), "dev-ok") {
		t.Fatal("secret token leaked into sidecar.log!")
	}
}

func TestUploadsCleanupAndTrimWithGlobMetachars(t *testing.T) {
	// Windows usernames/paths legally contain '[' and ']' which break filepath.Glob.
	dir := filepath.Join(t.TempDir(), "user-[bracket]-uploads")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	stale := filepath.Join(dir, "upload-i.orphan1.part")
	if err := os.WriteFile(stale, []byte("partial"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Seed uploadsKept + 3 complete files to verify trim() also ignores glob metachars.
	base := time.Now().Add(-time.Hour)
	for i := 0; i < uploadsKept+3; i++ {
		p := filepath.Join(dir, fmt.Sprintf("upload-i.song%02d.m4a", i))
		if err := os.WriteFile(p, []byte("m4a"), 0o600); err != nil {
			t.Fatal(err)
		}
		mt := base.Add(time.Duration(i) * time.Minute)
		_ = os.Chtimes(p, mt, mt)
	}
	u := newUploads(context.Background(), dir, http.DefaultClient)
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatalf("expected orphaned .part to be removed in bracket path, err=%v", err)
	}
	u.trim()
	kept := listMatchingFiles(dir, "upload-", ".m4a")
	if len(kept) != uploadsKept {
		t.Fatalf("expected %d kept uploads after trim in bracket path, got %d", uploadsKept, len(kept))
	}
}

func TestFilterAmdlEnvAndSanitizer(t *testing.T) {
	in := []string{
		"PATH=/usr/bin",
		"AMDL_LOGGING_CONSOLE=false",
		"amdl_config=C:\\bad\\config.yaml",
		"AMDL_WRAPPER_ADDRESS=http://hijack",
		"HTTP_PROXY=http://127.0.0.1:7890",
		"SYSTEMROOT=C:\\Windows",
	}
	got := filterAmdlEnv(in)
	joined := strings.Join(got, "\n")
	if strings.Contains(strings.ToUpper(joined), "AMDL_") {
		t.Fatalf("AMDL_* env leaked: %v", got)
	}
	for _, want := range []string{"PATH=/usr/bin", "HTTP_PROXY=http://127.0.0.1:7890", "SYSTEMROOT=C:\\Windows"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("missing preserved env %q in %v", want, got)
		}
	}
	if sanitizeDiagnosticLine("media-user-token=secret123") != "[redacted]" {
		t.Fatal("expected token line to be redacted")
	}
	if sanitizeDiagnosticLine("open database: permission denied") != "open database: permission denied" {
		t.Fatal("expected safe diagnostic line to survive")
	}
}

func TestFindMoofInHeadNonAlignedPrefix(t *testing.T) {
	// 28-byte styp box (NOT divisible by 8) followed by 24-byte moof box.
	buf := make([]byte, 28+24+16)
	binary.BigEndian.PutUint32(buf[0:4], 28)
	copy(buf[4:8], "styp")
	binary.BigEndian.PutUint32(buf[28:32], 24)
	copy(buf[32:36], "moof")
	binary.BigEndian.PutUint32(buf[52:56], 16)
	copy(buf[56:60], "mdat")

	off, sz, ok := findMoofInHead(buf)
	if !ok || off != 28 || sz != 24 {
		t.Fatalf("findMoofInHead got off=%d sz=%d ok=%v, want off=28 sz=24 ok=true", off, sz, ok)
	}
}

func TestSidecarProxySplitConfigRouteAndPlanEviction(t *testing.T) {
	secret := "0123456789abcdef0123456789abcdef"
	cacheDir := t.TempDir()
	s := newSidecarServer(sidecarConfig{
		CacheDir:    cacheDir,
		AudioPolicy: "lossless",
		Language:    "en",
		AmdlBase:    "http://127.0.0.1:1",
	}, secret)

	// P0-3: loopback amdlClient disables proxy; external extClient preserves ProxyFromEnvironment.
	if s.amdlClient.Transport.(*http.Transport).Proxy != nil {
		t.Fatal("amdlClient must not proxy loopback traffic")
	}
	if s.extClient.Transport.(*http.Transport).Proxy == nil {
		t.Fatal("extClient must honor environment proxy settings")
	}

	// P0-1 support: dynamic config update via POST /apple-music/amdl/config without restarting amdl.
	srv := httptest.NewServer(s)
	defer srv.Close()
	const updatedDevTok = "DEV-TOKEN-DYNAMIC-SECRET-XYZ"
	res, err := http.Post(
		srv.URL+"/"+secret+"/apple-music/amdl/config",
		"application/json",
		strings.NewReader(`{"audioPolicy":"hires","language":"zh-CN","developerToken":"`+updatedDevTok+`","storefront":"jp"}`),
	)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("config update status=%d, want 200", res.StatusCode)
	}
	cfg := s.getConfig()
	if cfg.AudioPolicy != "hires" || cfg.Language != "zh-CN" || cfg.DeveloperToken != updatedDevTok || cfg.Storefront != "jp" {
		t.Fatalf("config did not update cleanly: %+v", cfg)
	}
	if logBytes, err := os.ReadFile(filepath.Join(cacheDir, "sidecar.log")); err == nil {
		if strings.Contains(string(logBytes), updatedDevTok) {
			t.Fatal("developerToken leaked to sidecar.log")
		}
	}

	// P1-4: plan cache evicts expired plans and enforces maxCachedPlans cap.
	now := time.Now()
	s.planMu.Lock()
	s.storePlanLocked("expired:lossless", &amdlPlan{ExpiresAt: now.Add(-time.Minute)}, now)
	for i := 0; i < maxCachedPlans+10; i++ {
		s.storePlanLocked(
			fmt.Sprintf("song-%d:hires", i),
			&amdlPlan{ExpiresAt: now.Add(time.Duration(i+1) * time.Minute)},
			now,
		)
	}
	count := len(s.plans)
	_, hasExpired := s.plans["expired:lossless"]
	_, hasOldest := s.plans["song-0:hires"]
	_, hasNewest := s.plans[fmt.Sprintf("song-%d:hires", maxCachedPlans+9)]
	s.planMu.Unlock()

	if hasExpired {
		t.Fatal("expired plan should have been evicted")
	}
	if count != maxCachedPlans {
		t.Fatalf("plan cache size=%d, want cap %d", count, maxCachedPlans)
	}
	if hasOldest || !hasNewest {
		t.Fatalf("expected oldest plans evicted and newest retained (hasOldest=%v hasNewest=%v)", hasOldest, hasNewest)
	}
}

func makeMinimalInitMP4(entryFourCC string) []byte {
	ftyp := mp4MakeBox("ftyp", []byte("isom"), mp4U32(0), []byte("isom"))
	// 28-byte AudioSampleEntry body (6 reserved + 2 dataRefIdx + 8 reserved + 2 ch + 2 bps + 4 reserved + 4 sampleRate)
	entryBody := make([]byte, 28)
	binary.BigEndian.PutUint16(entryBody[16:18], 2)
	binary.BigEndian.PutUint16(entryBody[18:20], 16)
	binary.BigEndian.PutUint32(entryBody[24:28], 44100<<16)
	sampleEntry := mp4MakeBox(entryFourCC, entryBody)
	stsd := mp4MakeFullBox("stsd", 0, 0, mp4U32(1), sampleEntry)
	stbl := mp4MakeBox("stbl", stsd)
	minf := mp4MakeBox("minf", stbl)
	mdhd := mp4MakeFullBox("mdhd", 0, 0, mp4U32(0), mp4U32(0), mp4U32(44100), mp4U32(0), mp4U16(0x55c4), mp4U16(0))
	mdia := mp4MakeBox("mdia", mdhd, minf)
	tkhd := mp4MakeFullBox("tkhd", 0, 7, mp4U32(0), mp4U32(0), mp4U32(1), mp4U32(0), mp4U32(0))
	trak := mp4MakeBox("trak", tkhd, mdia)
	moov := mp4MakeBox("moov", trak)
	return append(ftyp, moov...)
}

func TestSidecarRejectsNonAlacHeadAndLogoutClearsPlans(t *testing.T) {
	aacInit := makeMinimalInitMP4("mp4a")
	const sensitiveAccID = "user-private@icloud.example"
	mockBackend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/wrapper/status":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"ready": true, "logged_in": true, "regions": []string{"cn"}, "login_supported": true})
		case "/api/v1/amdl/media-user-token":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"token": "TOK-ONLY", "account": sensitiveAccID, "region": "cn", "source": "wrapper"})
		case "/api/v1/accounts":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"accounts": []map[string]any{{"id": sensitiveAccID, "default": true}}})
		case "/api/v1/wrapper/logout":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "logged_out"})
		case "/api/v1/rpc/player":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"codec":      "aac",
					"media_url":  "http://" + r.Host + "/aac-init.m4a",
					"init_range": map[string]any{"offset": 0, "length": len(aacInit)},
					"segments":   []any{},
					"keys":       []any{},
				},
			})
		case "/aac-init.m4a":
			w.Header().Set("Content-Range", fmt.Sprintf("bytes 0-%d/%d", len(aacInit)-1, len(aacInit)))
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write(aacInit)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer mockBackend.Close()

	cacheDir := t.TempDir()
	secret := "11112222333344445555666677778888"
	s := newSidecarServer(sidecarConfig{
		CacheDir: cacheDir,
		AmdlBase: mockBackend.URL,
	}, secret)

	// H2: AAC init must be rejected with STREAM_NOT_ALAC instead of serving lossy audio as lossless.
	if _, err := s.loadAmdlPlan(context.Background(), mockBackend.URL, "999", "lossless"); err == nil || !strings.Contains(err.Error(), "STREAM_NOT_ALAC") {
		t.Fatalf("expected STREAM_NOT_ALAC error for AAC init, got err=%v", err)
	}

	// M7: HEAD /apple-music/stream-amdl returns 200 with Content-Length and empty body.
	s.planMu.Lock()
	s.plans["123:lossless"] = &amdlPlan{
		InitInfo:     &sidecarInitInfo{Codec: "alac"},
		Head:         []byte("0123456789"),
		TotalPayload: 20,
		ExpiresAt:    time.Now().Add(time.Minute),
	}
	s.planMu.Unlock()

	srv := httptest.NewServer(s)
	defer srv.Close()

	headRes, err := http.Head(srv.URL + "/" + secret + "/apple-music/stream-amdl?adamId=123&level=lossless")
	if err != nil {
		t.Fatal(err)
	}
	headBody, _ := io.ReadAll(headRes.Body)
	headRes.Body.Close()
	if headRes.StatusCode != http.StatusOK || headRes.Header.Get("Content-Length") != "30" || len(headBody) != 0 {
		t.Fatalf("HEAD stream-amdl got status=%d cl=%q bodyLen=%d", headRes.StatusCode, headRes.Header.Get("Content-Length"), len(headBody))
	}

	// P2-3 + M7: token & logout must NOT log account ID, and logout must clear cached plans.
	tokRes, _ := http.Get(srv.URL + "/" + secret + "/apple-music/amdl/token")
	tokRes.Body.Close()
	outRes, _ := http.Post(srv.URL+"/"+secret+"/apple-music/amdl/logout", "application/json", strings.NewReader("{}"))
	outRes.Body.Close()

	s.planMu.Lock()
	remainingPlans := len(s.plans)
	s.planMu.Unlock()
	if remainingPlans != 0 {
		t.Fatalf("expected logout to clear cached plans, got %d remaining", remainingPlans)
	}
	logBytes, err := os.ReadFile(filepath.Join(cacheDir, "sidecar.log"))
	if err != nil {
		t.Fatalf("missing sidecar.log: %v", err)
	}
	if strings.Contains(string(logBytes), sensitiveAccID) {
		t.Fatalf("account identifier leaked to sidecar.log")
	}
}

func TestFetchRangeRejectsIgnoredRangeAndShortReads(t *testing.T) {
	fullPayload := bytes.Repeat([]byte("A"), 2048)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ignore-range":
			// Simulates CDN ignoring Range and returning entire file with 200 OK.
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(fullPayload)
		case "/short-206":
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write([]byte("short"))
		case "/ok-206":
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write(fullPayload[:64])
		}
	}))
	defer srv.Close()

	s := newSidecarServer(sidecarConfig{}, "0123456789abcdef0123456789abcdef")

	if _, err := s.fetchRange(context.Background(), srv.URL+"/ignore-range", 100, 64); err == nil || !strings.Contains(err.Error(), "CDN_IGNORED_RANGE") {
		t.Fatalf("expected CDN_IGNORED_RANGE for non-zero offset 200, got %v", err)
	}
	if _, err := s.fetchRange(context.Background(), srv.URL+"/ignore-range", 0, 64); err == nil || !strings.Contains(err.Error(), "CDN_IGNORED_RANGE") {
		t.Fatalf("expected CDN_IGNORED_RANGE for oversized offset-0 200, got %v", err)
	}
	if _, err := s.fetchRange(context.Background(), srv.URL+"/short-206", 0, 64); err == nil || !strings.Contains(err.Error(), "CDN_RANGE_LEN") {
		t.Fatalf("expected CDN_RANGE_LEN for truncated 206, got %v", err)
	}
	got, err := s.fetchRange(context.Background(), srv.URL+"/ok-206", 0, 64)
	if err != nil || len(got) != 64 {
		t.Fatalf("expected exact 64B on valid 206, got len=%d err=%v", len(got), err)
	}
}

func TestMp4MalformedTrunSencPiffUuidAndOverflow(t *testing.T) {
	// Huge trun sampleCount with tiny payload must fail cleanly without OOM.
	badTrun := make([]byte, 8)
	binary.BigEndian.PutUint32(badTrun[0:4], 0x000200) // hasSize
	binary.BigEndian.PutUint32(badTrun[4:8], 0x7fffffff)
	if _, err := sidecarReadTrun(badTrun); err == nil {
		t.Fatal("expected malformed huge trun sampleCount to fail")
	}

	// Huge senc sampleCount with tiny payload must return nil without OOM.
	badSenc := make([]byte, 8)
	binary.BigEndian.PutUint32(badSenc[0:4], 0x000002)
	binary.BigEndian.PutUint32(badSenc[4:8], 0x7fffffff)
	if got := sidecarParseSenc(badSenc); got != nil {
		t.Fatalf("expected nil for malformed huge senc, got %+v", got)
	}

	// PIFF UUID senc inside moof must skip 16-byte UUID prefix and parse subsamples; non-PIFF UUID must be ignored.
	sencPayload := make([]byte, 8+2+6)
	binary.BigEndian.PutUint32(sencPayload[0:4], 0x000002)
	binary.BigEndian.PutUint32(sencPayload[4:8], 1)
	binary.BigEndian.PutUint16(sencPayload[8:10], 1)
	binary.BigEndian.PutUint16(sencPayload[10:12], 5)
	binary.BigEndian.PutUint32(sencPayload[12:16], 32)

	otherUUID := mp4MakeBox("uuid", bytes.Repeat([]byte{0xee}, 24))
	piffBox := mp4MakeBox("uuid", piffSencUUID[:], sencPayload)
	tfhd := mp4MakeFullBox("tfhd", 0, 0x000010, mp4U32(1), mp4U32(37))
	trun := mp4MakeFullBox("trun", 0, 0, mp4U32(1))
	traf := mp4MakeBox("traf", tfhd, trun, otherUUID, piffBox)
	moof := mp4MakeBox("moof", traf)

	parsed, err := sidecarParseMoof(moof)
	if err != nil {
		t.Fatalf("parseMoof with PIFF uuid failed: %v", err)
	}
	if parsed.Senc == nil || len(parsed.Senc.SubSamples) != 1 || len(parsed.Senc.SubSamples[0]) != 1 ||
		parsed.Senc.SubSamples[0][0].Clear != 5 || parsed.Senc.SubSamples[0][0].Protected != 32 {
		t.Fatalf("PIFF uuid senc parsed incorrectly: %+v", parsed.Senc)
	}

	// 64-bit largesize box exceeding buffer must terminate cleanly without int64 overflow.
	huge := make([]byte, 24)
	binary.BigEndian.PutUint32(huge[0:4], 1)
	copy(huge[4:8], "free")
	binary.BigEndian.PutUint64(huge[8:16], 0x7fffffffffffffff)
	if _, _, ok := findMoofInHead(huge); ok {
		t.Fatal("expected findMoofInHead to return false for oversized box")
	}
}

func TestReadFirstLineAndWatchEOFRaceFree(t *testing.T) {
	pr, pw := io.Pipe()
	in := bufio.NewReader(pr)
	line, ok, eof := readFirstLineAndWatchEOF(in, 25*time.Millisecond)
	if ok || len(line) != 0 {
		t.Fatalf("expected timeout before write, got ok=%v line=%q", ok, line)
	}
	_, _ = pw.Write([]byte("late-line\nmore-bytes"))
	_ = pw.Close()
	select {
	case <-eof:
	case <-time.After(2 * time.Second):
		t.Fatal("expected eof channel to close after pipe close")
	}
}

func TestGetAmdlPlanRespectsCallerContext(t *testing.T) {
	unblock := make(chan struct{})
	slowBackend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-unblock:
		case <-r.Context().Done():
		}
	}))
	defer slowBackend.Close()
	defer close(unblock)

	s := newSidecarServer(sidecarConfig{AmdlBase: slowBackend.URL}, "0123456789abcdef0123456789abcdef")
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Millisecond)
	defer cancel()
	t0 := time.Now()
	_, err := s.getAmdlPlan(ctx, slowBackend.URL, "555", "lossless")
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded, got %v", err)
	}
	if time.Since(t0) > 2*time.Second {
		t.Fatalf("getAmdlPlan ignored caller ctx timeout, took %v", time.Since(t0))
	}
}

func TestAmdlManagerStopAndDeadInstanceHandling(t *testing.T) {
	unblock := make(chan struct{})
	started := make(chan struct{})
	slowStatus := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case started <- struct{}{}:
		default:
		}
		select {
		case <-unblock:
		case <-r.Context().Done():
		}
	}))
	defer slowStatus.Close()
	defer close(unblock)

	mgr := newAmdlManager(sidecarConfig{AmdlBase: slowStatus.URL}, http.DefaultClient)
	doneEnsure := make(chan *amdlInstance, 1)
	go func() {
		inst, _ := mgr.ensure(context.Background())
		doneEnsure <- inst
	}()
	<-started
	t0 := time.Now()
	mgr.stop()
	if time.Since(t0) > 2*time.Second {
		t.Fatalf("stop() blocked too long on in-flight startup: %v", time.Since(t0))
	}
	if inst := <-doneEnsure; inst != nil {
		t.Fatalf("expected nil instance after stop(), got %+v", inst)
	}

	// Dead instance already closed must not be returned by ensure().
	deadDone := make(chan struct{})
	close(deadDone)
	mgr2 := newAmdlManager(sidecarConfig{}, http.DefaultClient)
	mgr2.inst = &amdlInstance{base: "http://127.0.0.1:1", done: deadDone}
	if mgr2.inst.alive() {
		t.Fatal("closed done channel must report alive() == false")
	}
}

func TestSidecarRedactsSignedURLOnFetchError(t *testing.T) {
	const signedSecret = "SIGNED-CDN-QUERY-TOKEN-99999"
	// Point CDN at an unreachable closed local port with a signed query string.
	closedSrv := httptest.NewServer(http.NewServeMux())
	closedURL := closedSrv.URL + "/audio.m4a?__token__=" + signedSecret + "&sig=abc"
	closedSrv.Close()

	mockAmdl := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/wrapper/status":
			_ = json.NewEncoder(w).Encode(map[string]any{"ready": true, "logged_in": true, "regions": []string{"cn"}, "login_supported": true})
		case "/api/v1/rpc/player":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"codec":      "alac",
					"media_url":  closedURL,
					"init_range": map[string]any{"offset": 0, "length": 128},
					"segments":   []any{map[string]any{"offset": 128, "length": 256, "key_uri": "skd://k1"}},
					"keys":       []any{map[string]any{"uri": "skd://k1", "key": "AAAAAAAAAAAAAAAAAAAAAA==", "iv": "AAAAAAAAAAAAAAAAAAAAAA=="}},
				},
			})
		}
	}))
	defer mockAmdl.Close()

	cacheDir := t.TempDir()
	secret := "aaaabbbbccccddddeeeeffff00001111"
	s := newSidecarServer(sidecarConfig{CacheDir: cacheDir, AmdlBase: mockAmdl.URL}, secret)
	srv := httptest.NewServer(s)
	defer srv.Close()

	res, err := http.Post(srv.URL+"/"+secret+"/apple-music/amdl/songUrl", "application/json", strings.NewReader(`{"id":"123","maxRate":48000}`))
	if err != nil {
		t.Fatal(err)
	}
	respBytes, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if strings.Contains(string(respBytes), signedSecret) || strings.Contains(string(respBytes), "http://") {
		t.Fatalf("signed CDN URL leaked in JSON error response: %s", string(respBytes))
	}
	logBytes, err := os.ReadFile(filepath.Join(cacheDir, "sidecar.log"))
	if err != nil {
		t.Fatalf("missing sidecar.log: %v", err)
	}
	if strings.Contains(string(logBytes), signedSecret) {
		t.Fatalf("signed CDN URL leaked into sidecar.log: %s", string(logBytes))
	}
}

func TestLoadAmdlPlanGuardsOverflowEmptySegmentsMissingKeysAndTkhdV1(t *testing.T) {
	// 1) Multi-trun flags==0 attempting to exceed maxSidecarSamples must fail cleanly without OOM.
	trunA := sidecarTrun{SampleCount: maxSidecarSamples}
	trunB := sidecarTrun{SampleCount: 1}
	if _, _, err := sidecarBuildSamplePlan(&sidecarMoof{DefaultSampleSize: 16, Truns: []sidecarTrun{trunA, trunB}}); err == nil || !strings.Contains(err.Error(), "MP4_TOO_MANY_SAMPLES") {
		t.Fatalf("expected MP4_TOO_MANY_SAMPLES for multi-trun overflow, got %v", err)
	}

	// 2) tkhd version 1 trackID & max uint32 sampleRate must parse cleanly without overflow.
	ftyp := mp4MakeBox("ftyp", []byte("isom"), mp4U32(0), []byte("isom"))
	entryBody := make([]byte, 28)
	binary.BigEndian.PutUint16(entryBody[16:18], 2)
	binary.BigEndian.PutUint16(entryBody[18:20], 16)
	binary.BigEndian.PutUint32(entryBody[24:28], 0xffff8000)
	alacCookie := mp4MakeBox("alac", make([]byte, 28))
	sampleEntry := mp4MakeBox("alac", entryBody, alacCookie)
	stsd := mp4MakeFullBox("stsd", 0, 0, mp4U32(1), sampleEntry)
	mdhd := mp4MakeFullBox("mdhd", 0, 0, mp4U32(0), mp4U32(0), mp4U32(48000), mp4U32(0), mp4U16(0x55c4), mp4U16(0))
	tkhdV1 := mp4MakeFullBox("tkhd", 1, 7, make([]byte, 8), make([]byte, 8), mp4U32(7), mp4U32(0), make([]byte, 8))
	alacInit := append(ftyp, mp4MakeBox("moov", mp4MakeBox("trak", tkhdV1, mp4MakeBox("mdia", mdhd, mp4MakeBox("minf", mp4MakeBox("stbl", stsd)))))...)
	parsedInit, err := sidecarParseInit(alacInit)
	if err != nil {
		t.Fatalf("sidecarParseInit failed: %v", err)
	}
	if parsedInit.TrackID != 7 {
		t.Fatalf("tkhd v1 trackID=%d, want 7", parsedInit.TrackID)
	}
	if parsedInit.SampleRate == 0 {
		t.Fatalf("sampleRate wrapped to 0 on 0xffff8000")
	}

	// 3) Oversized largesize moof at non-zero offset must NOT panic on moofOff+moofSize overflow.
	evilHead := make([]byte, 32)
	binary.BigEndian.PutUint32(evilHead[0:4], 8)
	copy(evilHead[4:8], "free")
	binary.BigEndian.PutUint32(evilHead[8:12], 1)
	copy(evilHead[12:16], "moof")
	binary.BigEndian.PutUint64(evilHead[16:24], 0x7fffffffffffffff)

	// Valid minimal fragment for missing-key preflight test.
	tfhd := mp4MakeFullBox("tfhd", 0, 0x000018, mp4U32(1), mp4U32(1024), mp4U32(16))
	trun := mp4MakeFullBox("trun", 0, 0, mp4U32(1))
	moofValid := mp4MakeBox("moof", mp4MakeBox("traf", tfhd, trun))
	mdatValid := mp4MakeBox("mdat", make([]byte, 16))
	validSeg := append(moofValid, mdatValid...)

	mode := "empty-segs"
	mock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/rpc/player":
			w.Header().Set("Content-Type", "application/json")
			base := "http://" + r.Host
			switch mode {
			case "empty-segs":
				_ = json.NewEncoder(w).Encode(map[string]any{"result": map[string]any{
					"codec": "alac", "media_url": base + "/init",
					"init_range": map[string]any{"offset": 0, "length": len(alacInit)},
					"segments":   []any{}, "keys": []any{},
				}})
			case "bad-init-range":
				_ = json.NewEncoder(w).Encode(map[string]any{"result": map[string]any{
					"codec": "alac", "media_url": base + "/init",
					"init_range": map[string]any{"offset": 0, "length": maxSidecarInitBytes + 1},
					"segments":   []any{}, "keys": []any{},
				}})
			case "moof-overflow":
				_ = json.NewEncoder(w).Encode(map[string]any{"result": map[string]any{
					"codec": "alac", "media_url": base + "/evil",
					"init_range": map[string]any{"offset": 0, "length": len(alacInit)},
					"segments":   []any{map[string]any{"offset": len(alacInit), "length": len(evilHead), "key_uri": "skd://k1"}},
					"keys":       []any{map[string]any{"uri": "skd://k1", "key": "AAAAAAAAAAAAAAAAAAAAAA==", "iv": "AAAAAAAAAAAAAAAAAAAAAA=="}},
				}})
			case "missing-key":
				_ = json.NewEncoder(w).Encode(map[string]any{"result": map[string]any{
					"codec": "alac", "media_url": base + "/valid",
					"init_range": map[string]any{"offset": 0, "length": len(alacInit)},
					"segments":   []any{map[string]any{"offset": len(alacInit), "length": len(validSeg), "key_uri": "skd://missing"}},
					"keys":       []any{},
				}})
			}
		case "/init", "/evil", "/valid":
			var data []byte
			switch r.URL.Path {
			case "/init":
				data = alacInit
			case "/evil":
				data = append(append([]byte(nil), alacInit...), evilHead...)
			case "/valid":
				data = append(append([]byte(nil), alacInit...), validSeg...)
			}
			from, to, ok := sidecarParseRange(r.Header.Get("Range"), int64(len(data)))
			if !ok {
				w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
				return
			}
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", from, to-1, len(data)))
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write(data[from:to])
		}
	}))
	defer mock.Close()

	s := newSidecarServer(sidecarConfig{AmdlBase: mock.URL}, "0123456789abcdef0123456789abcdef")

	mode = "empty-segs"
	if _, err := s.loadAmdlPlan(context.Background(), mock.URL, "1", "lossless"); err == nil || !strings.Contains(err.Error(), "AMDL_NO_SEGMENTS") {
		t.Fatalf("empty-segs got %v, want AMDL_NO_SEGMENTS", err)
	}
	mode = "bad-init-range"
	if _, err := s.loadAmdlPlan(context.Background(), mock.URL, "2", "lossless"); err == nil || !strings.Contains(err.Error(), "AMDL_BAD_INIT_RANGE") {
		t.Fatalf("bad-init-range got %v, want AMDL_BAD_INIT_RANGE", err)
	}
	mode = "moof-overflow"
	if _, err := s.loadAmdlPlan(context.Background(), mock.URL, "3", "lossless"); err == nil || !strings.Contains(err.Error(), "AMDL_NO_MOOF_IN_HEAD") {
		t.Fatalf("moof-overflow got %v, want AMDL_NO_MOOF_IN_HEAD", err)
	}
	mode = "missing-key"
	if _, err := s.loadAmdlPlan(context.Background(), mock.URL, "4", "lossless"); err == nil || !strings.Contains(err.Error(), "AMDL_KEY_MISSING") {
		t.Fatalf("missing-key got %v, want AMDL_KEY_MISSING", err)
	}
}

func TestAmdlManagerEnsureRespectsFirstCallerContextAndClosesJob(t *testing.T) {
	unblock := make(chan struct{})
	slowStatus := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-unblock:
		case <-r.Context().Done():
		}
	}))
	defer slowStatus.Close()
	defer close(unblock)

	mgr := newAmdlManager(sidecarConfig{AmdlBase: slowStatus.URL}, http.DefaultClient)
	defer mgr.stop()

	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	t0 := time.Now()
	inst, fresh := mgr.ensure(ctx)
	if inst != nil || fresh {
		t.Fatalf("expected nil,false on cancelled first caller, got %+v,%v", inst, fresh)
	}
	if time.Since(t0) > time.Second {
		t.Fatalf("first caller of ensure(ctx) ignored caller context, took %v", time.Since(t0))
	}

	// Dead instance dropped by ensure() must invoke closeJobFn.
	deadDone := make(chan struct{})
	close(deadDone)
	closedJobs := 0
	mgr2 := newAmdlManager(sidecarConfig{}, http.DefaultClient)
	mgr2.stopped = false
	mgr2.inst = &amdlInstance{
		base:       "http://127.0.0.1:1",
		done:       deadDone,
		closeJobFn: func() { closedJobs++ },
	}
	ctx2, cancel2 := context.WithCancel(context.Background())
	cancel2()
	_, _ = mgr2.ensure(ctx2)
	if closedJobs != 1 {
		t.Fatalf("expected dead instance drop to close job once, got %d", closedJobs)
	}
}

func TestClearPlansInvalidatesInflightPlan(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	alacInit := makeMinimalInitMP4("alac")
	// Add minimal alac cookie to init so loadAmdlPlan can succeed if not cancelled.
	alacInit = func() []byte {
		ftyp := mp4MakeBox("ftyp", []byte("isom"), mp4U32(0), []byte("isom"))
		entryBody := make([]byte, 28)
		binary.BigEndian.PutUint16(entryBody[16:18], 2)
		binary.BigEndian.PutUint16(entryBody[18:20], 16)
		binary.BigEndian.PutUint32(entryBody[24:28], 44100<<16)
		sampleEntry := mp4MakeBox("alac", entryBody, mp4MakeBox("alac", make([]byte, 28)))
		stsd := mp4MakeFullBox("stsd", 0, 0, mp4U32(1), sampleEntry)
		mdhd := mp4MakeFullBox("mdhd", 0, 0, mp4U32(0), mp4U32(0), mp4U32(44100), mp4U32(0), mp4U16(0x55c4), mp4U16(0))
		tkhd := mp4MakeFullBox("tkhd", 0, 7, mp4U32(0), mp4U32(0), mp4U32(1), mp4U32(0), mp4U32(0))
		return append(ftyp, mp4MakeBox("moov", mp4MakeBox("trak", tkhd, mp4MakeBox("mdia", mdhd, mp4MakeBox("minf", mp4MakeBox("stbl", stsd)))))...)
	}()
	tfhd := mp4MakeFullBox("tfhd", 0, 0x000018, mp4U32(1), mp4U32(1024), mp4U32(16))
	trun := mp4MakeFullBox("trun", 0, 0, mp4U32(1))
	seg := append(mp4MakeBox("moof", mp4MakeBox("traf", tfhd, trun)), mp4MakeBox("mdat", make([]byte, 16))...)
	media := append(append([]byte(nil), alacInit...), seg...)

	mock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/rpc/player":
			select {
			case started <- struct{}{}:
			default:
			}
			select {
			case <-release:
			case <-r.Context().Done():
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"result": map[string]any{
				"codec": "alac", "media_url": "http://" + r.Host + "/media",
				"init_range": map[string]any{"offset": 0, "length": len(alacInit)},
				"segments":   []any{map[string]any{"offset": len(alacInit), "length": len(seg), "key_uri": "skd://k1"}},
				"keys":       []any{map[string]any{"uri": "skd://k1", "key": "AAAAAAAAAAAAAAAAAAAAAA==", "iv": "AAAAAAAAAAAAAAAAAAAAAA=="}},
			}})
		case "/media":
			from, to, _ := sidecarParseRange(r.Header.Get("Range"), int64(len(media)))
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", from, to-1, len(media)))
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write(media[from:to])
		}
	}))
	defer mock.Close()

	s := newSidecarServer(sidecarConfig{AmdlBase: mock.URL}, "0123456789abcdef0123456789abcdef")
	done := make(chan error, 1)
	go func() {
		_, err := s.getAmdlPlan(context.Background(), mock.URL, "777", "lossless")
		done <- err
	}()
	<-started
	s.clearPlans()
	close(release)
	<-done

	s.planMu.Lock()
	remaining := len(s.plans)
	s.planMu.Unlock()
	if remaining != 0 {
		t.Fatalf("stale in-flight plan polluted cache after clearPlans(): %d plans", remaining)
	}
}

func TestEnsureAmdlExecutableRestoresUserExecBit(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX execute bit test is Unix-only")
	}
	dir := t.TempDir()
	// Create a non-executable (0644) shell stub imitating a host unzipper that strips +x.
	fakeStatus := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ready":true,"logged_in":false,"regions":[],"login_supported":true}`))
	}))
	defer fakeStatus.Close()
	port := strings.TrimPrefix(fakeStatus.URL, "http://127.0.0.1:")

	stubPath := filepath.Join(dir, "amdl-stub")
	script := fmt.Sprintf("#!/bin/sh\necho \"addr=127.0.0.1:%s\"\nsleep 10\n", port)
	if err := os.WriteFile(stubPath, []byte(script), 0o644); err != nil {
		t.Fatal(err)
	}
	if fi, err := os.Stat(stubPath); err != nil || fi.Mode()&0o111 != 0 {
		t.Fatalf("precondition failed: expected non-executable 0644 file, got mode=%o err=%v", fi.Mode(), err)
	}

	mgr := newAmdlManager(sidecarConfig{
		AmdlBinary:  stubPath,
		AmdlDataDir: filepath.Join(dir, "data"),
	}, http.DefaultClient)
	defer mgr.stop()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	inst, fresh := mgr.ensure(ctx)
	if inst == nil || !fresh {
		t.Fatalf("expected non-executable amdl stub to be auto-chmodded and started, got inst=%v fresh=%v", inst, fresh)
	}
	if st := inst.getStatus(); st.State != "login-required" {
		t.Fatalf("unexpected amdl status: %+v", st)
	}
	fi, err := os.Stat(stubPath)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode()&0o100 == 0 {
		t.Fatalf("expected user execute bit restored, got mode=%o", fi.Mode())
	}
	if fi.Mode()&0o022 != 0 {
		t.Fatalf("auto-chmod must not add group/other write bits, got mode=%o", fi.Mode())
	}
}

func TestHandleProbeCrossRegionEquivalentsAndFallback(t *testing.T) {
	var seenIDs []string
	var mode string
	mockAmdl := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/wrapper/status":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ready": true, "logged_in": true, "regions": []string{"us"}, "login_supported": true,
			})
		case "/api/v1/rpc/player":
			var req struct {
				Params struct {
					SongID string `json:"song_id"`
					Level  string `json:"level"`
				} `json:"params"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			seenIDs = append(seenIDs, req.Params.SongID)
			switch mode {
			case "us-eq":
				if req.Params.SongID == "1888888888" {
					_ = json.NewEncoder(w).Encode(map[string]any{"result": map[string]any{
						"codec": "alac", "sample_rate": 96000, "bit_depth": 24, "quality": "hires", "requested_quality": "hires",
					}})
					return
				}
				w.WriteHeader(http.StatusNotAcceptable)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "feature_unavailable", "message": "quality"}})
			case "fallback-406":
				if req.Params.SongID == globalFallbackProbeSong1 {
					_ = json.NewEncoder(w).Encode(map[string]any{"result": map[string]any{
						"codec": "alac", "sample_rate": 192000, "bit_depth": 24, "quality": "hires", "requested_quality": "hires",
					}})
					return
				}
				w.WriteHeader(http.StatusNotAcceptable)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "feature_unavailable", "message": "quality"}})
			case "stop-403":
				w.WriteHeader(http.StatusForbidden)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{
					"code": "authentication_failed", "message": "account", "details": map[string]any{"cause": "apple_3058"},
				}})
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer mockAmdl.Close()

	mockAmp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/v1/catalog/us/songs" && r.URL.Query().Get("filter[equivalents]") == defaultProbeSongID {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"meta": map[string]any{
					"filters": map[string]any{
						"equivalents": map[string]any{
							defaultProbeSongID: []any{map[string]any{"id": "1888888888", "type": "songs"}},
						},
					},
				},
			})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer mockAmp.Close()

	secret := "0123456789abcdef0123456789abcdef"

	// 1) US storefront resolves live equivalent via amp-api without hitting CN-only 944321451.
	mode = "us-eq"
	seenIDs = nil
	s1 := newSidecarServer(sidecarConfig{
		AmdlBase:       mockAmdl.URL,
		AmpApiBase:     mockAmp.URL,
		DeveloperToken: "dev-tok",
	}, secret)
	srv1 := httptest.NewServer(s1)
	defer srv1.Close()

	res, err := http.Post(srv1.URL+"/"+secret+"/apple-music/amdl/probe", "application/json",
		strings.NewReader(`{"id":"944321451","maxRate":192000,"defaultProbe":true,"loginCheck":true}`))
	if err != nil {
		t.Fatal(err)
	}
	var out1 map[string]any
	_ = json.NewDecoder(res.Body).Decode(&out1)
	res.Body.Close()
	if out1["code"] != float64(200) || out1["songId"] != "1888888888" || out1["verdict"] != "alac" {
		t.Fatalf("unexpected us-eq probe output: %+v", out1)
	}
	if len(seenIDs) != 1 || seenIDs[0] != "1888888888" {
		t.Fatalf("expected only equivalent ID queried, got %v", seenIDs)
	}

	// 2) Without developerToken, starts with overseasProbeSongID then falls back to globalFallbackProbeSong1 on 406.
	mode = "fallback-406"
	seenIDs = nil
	s2 := newSidecarServer(sidecarConfig{AmdlBase: mockAmdl.URL}, secret)
	srv2 := httptest.NewServer(s2)
	defer srv2.Close()

	res2, err := http.Post(srv2.URL+"/"+secret+"/apple-music/amdl/probe", "application/json",
		strings.NewReader(`{"id":"944321451","maxRate":192000,"defaultProbe":true}`))
	if err != nil {
		t.Fatal(err)
	}
	var out2 map[string]any
	_ = json.NewDecoder(res2.Body).Decode(&out2)
	res2.Body.Close()
	if out2["code"] != float64(200) || out2["songId"] != globalFallbackProbeSong1 || out2["verdict"] != "alac" {
		t.Fatalf("unexpected fallback-406 output: %+v", out2)
	}
	if len(seenIDs) != 2 || seenIDs[0] != overseasProbeSongID || seenIDs[1] != globalFallbackProbeSong1 {
		t.Fatalf("expected [1721458367 1702071019], got %v", seenIDs)
	}

	// 3) HTTP 403 (apple_3058) must stop immediately without cycling fallback tracks.
	mode = "stop-403"
	seenIDs = nil
	res3, err := http.Post(srv2.URL+"/"+secret+"/apple-music/amdl/probe", "application/json",
		strings.NewReader(`{"id":"944321451","maxRate":192000,"defaultProbe":true}`))
	if err != nil {
		t.Fatal(err)
	}
	var out3 map[string]any
	_ = json.NewDecoder(res3.Body).Decode(&out3)
	res3.Body.Close()
	if len(seenIDs) != 1 {
		t.Fatalf("403 must stop on first candidate, got %v", seenIDs)
	}
	if msg, _ := out3["message"].(string); msg != "AMDL_HTTP_403 category=account reason=device_limit_reached apple_code=3058" {
		t.Fatalf("unexpected 403 diagnostic: %q", msg)
	}

	// 4) resolveDiagnostic covers 3006, 3062, and amd_clock_rejected without leaking raw text.
	for _, tc := range []struct {
		status int
		msg    string
		cause  string
		want   string
	}{
		{403, "account", "apple_3006", "AMDL_HTTP_403 category=account reason=store_refusal apple_code=3006"},
		{403, "account", "apple_3062", "AMDL_HTTP_403 category=account reason=store_refusal apple_code=3062"},
		{403, "account", "amd_clock_rejected", "AMDL_HTTP_403 category=account reason=amd_clock_rejected"},
	} {
		f := &resolveFailure{Code: "authentication_failed", Message: tc.msg}
		f.Details.Cause = tc.cause
		got := s2.resolveDiagnostic(context.Background(), mockAmdl.URL, tc.status, f)
		if got != tc.want {
			t.Fatalf("resolveDiagnostic(%s) = %q, want %q", tc.cause, got, tc.want)
		}
	}
}

func TestHandleDiagSanitizesSidecarAndAmdlLogs(t *testing.T) {
	cacheDir := t.TempDir()
	amdlLogs := filepath.Join(cacheDir, "amdl", "logs")
	if err := os.MkdirAll(amdlLogs, 0o700); err != nil {
		t.Fatal(err)
	}
	// Seed sidecar.log with accidental sensitive patterns to verify defense-in-depth scrubbing.
	sidecarRaw := strings.Join([]string{
		"[2026-12-27T10:00:00Z] amdlProbe 1721458367 result=alac 120ms level=hires rate=96000 bits=24",
		"[2026-12-27T10:01:00Z] err /Users/alice/secret/path /var/home/carol/.config /root/.cache/amdl /run/user/1000/ypm C:\\Users\\bob\\doc a***@example.com https://cdn.apple.com/a?sig=SUPERSECRET token=MYSECRET",
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(cacheDir, "sidecar.log"), []byte(sidecarRaw), 0o600); err != nil {
		t.Fatal(err)
	}
	// Seed amdl diagnostics.jsonl with PII + real failure records.
	jsonl := strings.Join([]string{
		`{"time":"2026-12-27T10:02:00Z","level":"INFO","message":"db opened","attributes":{"db_path":"/Users/alice/Library/amdl.db","email":"a***@example.com","account_id":"acc-999","peer_ip":"127.0.0.1"}}`,
		`{"time":"2026-12-27T10:03:00Z","level":"ERROR","message":"player resolve failed","attributes":{"stage":"select","category":"account","status":403,"error":"subPlaybackDispatch device slot limit reached (3058) for /Users/alice/x a***@example.com","account_id":"acc-999"}}`,
		`{"time":"2026-12-27T10:04:00Z","level":"WARN","message":"account hit Apple's 10-device authorization limit (3058); unbind an unused device to recover","attributes":{"account":"a***@example.com"}}`,
		`{"time":"2026-12-27T10:05:00Z","level":"ERROR","message":"player resolve failed","attributes":{"stage":"keys","category":"play","status":403,"error":"AMD-Action:subPlaybackDispatch failureType=3062"}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(amdlLogs, "diagnostics.jsonl"), []byte(jsonl), 0o600); err != nil {
		t.Fatal(err)
	}

	secret := "0123456789abcdef0123456789abcdef"
	s := newSidecarServer(sidecarConfig{CacheDir: cacheDir}, secret)
	s.setDetectedStorefront("us")
	srv := httptest.NewServer(s)
	defer srv.Close()

	res, err := http.Get(srv.URL + "/" + secret + "/apple-music/diag")
	if err != nil {
		t.Fatal(err)
	}
	rawBody, _ := io.ReadAll(res.Body)
	res.Body.Close()
	bodyStr := string(rawBody)
	for _, forbidden := range []string{"alice", "carol", "/root/", "/run/user/", "bob", "example.com", "SUPERSECRET", "MYSECRET", "acc-999", "amdl.db", "https://"} {
		if strings.Contains(bodyStr, forbidden) {
			t.Fatalf("diag endpoint leaked sensitive token %q: %s", forbidden, bodyStr)
		}
	}
	var out struct {
		Code               int      `json:"code"`
		DetectedStorefront string   `json:"detectedStorefront"`
		Sidecar            []string `json:"sidecar"`
		Amdl               []string `json:"amdl"`
	}
	if err := json.Unmarshal(rawBody, &out); err != nil {
		t.Fatalf("bad diag JSON: %v", err)
	}
	if out.Code != 200 || out.DetectedStorefront != "us" {
		t.Fatalf("unexpected diag metadata: %+v", out)
	}
	if len(out.Sidecar) != 2 {
		t.Fatalf("expected 2 sidecar lines, got %d: %v", len(out.Sidecar), out.Sidecar)
	}
	if len(out.Amdl) != 3 {
		t.Fatalf("expected 3 allowlisted amdl summary lines (skipping INFO db opened), got %d: %v", len(out.Amdl), out.Amdl)
	}
	if !strings.Contains(out.Amdl[0], "resolve_failed stage=select category=account status=403") || !strings.Contains(out.Amdl[0], "3058") {
		t.Fatalf("unexpected amdl summary[0]: %q", out.Amdl[0])
	}
	if !strings.Contains(out.Amdl[1], "account_warning 3058") {
		t.Fatalf("unexpected amdl summary[1]: %q", out.Amdl[1])
	}
	if !strings.Contains(out.Amdl[2], "amd_clock_rejected") || !strings.Contains(out.Amdl[2], "3062") {
		t.Fatalf("unexpected amdl summary[2]: %q", out.Amdl[2])
	}
}

func TestHandleRefreshSongAndSongURLLoudness(t *testing.T) {
	fakeAmdl := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ready":true,"logged_in":true,"regions":["cn"]}`))
	}))
	defer fakeAmdl.Close()

	secret := "0123456789abcdef0123456789abcdef"
	s := newSidecarServer(sidecarConfig{CacheDir: t.TempDir()}, secret)
	s.amdl.mu.Lock()
	s.amdl.inst = &amdlInstance{
		base:   fakeAmdl.URL,
		done:   make(chan struct{}),
		status: amdlStatusInfo{State: "ready", Ready: true, LoggedIn: true, Regions: []string{"cn"}},
	}
	s.amdl.mu.Unlock()

	alacHead, err := os.ReadFile("testdata/loudness/1783644604-audio-alac-stereo-48000-24.mp4")
	if err != nil {
		t.Fatal(err)
	}
	loud, ok := readLoudness(alacHead)
	if !ok {
		t.Fatal("expected loudness from ALAC testdata")
	}

	now := time.Now()
	s.planMu.Lock()
	s.plans["1783644604:hires"] = &amdlPlan{
		InitInfo:     &sidecarInitInfo{Codec: "alac"},
		Head:         []byte("head"),
		TotalPayload: 30_000_000,
		Meta:         amdlPlanMeta{Codec: "alac", BitDepth: 24, SampleRate: 48000, DurationMs: 240_000, Quality: "lossless"},
		Loudness:     &loud,
		ExpiresAt:    now.Add(10 * time.Minute),
	}
	s.plans["999999:hires"] = &amdlPlan{
		InitInfo:     &sidecarInitInfo{Codec: "alac"},
		Head:         []byte("head"),
		TotalPayload: 10_000_000,
		Meta:         amdlPlanMeta{Codec: "alac", Bitrate: 1411000, Quality: "lossless"},
		ExpiresAt:    now.Add(10 * time.Minute),
	}
	s.planMu.Unlock()

	srv := httptest.NewServer(s)
	defer srv.Close()

	// 1) handleSongURL returns loudness (track + album) and derived bitRate.
	res, err := http.Post(
		srv.URL+"/"+secret+"/apple-music/amdl/songUrl",
		"application/json",
		strings.NewReader(`{"id":"1783644604","maxRate":192000}`),
	)
	if err != nil {
		t.Fatal(err)
	}
	var got struct {
		Code     int       `json:"code"`
		Codec    string    `json:"codec"`
		BitRate  int       `json:"bitRate"`
		Loudness *Loudness `json:"loudness"`
	}
	if err := json.NewDecoder(res.Body).Decode(&got); err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if got.Code != 200 || got.Codec != "alac" || got.BitRate <= 0 {
		t.Fatalf("unexpected songUrl response: %+v", got)
	}
	if got.Loudness == nil || got.Loudness.LKFS != -5 || got.Loudness.AlbumLKFS == 0 {
		t.Fatalf("expected track+album loudness, got %+v", got.Loudness)
	}

	// 2) POST /apple-music/amdl/refresh evicts only the target song, leaving other songs intact.
	r2, err := http.Post(
		srv.URL+"/"+secret+"/apple-music/amdl/refresh",
		"application/json",
		strings.NewReader(`{"id":"1783644604"}`),
	)
	if err != nil {
		t.Fatal(err)
	}
	var refResp struct {
		Code    int  `json:"code"`
		OK      bool `json:"ok"`
		Evicted int  `json:"evicted"`
	}
	if err := json.NewDecoder(r2.Body).Decode(&refResp); err != nil {
		t.Fatal(err)
	}
	r2.Body.Close()
	if refResp.Code != 200 || !refResp.OK || refResp.Evicted != 1 {
		t.Fatalf("unexpected refresh response: %+v", refResp)
	}
	s.planMu.Lock()
	_, stillTarget := s.plans["1783644604:hires"]
	_, stillOther := s.plans["999999:hires"]
	epoch := s.songEpochs["1783644604"]
	s.planMu.Unlock()
	if stillTarget || !stillOther || epoch != 1 {
		t.Fatalf("eviction mismatch: stillTarget=%v stillOther=%v epoch=%d", stillTarget, stillOther, epoch)
	}
}

func TestFetchRangeSmallProbeFastRetry(t *testing.T) {
	var attempts int32
	payload := bytes.Repeat([]byte("A"), 1024)
	cdn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := atomic.AddInt32(&attempts, 1)
		if n == 1 {
			// Stall first attempt longer than the 4s small-probe attempt timeout.
			select {
			case <-r.Context().Done():
			case <-time.After(10 * time.Second):
			}
			return
		}
		w.Header().Set("Content-Range", "bytes 0-1023/1024")
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write(payload)
	}))
	defer cdn.Close()

	s := newSidecarServer(sidecarConfig{CacheDir: t.TempDir()}, "0123456789abcdef0123456789abcdef")
	defer s.planCancel()
	t0 := time.Now()
	got, err := s.fetchRange(context.Background(), cdn.URL+"/seg.m4a", 0, int64(len(payload)))
	elapsed := time.Since(t0)
	if err != nil {
		t.Fatalf("expected fast retry to succeed, got err=%v after %v", err, elapsed)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("payload mismatch: len=%d", len(got))
	}
	if atomic.LoadInt32(&attempts) != 2 {
		t.Fatalf("expected exactly 2 attempts, got %d", attempts)
	}
	if elapsed < 3500*time.Millisecond || elapsed > 8*time.Second {
		t.Fatalf("expected fast retry around ~4.2s, took %v", elapsed)
	}
}
