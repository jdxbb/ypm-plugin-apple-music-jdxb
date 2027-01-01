package main

import (
	"bytes"
	"context"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Eyevinn/mp4ff/mp4"
)

// The headers in testdata/loudness are the ftyp and moov of Apple's files of
// three songs, as they come: a loud one, its AAC and its ALAC; one with a
// Dolby Atmos version, its stereo, binaural and downmix measured apart; and
// one at Sound Check's level. Copied from Ringo's amhelper.

// Each file's loudness and peak are read from its tlou: its program
// loudness, and its true peak.
func TestReadLoudness(t *testing.T) {
	for _, c := range []struct {
		file         string
		lkfs, peakDB float64
	}{
		{"1783644604-audio-stereo-256.mp4", -5, -0.15625},
		{"1783644604-audio-alac-stereo-48000-24.mp4", -5, -0.15625},
		{"1472563571-audio-stereo-256.mp4", -7.75, -0.4375},
		{"1472563571-audio-stereo-256-binaural.mp4", -15.75, -0.15625},
		{"1472563571-audio-stereo-256-downmix.mp4", -17.5, -1.15625},
		{"1555813962-audio-stereo-256.mp4", -16, -4.4375},
	} {
		head, err := os.ReadFile("testdata/loudness/" + c.file)
		if err != nil {
			t.Fatal(err)
		}
		l, ok := readLoudness(head)
		if !ok || l.LKFS != c.lkfs || math.Abs(20*math.Log10(l.Peak)-c.peakDB) > 1e-9 {
			t.Errorf("%s: %+v (%.4f dB), %v; want %v LKFS, %v dB", c.file, l, 20*math.Log10(l.Peak), ok, c.lkfs, c.peakDB)
		}
		if l.AlbumLKFS == 0 || l.AlbumPeak <= 0 {
			t.Errorf("%s: expected album loudness from alou box, got %+v", c.file, l)
		}
	}
	if _, ok := readLoudness([]byte("\x00\x00\x00\x08ftyp")); ok {
		t.Error("a header without a moov had a loudness")
	}
}

// A tlou with a set for a downmix besides the audio as it is reads the
// latter, wherever it comes; one cut short reads as none.
func TestParseTlouSets(t *testing.T) {
	set := func(downmix byte, lkfs byte) []byte {
		// eq, then reserved, downmix and DRC in 16 bits, the peaks, how
		// they were measured, and one measurement.
		return []byte{0, downmix >> 2, downmix << 6, 0x28, 0xa2, 0x85, 0x23, 1, programLoudness, lkfs, 0x23}
	}
	b := append([]byte{1, 0, 0, 0, 2}, set(5, 100)...)
	b = append(b, set(0, 200)...)
	if l, ok := parseTlou(b); !ok || l.LKFS != -7.75 {
		t.Errorf("%+v %v, want the set without a downmix, at -7.75 LKFS", l, ok)
	}
	if _, ok := parseTlou(b[:len(b)-2]); ok {
		t.Error("a tlou cut short was read")
	}
}

// Working out a song reads its file's header, as long as the playlist says
// it is, for its loudness; a file whose header doesn't come still plays,
// without one.
func TestResolveTrackReadsLoudness(t *testing.T) {
	head, err := os.ReadFile("testdata/loudness/1783644604-audio-alac-stereo-48000-24.mp4")
	if err != nil {
		t.Fatal(err)
	}
	var ranges []string
	serveHead := true
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/a/master.m3u8":
			_, _ = w.Write([]byte(master))
		case "/a/alac48.m3u8", "/a/alac96.m3u8":
			_, _ = w.Write([]byte(media))
		case "/a/song_m.mp4":
			ranges = append(ranges, r.Header.Get("Range"))
			if !serveHead {
				http.NotFound(w, r)
				return
			}
			body := append(append([]byte{}, head...), strings.Repeat("\x00", 4096)...)
			http.ServeContent(w, r, "", time.Time{}, strings.NewReader(string(body)))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	tr, err := resolveTrack(context.Background(), srv.Client(), srv.URL+"/a/master.m3u8", 48000, 0, &timings{})
	if err != nil {
		t.Fatal(err)
	}
	if tr.Loudness == nil || tr.Loudness.LKFS != -5 || len(ranges) != 1 || ranges[0] != "bytes=0-1022" {
		t.Errorf("loudness %+v, asked for %q", tr.Loudness, ranges)
	}
	serveHead = false
	tr, err = resolveTrack(context.Background(), srv.Client(), srv.URL+"/a/master.m3u8", 48000, 0, &timings{})
	if err != nil || tr.Loudness != nil || tr.MediaURL == "" {
		t.Errorf("without its header: %+v, %v", tr, err)
	}
}

func TestBuildReplayGainUdtaAndFFprobeMPV(t *testing.T) {
	head, err := os.ReadFile("testdata/loudness/1783644604-audio-alac-stereo-48000-24.mp4")
	if err != nil {
		t.Fatal(err)
	}
	l, ok := readLoudness(head)
	if !ok {
		t.Fatal("expected loudness in Apple ALAC testdata")
	}
	udta := buildReplayGainUdta(&l)
	if len(udta) == 0 {
		t.Fatal("expected non-empty ReplayGain udta box")
	}
	if _, err := mp4.DecodeBox(0, bytes.NewReader(udta)); err != nil {
		t.Fatalf("mp4ff DecodeBox(udta) failed: %v", err)
	}
	if buildReplayGainUdta(nil) != nil || buildReplayGainUdta(&Loudness{}) != nil {
		t.Fatal("empty loudness must return nil udta")
	}

	initInfo, err := sidecarParseInit(head)
	if err != nil {
		t.Fatalf("sidecarParseInit failed: %v", err)
	}
	sample := make([]byte, 256)
	mp4Head, payloadOff, err := sidecarBuildMp4Head(initInfo, []sidecarSample{{Size: len(sample), Duration: 4096}}, &l)
	if err != nil {
		t.Fatalf("sidecarBuildMp4Head failed: %v", err)
	}
	if int(payloadOff) != len(mp4Head) {
		t.Fatalf("payloadOff=%d != len(mp4Head)=%d", payloadOff, len(mp4Head))
	}
	full := append(append([]byte(nil), mp4Head...), sample...)

	tmpFile := filepath.Join(t.TempDir(), "alac-rg.m4a")
	if err := os.WriteFile(tmpFile, full, 0o600); err != nil {
		t.Fatal(err)
	}
	if ffprobePath, err := exec.LookPath("ffprobe"); err == nil {
		out, err := exec.Command(ffprobePath, "-v", "error", "-show_entries", "format_tags:stream_side_data", tmpFile).CombinedOutput()
		if err != nil {
			t.Fatalf("ffprobe failed: %v (%s)", err, string(out))
		}
		text := string(out)
		for _, want := range []string{
			"side_data_type=Replay Gain",
			"TAG:replaygain_track_gain=-11.00 dB",
			"TAG:replaygain_track_peak=",
			"TAG:replaygain_album_gain=",
			"TAG:replaygain_album_peak=",
		} {
			if !strings.Contains(text, want) {
				t.Errorf("ffprobe output missing %q:\n%s", want, text)
			}
		}
	}
	// If ffmpeg + mpv are available, rebuild a genuinely decodable ALAC stream with our
	// ReplayGain udta box and verify mpv actually applies track & album ReplayGain.
	ffmpegPath, ferr := exec.LookPath("ffmpeg")
	mpvPath, merr := exec.LookPath("mpv")
	if ferr == nil && merr == nil {
		rawAlac, err := exec.Command(ffmpegPath, "-v", "error",
			"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.2",
			"-metadata", "title=Keep this title", "-c:a", "alac", "-movflags", "frag_keyframe+empty_moov+default_base_moof", "-f", "mp4", "pipe:1").Output()
		if err != nil {
			t.Fatalf("ffmpeg synthetic ALAC failed: %v", err)
		}
		synInit, err := sidecarParseInit(rawAlac)
		if err != nil {
			t.Fatalf("sidecarParseInit(synthetic) failed: %v", err)
		}
		moofBox, ok := sidecarFindBox(rawAlac, "moof")
		if !ok {
			t.Fatal("missing moof in synthetic ALAC")
		}
		mdatBox, ok := sidecarFindBox(rawAlac, "mdat")
		if !ok {
			t.Fatal("missing mdat in synthetic ALAC")
		}
		moofParsed, err := sidecarParseMoof(mp4MakeBox("moof", moofBox.Payload))
		if err != nil {
			t.Fatalf("sidecarParseMoof failed: %v", err)
		}
		samples, _, err := sidecarBuildSamplePlan(moofParsed)
		if err != nil {
			t.Fatalf("sidecarBuildSamplePlan failed: %v", err)
		}
		// Use different, known gains to catch mpv applying the track gain in album mode.
		gains := &Loudness{LKFS: -5, AlbumLKFS: -11}
		rebuiltHead, _, err := sidecarBuildMp4Head(synInit, samples, gains)
		if err != nil {
			t.Fatalf("sidecarBuildMp4Head(synthetic) failed: %v", err)
		}
		playable := filepath.Join(t.TempDir(), "playable-alac-rg.m4a")
		if err := os.WriteFile(playable, append(rebuiltHead, mdatBox.Payload...), 0o600); err != nil {
			t.Fatal(err)
		}
		for mode, gain := range map[string]string{"track": "0.281838", "album": "0.562341"} {
			out, err := exec.Command(mpvPath, "--no-config", "--ao=null", "--vo=null", "--replaygain="+mode, "--msg-level=all=v", playable).CombinedOutput()
			if err != nil || !strings.Contains(string(out), "Applying replay-gain: "+gain) {
				t.Errorf("mpv --replaygain=%s expected linear gain %s, got %v\n%s", mode, gain, err, out)
			}
		}
		init, off, err := readInitSegment(bytes.NewReader(rawAlac), 0)
		if err != nil {
			t.Fatal(err)
		}
		addReplayGain(init.Moov, gains)
		var merged bytes.Buffer
		if err := init.Encode(&merged); err != nil {
			t.Fatal(err)
		}
		if bytes.Count(merged.Bytes(), []byte("udta")) != 1 {
			t.Error("expected one shared udta for source metadata and ReplayGain")
		}
		if err := os.WriteFile(playable, append(merged.Bytes(), rawAlac[off:]...), 0o600); err != nil {
			t.Fatal(err)
		}
		if ffprobe, err := exec.LookPath("ffprobe"); err == nil {
			out, err := exec.Command(ffprobe, "-v", "error", "-show_entries", "format_tags", playable).CombinedOutput()
			if err != nil || !bytes.Contains(out, []byte("TAG:title=Keep this title")) ||
				!bytes.Contains(out, []byte("TAG:replaygain_album_gain=-5.00 dB")) ||
				!bytes.Contains(out, []byte("TAG:replaygain_track_gain=-11.00 dB")) {
				t.Errorf("missing original title or gain: %v\n%s", err, out)
			}
		}
	}
}
