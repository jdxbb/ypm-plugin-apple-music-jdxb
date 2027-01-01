package wrapper

import (
	amcore "github.com/SyngUp/amcore-hiro-go"
	"testing"
	"time"
)

func TestPluginCooldown(t *testing.T) {
	c, err := Open(t.TempDir(), OpenOptions{KeyCacheDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	now := time.Now()
	c.nowFn = func() time.Time { return now }
	accounts := []amcore.AccountInfo{{ID: "example", Region: "us", Ready: true}}
	c.localAccountsFn = func() []amcore.AccountInfo { return accounts }
	if c.SingleDeviceCooldown() {
		t.Fatal("unexpected cooldown")
	}
	c.observeError(t.Context(), "example", amcore.ErrDeviceLimitReached)
	if !c.SingleDeviceCooldown() || c.SelectPlayback("", "").Valid() {
		t.Fatal("missing cooldown")
	}
	accounts = append(accounts, amcore.AccountInfo{ID: "other", Ready: true})
	if c.SingleDeviceCooldown() {
		t.Fatal("ambiguous account")
	}
	accounts = accounts[:1]
	now = now.Add(deviceLimitCooldown + time.Second)
	if c.SingleDeviceCooldown() || !c.SelectPlayback("", "").Valid() {
		t.Fatal("stale cooldown")
	}
}
