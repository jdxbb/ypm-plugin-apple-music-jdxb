package api

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"

	"amdl/internal/webplayer"
	amcore "github.com/SyngUp/amcore-hiro-go"
)

func TestPluginAccountDetails(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want string
	}{
		{amcore.ErrDeviceLimitReached, "apple_3058"},
		{amcore.ErrSessionExpired, "session_expired"},
		{amcore.ErrReauthRequired, "reauth_required"},
		{amcore.ErrSubscriptionInactive, "subscription_inactive"},
		{webplayer.ErrDeviceCooldown, "device_cooldown"},
		{webplayer.ErrNoPlaybackAccount, "no_playback_account"},
		{fmt.Errorf("3058 PRIVATE"), ""},
		{fmt.Errorf("amcore: subPlaybackDispatch rejected (failureType=3076, customerMessage=PRIVATE)"), "apple_3076"},
		{fmt.Errorf("amcore: subPlaybackDispatch rejected (failureType=3006, customerMessage=PRIVATE)"), "apple_3006"},
		{fmt.Errorf("amcore: subPlaybackDispatch rejected (failureType=3062, customerMessage=PRIVATE)"), "apple_3062"},
		{fmt.Errorf("amcore: subPlaybackDispatch rejected (errorCode=5113)"), "apple_5113"},
		{fmt.Errorf("amcore: subPlaybackDispatch rejected (m-allowed=false, customerMessage=AMD-Action:subPlaybackDispatch:SM)"), "amd_clock_rejected"},
		{fmt.Errorf("amcore: subPlaybackDispatch rejected (m-allowed=false, customerMessage=PRIVATE)"), ""},
		{fmt.Errorf("amcore: /music/fps rejected SPC (status=-1002 errorCode=<nil>)"), "apple_-1002"},
		{fmt.Errorf("amcore: /music/fps rejected SPC (status=1 errorCode=3062)"), "apple_3062"},
		{fmt.Errorf("amcore: /music/fps rejected SPC (customerMessage=PRIVATE status=-1002)"), ""},
		{fmt.Errorf("amcore: subPlaybackDispatch rejected (customerMessage=PRIVATE, errorCode=5113)"), ""},
		{fmt.Errorf("amcore: subPlaybackDispatch rejected (failureType=51130)"), ""},
	} {
		rec := httptest.NewRecorder()
		writePlayerError(rec, &webplayer.ResolveError{Category: "account", Status: 403, Err: fmt.Errorf("PRIVATE: %w", tc.err)})
		var body struct {
			Error struct{ Details struct{ Cause string } }
		}
		if json.Unmarshal(rec.Body.Bytes(), &body) != nil || rec.Code != 403 || body.Error.Details.Cause != tc.want || strings.Contains(rec.Body.String(), "PRIVATE") {
			t.Fatalf("unexpected diagnostic %q for %q", body.Error.Details.Cause, tc.want)
		}
	}
}
