#!/bin/bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
if [[ -x "$root/.tools/sdk/go/bin/go" ]]; then
  export PATH="$root/.tools/sdk/go/bin:$PATH"
  export GOCACHE="$root/.tools/gocache"
fi

src="$root/资料/参考实现/amdl-web-v2.7.0"
patch_file="$root/plugin/patches/amdl-media-user-token.patch"
extra_go="$root/plugin/patches/amdl-media-user-token.go"
out_dir="$root/plugin/helper/amdl"
mkdir -p "$out_dir"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cp -R "$src" "$work/amdl"
patch -d "$work/amdl" -p1 < "$patch_file"
cp "$extra_go" "$work/amdl/internal/api/"
patch -d "$work/amdl" -p1 < "$root/plugin/patches/amdl-auth-errors.patch"
cp "$root/plugin/patches/amdl-auth-errors_test.go" "$work/amdl/internal/api/"
cp "$root/plugin/patches/amdl-cooldown_test.go" "$work/amdl/internal/wrapper/"
(
  cd "$work/amdl"
  GOPROXY="${GOPROXY:-off}" go test -mod=readonly -count=1 -run '^Test(PluginAccountDetails|PluginCooldown|ResolveRequiresOnlinePlaybackAccount)$' ./internal/api ./internal/wrapper ./internal/webplayer
)

ldflags="-s -w -buildid= -X amdl/internal/buildinfo.Version=v2.7.0 -X amdl/internal/buildinfo.Commit=40515b6 -X amdl/internal/buildinfo.BuildDate=2026-12-21T18:57:48Z"

build_target() {
  local goos="$1" goarch="$2" name="$3"
  echo "Building $name ($goos/$goarch)..."
  (
    cd "$work/amdl"
    CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" GOPROXY="${GOPROXY:-off}" \
      go build -trimpath -ldflags "$ldflags" -o "$work/$name" ./apps/amdl
  )
  if [[ "$goos" == "windows" ]]; then
    chmod 0644 "$work/$name"
  else
    chmod 0755 "$work/$name"
  fi
  mv "$work/$name" "$out_dir/$name"
  shasum -a 256 "$out_dir/$name"
}

target="${1:-all}"
case "$target" in
  windows)
    build_target windows amd64 amdl-windows-amd64.exe
    ;;
  darwin)
    build_target darwin arm64 amdl-darwin-arm64
    ;;
  darwin-x64)
    build_target darwin amd64 amdl-darwin-amd64
    ;;
  linux)
    build_target linux amd64 amdl-linux-amd64
    ;;
  primary)
    build_target darwin arm64 amdl-darwin-arm64
    build_target windows amd64 amdl-windows-amd64.exe
    ;;
  linux-macintel)
    build_target linux amd64 amdl-linux-amd64
    build_target darwin amd64 amdl-darwin-amd64
    ;;
  all)
    build_target darwin arm64 amdl-darwin-arm64
    build_target windows amd64 amdl-windows-amd64.exe
    build_target linux amd64 amdl-linux-amd64
    build_target darwin amd64 amdl-darwin-amd64
    ;;
  *)
    echo "Usage: $0 [windows|darwin|darwin-x64|linux|primary|linux-macintel|all]" >&2
    exit 1
    ;;
esac
