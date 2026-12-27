package main

// Read-only loopback transport for a user-selected directory of catalog IDs
// (merged from helper/local.go so no separate amlocal binary is required).

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

var localFilename = regexp.MustCompile(`^[0-9]{1,24}\.m4a$`)

func serveLocalDir(root *os.Root, token string) http.HandlerFunc {
	prefix := "/" + token + "/"
	return func(w http.ResponseWriter, r *http.Request) {
		name, ok := strings.CutPrefix(r.URL.Path, prefix)
		if !ok || !localFilename.MatchString(name) || (r.Method != http.MethodHead && r.Method != http.MethodGet) {
			http.NotFound(w, r)
			return
		}
		info, err := root.Lstat(name)
		if err != nil || !info.Mode().IsRegular() {
			http.NotFound(w, r)
			return
		}
		file, err := root.Open(name)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		defer file.Close()
		current, err := file.Stat()
		if err != nil || !os.SameFile(info, current) || !current.Mode().IsRegular() {
			http.NotFound(w, r)
			return
		}
		version := fmt.Sprintf("%x-%x", current.Size(), current.ModTime().UnixNano())
		if (r.Method == http.MethodGet || r.URL.RawQuery != "") && r.URL.Query().Get("v") != version {
			w.WriteHeader(http.StatusPreconditionFailed)
			return
		}
		w.Header().Set("X-File-Version", version)
		w.Header().Set("Content-Type", "audio/mp4")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		http.ServeContent(w, r, name, current.ModTime(), file)
	}
}

func runLocal(directory string, in io.Reader) {
	if !filepath.IsAbs(directory) {
		return
	}
	root, err := os.OpenRoot(directory)
	if err != nil {
		return
	}
	defer root.Close()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return
	}
	defer listener.Close()
	var nonce [16]byte
	_, _ = rand.Read(nonce[:])
	token := hex.EncodeToString(nonce[:])
	srv := &http.Server{
		Handler:           serveLocalDir(root, token),
		ReadHeaderTimeout: 4 * time.Second,
		IdleTimeout:       30 * time.Second,
		MaxHeaderBytes:    16384,
		ErrorLog:          log.New(io.Discard, "", 0),
	}
	go func() {
		_, _ = io.Copy(io.Discard, in)
		_ = srv.Close()
	}()
	fmt.Printf("{\"port\":%d,\"secret\":%q}\n", listener.Addr().(*net.TCPAddr).Port, token)
	_ = srv.Serve(listener)
}
