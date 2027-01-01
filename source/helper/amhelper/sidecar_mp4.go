package main

// Minimal fMP4 parser & progressive MP4 muxer for the amdl online lossless
// sidecar (direct Go port of helper/server/mp4.js, aligned with ISO/IEC 14496-12
// and Apple Music enhanced HLS ALAC streams).

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
)

type sidecarBox struct {
	Type    string
	Payload []byte
	Size    uint64
	Header  int
}

func sidecarWalkBoxes(buf []byte, cb func(b sidecarBox)) {
	off := 0
	for off+8 <= len(buf) {
		size := uint64(binary.BigEndian.Uint32(buf[off : off+4]))
		header := 8
		if size == 1 {
			if off+16 > len(buf) {
				break
			}
			size = binary.BigEndian.Uint64(buf[off+8 : off+16])
			header = 16
		} else if size == 0 {
			size = uint64(len(buf) - off)
		}
		if size < uint64(header) || size > uint64(len(buf)-off) {
			break
		}
		end := off + int(size)
		cb(sidecarBox{
			Type:    string(buf[off+4 : off+8]),
			Payload: buf[off+header : end],
			Size:    size,
			Header:  header,
		})
		off = end
	}
}

func sidecarFindBox(buf []byte, boxType string) (sidecarBox, bool) {
	var found sidecarBox
	ok := false
	sidecarWalkBoxes(buf, func(b sidecarBox) {
		if !ok && b.Type == boxType {
			found = b
			ok = true
		}
	})
	return found, ok
}

type sidecarTenc struct {
	Version         uint8
	IsProtected     uint8
	PerSampleIVSize uint8
	CryptByteBlock  uint8
	SkipByteBlock   uint8
	DefaultKID      []byte
	ConstantIV      []byte
}

type sidecarSinf struct {
	Frma       string
	SchemeType string
	Tenc       *sidecarTenc
}

type sidecarInitInfo struct {
	Ftyp            []byte
	Codec           string
	EntryType       string
	SampleEntry     []byte
	CodecConfigs    map[string][]byte
	Sinf            *sidecarSinf
	TrackID         uint32
	Timescale       uint32
	Channels        uint16
	SampleRate      uint32
	BitsPerSample   uint16
	AlacFrameLength uint32
	AlacBitDepth    uint8
}

func sidecarParseTenc(p []byte) *sidecarTenc {
	if len(p) < 24 {
		return nil
	}
	version := p[0]
	off := 4
	off++ // reserved
	var cryptBlock, skipBlock uint8
	if version == 0 {
		off++ // reserved
	} else {
		infoByte := p[off]
		cryptBlock = infoByte >> 4
		skipBlock = infoByte & 0x0f
		off++
	}
	isProtected := p[off]
	off++
	perSampleIVSize := p[off]
	off++
	if off+16 > len(p) {
		return nil
	}
	kid := append([]byte(nil), p[off:off+16]...)
	off += 16
	var constantIV []byte
	if isProtected == 1 && perSampleIVSize == 0 && off < len(p) {
		ivSize := int(p[off])
		off++
		if ivSize > 0 && off+ivSize <= len(p) {
			constantIV = append([]byte(nil), p[off:off+ivSize]...)
		}
	}
	return &sidecarTenc{
		Version:         version,
		IsProtected:     isProtected,
		PerSampleIVSize: perSampleIVSize,
		CryptByteBlock:  cryptBlock,
		SkipByteBlock:   skipBlock,
		DefaultKID:      kid,
		ConstantIV:      constantIV,
	}
}

func sidecarParseSinf(payload []byte) *sidecarSinf {
	res := &sidecarSinf{}
	sidecarWalkBoxes(payload, func(b sidecarBox) {
		switch b.Type {
		case "frma":
			res.Frma = string(b.Payload)
		case "schm":
			if len(b.Payload) >= 8 {
				res.SchemeType = string(b.Payload[4:8])
			}
		case "schi":
			if tenc, ok := sidecarFindBox(b.Payload, "tenc"); ok {
				res.Tenc = sidecarParseTenc(tenc.Payload)
			}
		}
	})
	return res
}

func sidecarExtractCodecConfig(sampleEntry []byte) map[string][]byte {
	configs := map[string][]byte{}
	off := 36
	for off+8 <= len(sampleEntry) {
		size := int(binary.BigEndian.Uint32(sampleEntry[off : off+4]))
		typ := string(sampleEntry[off+4 : off+8])
		if size < 8 || off+size > len(sampleEntry) {
			break
		}
		if typ == "alac" || typ == "esds" {
			configs[typ] = append([]byte(nil), sampleEntry[off:off+size]...)
		}
		off += size
	}
	return configs
}

func sidecarParseInit(initBuf []byte) (*sidecarInitInfo, error) {
	ftypBox, ok := sidecarFindBox(initBuf, "ftyp")
	if !ok {
		return nil, errors.New("MP4_BAD_INIT")
	}
	moovBox, ok := sidecarFindBox(initBuf, "moov")
	if !ok {
		return nil, errors.New("MP4_BAD_INIT")
	}
	trak, ok := sidecarFindBox(moovBox.Payload, "trak")
	if !ok {
		return nil, errors.New("MP4_NO_TRAK")
	}
	mdia, ok := sidecarFindBox(trak.Payload, "mdia")
	if !ok {
		return nil, errors.New("MP4_NO_MDIA")
	}
	minf, ok := sidecarFindBox(mdia.Payload, "minf")
	if !ok {
		return nil, errors.New("MP4_NO_MINF")
	}
	stbl, ok := sidecarFindBox(minf.Payload, "stbl")
	if !ok {
		return nil, errors.New("MP4_NO_STBL")
	}
	stsd, ok := sidecarFindBox(stbl.Payload, "stsd")
	if !ok || len(stsd.Payload) < 16 {
		return nil, errors.New("MP4_NO_STSD")
	}
	entryCount := binary.BigEndian.Uint32(stsd.Payload[4:8])
	if entryCount < 1 {
		return nil, errors.New("MP4_NO_SAMPLE_ENTRY")
	}
	entrySize := int(binary.BigEndian.Uint32(stsd.Payload[8:12]))
	if entrySize < 36 || 8+entrySize > len(stsd.Payload) {
		return nil, errors.New("MP4_BAD_SAMPLE_ENTRY")
	}
	entryType := string(stsd.Payload[12:16])
	sampleEntry := append([]byte(nil), stsd.Payload[8:8+entrySize]...)

	codec := "unknown"
	switch entryType {
	case "alac":
		codec = "alac"
	case "mp4a":
		codec = "aac"
	}
	var sinf *sidecarSinf
	if entryType == "enca" {
		if sinfBox, found := sidecarFindBox(sampleEntry[36:], "sinf"); found {
			sinf = sidecarParseSinf(sinfBox.Payload)
			switch sinf.Frma {
			case "alac":
				codec = "alac"
			case "mp4a":
				codec = "aac"
			}
		}
	}

	var trackID uint32
	if tkhd, ok := sidecarFindBox(trak.Payload, "tkhd"); ok {
		if len(tkhd.Payload) >= 24 && tkhd.Payload[0] == 1 {
			trackID = binary.BigEndian.Uint32(tkhd.Payload[20:24])
		} else if len(tkhd.Payload) >= 16 && tkhd.Payload[0] == 0 {
			trackID = binary.BigEndian.Uint32(tkhd.Payload[12:16])
		}
	}

	var timescale uint32
	if mdhd, ok := sidecarFindBox(mdia.Payload, "mdhd"); ok && len(mdhd.Payload) >= 16 {
		if mdhd.Payload[0] == 1 {
			if len(mdhd.Payload) >= 24 {
				timescale = binary.BigEndian.Uint32(mdhd.Payload[20:24])
			}
		} else {
			timescale = binary.BigEndian.Uint32(mdhd.Payload[12:16])
		}
	}

	var channels uint16
	var bitsPerSample uint16 = 16
	var sampleRate uint32
	if len(sampleEntry) >= 36 {
		channels = binary.BigEndian.Uint16(sampleEntry[24:26])
		bitsPerSample = binary.BigEndian.Uint16(sampleEntry[26:28])
		sampleRate = uint32((uint64(binary.BigEndian.Uint32(sampleEntry[32:36])) + 32768) / 65536)
	}

	ftypFull := make([]byte, 8+len(ftypBox.Payload))
	binary.BigEndian.PutUint32(ftypFull[0:4], uint32(len(ftypFull)))
	copy(ftypFull[4:8], "ftyp")
	copy(ftypFull[8:], ftypBox.Payload)

	configs := sidecarExtractCodecConfig(sampleEntry)
	var alacFrameLength uint32
	var alacBitDepth uint8
	if box := configs["alac"]; len(box) >= 16 {
		alacFrameLength = binary.BigEndian.Uint32(box[12:16])
		if len(box) >= 18 {
			alacBitDepth = box[17]
		}
	}

	return &sidecarInitInfo{
		Ftyp:            ftypFull,
		Codec:           codec,
		EntryType:       entryType,
		SampleEntry:     sampleEntry,
		CodecConfigs:    configs,
		Sinf:            sinf,
		TrackID:         trackID,
		Timescale:       timescale,
		Channels:        channels,
		SampleRate:      sampleRate,
		BitsPerSample:   bitsPerSample,
		AlacFrameLength: alacFrameLength,
		AlacBitDepth:    alacBitDepth,
	}, nil
}

type sidecarTrunEntry struct {
	Duration uint32
	Size     uint32
	Flags    uint32
	CTO      int32
}

type sidecarTrun struct {
	Flags            uint32
	SampleCount      uint32
	DataOffset       int32
	FirstSampleFlags uint32
	Entries          []sidecarTrunEntry
}

type sidecarSenc struct {
	Flags       uint32
	SampleCount uint32
	SubSamples  [][]cbcsSubSample
}

type sidecarMoof struct {
	TrackID               uint32
	BaseDataOffset        uint64
	BaseMediaDecodeTime   uint64
	DefaultSampleDuration uint32
	DefaultSampleSize     uint32
	DefaultSampleFlags    uint32
	Truns                 []sidecarTrun
	Senc                  *sidecarSenc
}

type sidecarSample struct {
	Size       int
	Duration   uint32
	Offset     int
	SubSamples []cbcsSubSample
}

var piffSencUUID = [16]byte{
	0xa2, 0x39, 0x4f, 0x52, 0x5a, 0x9b, 0x4f, 0x14,
	0xa2, 0x44, 0x6c, 0x42, 0x7c, 0x64, 0x8d, 0xf4,
}

const (
	maxSidecarSamples   = 1 << 20
	maxSidecarFragBytes = 256 << 20
)

func sidecarReadTrun(payload []byte) (sidecarTrun, error) {
	if len(payload) < 8 {
		return sidecarTrun{}, errors.New("MP4_BAD_TRUN")
	}
	flags := binary.BigEndian.Uint32(payload[0:4])
	count := binary.BigEndian.Uint32(payload[4:8])
	off := 8
	dataOffset := int32(-1)
	var firstFlags uint32
	if flags&0x000001 != 0 {
		if off+4 > len(payload) {
			return sidecarTrun{}, errors.New("MP4_BAD_TRUN")
		}
		dataOffset = int32(binary.BigEndian.Uint32(payload[off : off+4]))
		off += 4
	}
	if flags&0x000004 != 0 {
		if off+4 > len(payload) {
			return sidecarTrun{}, errors.New("MP4_BAD_TRUN")
		}
		firstFlags = binary.BigEndian.Uint32(payload[off : off+4])
		off += 4
	}
	hasDuration := flags&0x000100 != 0
	hasSize := flags&0x000200 != 0
	hasFlags := flags&0x000400 != 0
	hasCTO := flags&0x000800 != 0

	var entryBytes uint64
	if hasDuration {
		entryBytes += 4
	}
	if hasSize {
		entryBytes += 4
	}
	if hasFlags {
		entryBytes += 4
	}
	if hasCTO {
		entryBytes += 4
	}
	if count > maxSidecarSamples {
		return sidecarTrun{}, errors.New("MP4_BAD_TRUN")
	}
	if entryBytes > 0 && uint64(count)*entryBytes > uint64(len(payload)-off) {
		return sidecarTrun{}, errors.New("MP4_BAD_TRUN")
	}

	initCap := int(count)
	if initCap > 4096 {
		initCap = 4096
	}
	entries := make([]sidecarTrunEntry, 0, initCap)
	for i := uint32(0); i < count; i++ {
		var e sidecarTrunEntry
		if hasDuration {
			if off+4 > len(payload) {
				return sidecarTrun{}, errors.New("MP4_BAD_TRUN")
			}
			e.Duration = binary.BigEndian.Uint32(payload[off : off+4])
			off += 4
		}
		if hasSize {
			if off+4 > len(payload) {
				return sidecarTrun{}, errors.New("MP4_BAD_TRUN")
			}
			e.Size = binary.BigEndian.Uint32(payload[off : off+4])
			off += 4
		}
		if hasFlags {
			if off+4 > len(payload) {
				return sidecarTrun{}, errors.New("MP4_BAD_TRUN")
			}
			e.Flags = binary.BigEndian.Uint32(payload[off : off+4])
			off += 4
		}
		if hasCTO {
			if off+4 > len(payload) {
				return sidecarTrun{}, errors.New("MP4_BAD_TRUN")
			}
			e.CTO = int32(binary.BigEndian.Uint32(payload[off : off+4]))
			off += 4
		}
		entries = append(entries, e)
	}
	return sidecarTrun{
		Flags:            flags,
		SampleCount:      count,
		DataOffset:       dataOffset,
		FirstSampleFlags: firstFlags,
		Entries:          entries,
	}, nil
}

func sidecarParseSenc(payload []byte) *sidecarSenc {
	if len(payload) < 8 {
		return nil
	}
	flags := binary.BigEndian.Uint32(payload[0:4])
	count := binary.BigEndian.Uint32(payload[4:8])
	if count > maxSidecarSamples {
		return nil
	}
	if flags&0x000002 != 0 && uint64(count)*2 > uint64(len(payload)-8) {
		return nil
	}
	initCap := int(count)
	if initCap > 4096 {
		initCap = 4096
	}
	subSamples := make([][]cbcsSubSample, 0, initCap)
	off := 8
	for i := uint32(0); i < count; i++ {
		if flags&0x000002 != 0 {
			if off+2 > len(payload) {
				break
			}
			n := int(binary.BigEndian.Uint16(payload[off : off+2]))
			off += 2
			if uint64(n)*6 > uint64(len(payload)-off) {
				return nil
			}
			pCap := n
			if pCap > 256 {
				pCap = 256
			}
			patterns := make([]cbcsSubSample, 0, pCap)
			for j := 0; j < n && off+6 <= len(payload); j++ {
				patterns = append(patterns, cbcsSubSample{
					Clear:     int(binary.BigEndian.Uint16(payload[off : off+2])),
					Protected: int(binary.BigEndian.Uint32(payload[off+2 : off+6])),
				})
				off += 6
			}
			subSamples = append(subSamples, patterns)
		} else {
			subSamples = append(subSamples, nil)
		}
	}
	return &sidecarSenc{
		Flags:       flags,
		SampleCount: count,
		SubSamples:  subSamples,
	}
}

func sidecarParseMoof(moofBuf []byte) (*sidecarMoof, error) {
	body := moofBuf
	if moof, ok := sidecarFindBox(moofBuf, "moof"); ok {
		body = moof.Payload
	}
	traf, ok := sidecarFindBox(body, "traf")
	if !ok {
		return nil, errors.New("MP4_NO_TRAF")
	}
	tfhd, ok := sidecarFindBox(traf.Payload, "tfhd")
	if !ok || len(tfhd.Payload) < 8 {
		return nil, errors.New("MP4_NO_TFHD")
	}
	tfhdFlags := binary.BigEndian.Uint32(tfhd.Payload[0:4])
	trackID := binary.BigEndian.Uint32(tfhd.Payload[4:8])
	off := 8
	var baseDataOffset uint64
	if tfhdFlags&0x000001 != 0 && off+8 <= len(tfhd.Payload) {
		baseDataOffset = binary.BigEndian.Uint64(tfhd.Payload[off : off+8])
		off += 8
	}
	if tfhdFlags&0x000002 != 0 && off+4 <= len(tfhd.Payload) {
		off += 4 // sample-description-index
	}
	var defaultDur, defaultSize, defaultFlags uint32
	if tfhdFlags&0x000008 != 0 && off+4 <= len(tfhd.Payload) {
		defaultDur = binary.BigEndian.Uint32(tfhd.Payload[off : off+4])
		off += 4
	}
	if tfhdFlags&0x000010 != 0 && off+4 <= len(tfhd.Payload) {
		defaultSize = binary.BigEndian.Uint32(tfhd.Payload[off : off+4])
		off += 4
	}
	if tfhdFlags&0x000020 != 0 && off+4 <= len(tfhd.Payload) {
		defaultFlags = binary.BigEndian.Uint32(tfhd.Payload[off : off+4])
		off += 4
	}

	var baseMediaDecodeTime uint64
	if tfdt, ok := sidecarFindBox(traf.Payload, "tfdt"); ok && len(tfdt.Payload) >= 8 {
		if tfdt.Payload[0] == 1 && len(tfdt.Payload) >= 12 {
			baseMediaDecodeTime = binary.BigEndian.Uint64(tfdt.Payload[4:12])
		} else {
			baseMediaDecodeTime = uint64(binary.BigEndian.Uint32(tfdt.Payload[4:8]))
		}
	}

	var truns []sidecarTrun
	var trunErr error
	sidecarWalkBoxes(traf.Payload, func(b sidecarBox) {
		if b.Type == "trun" && trunErr == nil {
			tr, err := sidecarReadTrun(b.Payload)
			if err != nil {
				trunErr = err
				return
			}
			truns = append(truns, tr)
		}
	})
	if trunErr != nil {
		return nil, trunErr
	}

	var senc *sidecarSenc
	if sb, ok := sidecarFindBox(traf.Payload, "senc"); ok {
		senc = sidecarParseSenc(sb.Payload)
	} else {
		sidecarWalkBoxes(traf.Payload, func(b sidecarBox) {
			if senc == nil && b.Type == "uuid" && len(b.Payload) >= 16 && bytes.Equal(b.Payload[:16], piffSencUUID[:]) {
				senc = sidecarParseSenc(b.Payload[16:])
			}
		})
	}

	return &sidecarMoof{
		TrackID:               trackID,
		BaseDataOffset:        baseDataOffset,
		BaseMediaDecodeTime:   baseMediaDecodeTime,
		DefaultSampleDuration: defaultDur,
		DefaultSampleSize:     defaultSize,
		DefaultSampleFlags:    defaultFlags,
		Truns:                 truns,
		Senc:                  senc,
	}, nil
}

func sidecarBuildSamplePlan(moof *sidecarMoof) ([]sidecarSample, int, error) {
	var totalCount uint64
	for _, tr := range moof.Truns {
		totalCount += uint64(tr.SampleCount)
		if totalCount > maxSidecarSamples {
			return nil, 0, errors.New("MP4_TOO_MANY_SAMPLES")
		}
	}
	samples := make([]sidecarSample, 0, int(totalCount))
	var offset uint64
	for _, tr := range moof.Truns {
		for i := 0; i < int(tr.SampleCount); i++ {
			var e sidecarTrunEntry
			if i < len(tr.Entries) {
				e = tr.Entries[i]
			}
			sz := e.Size
			if sz == 0 {
				sz = moof.DefaultSampleSize
			}
			dur := e.Duration
			if dur == 0 {
				dur = moof.DefaultSampleDuration
			}
			if uint64(sz) > maxSidecarFragBytes || offset+uint64(sz) > maxSidecarFragBytes {
				return nil, 0, errors.New("MP4_FRAG_TOO_LARGE")
			}
			samples = append(samples, sidecarSample{
				Size:     int(sz),
				Duration: dur,
				Offset:   int(offset),
			})
			offset += uint64(sz)
		}
	}
	if moof.Senc != nil && len(moof.Senc.SubSamples) == len(samples) {
		for i := range samples {
			samples[i].SubSamples = moof.Senc.SubSamples[i]
		}
	}
	return samples, int(offset), nil
}

func mp4MakeBox(boxType string, payloads ...[]byte) []byte {
	bodyLen := 0
	for _, p := range payloads {
		bodyLen += len(p)
	}
	out := make([]byte, 8+bodyLen)
	binary.BigEndian.PutUint32(out[0:4], uint32(len(out)))
	copy(out[4:8], boxType)
	pos := 8
	for _, p := range payloads {
		copy(out[pos:], p)
		pos += len(p)
	}
	return out
}

func mp4MakeFullBox(boxType string, version uint8, flags uint32, payloads ...[]byte) []byte {
	bodyLen := 0
	for _, p := range payloads {
		bodyLen += len(p)
	}
	out := make([]byte, 12+bodyLen)
	binary.BigEndian.PutUint32(out[0:4], uint32(len(out)))
	copy(out[4:8], boxType)
	out[8] = version
	out[9] = byte((flags >> 16) & 0xff)
	out[10] = byte((flags >> 8) & 0xff)
	out[11] = byte(flags & 0xff)
	pos := 12
	for _, p := range payloads {
		copy(out[pos:], p)
		pos += len(p)
	}
	return out
}

func mp4U16(v uint16) []byte {
	var b [2]byte
	binary.BigEndian.PutUint16(b[:], v)
	return b[:]
}

func mp4U32(v uint32) []byte {
	var b [4]byte
	binary.BigEndian.PutUint32(b[:], v)
	return b[:]
}

func sidecarBuildSampleEntry(info *sidecarInitInfo) ([]byte, error) {
	if len(info.SampleEntry) < 36 {
		return nil, errors.New("MP4_BAD_SAMPLE_ENTRY")
	}
	base := info.SampleEntry[8:36]
	if info.Codec == "aac" {
		esds := info.CodecConfigs["esds"]
		if len(esds) == 0 {
			return nil, errors.New("MP4_NO_ESDS")
		}
		return mp4MakeBox("mp4a", base, esds), nil
	}
	cookie := info.CodecConfigs["alac"]
	if len(cookie) == 0 {
		return nil, errors.New("MP4_NO_ALAC_COOKIE")
	}
	return mp4MakeBox("alac", base, cookie), nil
}

func sidecarBuildMoov(info *sidecarInitInfo, samples []sidecarSample, mdatPayloadOffset uint64, loudness *Loudness) ([]byte, error) {
	timescale := info.Timescale
	if timescale == 0 {
		timescale = info.SampleRate
	}
	if timescale == 0 {
		timescale = 44100
	}
	var totalDuration uint64
	for _, s := range samples {
		totalDuration += uint64(s.Duration)
	}
	dur32 := uint32(totalDuration)
	if totalDuration > 0xffffffff {
		dur32 = 0xffffffff
	}

	sampleEntry, err := sidecarBuildSampleEntry(info)
	if err != nil {
		return nil, err
	}
	stsd := mp4MakeFullBox("stsd", 0, 0, mp4U32(1), sampleEntry)

	type sttsRun struct {
		count uint32
		delta uint32
	}
	var sttsRuns []sttsRun
	for _, smp := range samples {
		if n := len(sttsRuns); n > 0 && sttsRuns[n-1].delta == smp.Duration {
			sttsRuns[n-1].count++
		} else {
			sttsRuns = append(sttsRuns, sttsRun{count: 1, delta: smp.Duration})
		}
	}
	sttsBuf := make([]byte, len(sttsRuns)*8)
	for i, run := range sttsRuns {
		binary.BigEndian.PutUint32(sttsBuf[i*8:i*8+4], run.count)
		binary.BigEndian.PutUint32(sttsBuf[i*8+4:i*8+8], run.delta)
	}
	stts := mp4MakeFullBox("stts", 0, 0, mp4U32(uint32(len(sttsRuns))), sttsBuf)
	stsc := mp4MakeFullBox("stsc", 0, 0, mp4U32(1), mp4U32(1), mp4U32(uint32(len(samples))), mp4U32(1))

	stszSizes := make([]byte, len(samples)*4)
	for i, smp := range samples {
		binary.BigEndian.PutUint32(stszSizes[i*4:i*4+4], uint32(smp.Size))
	}
	stsz := mp4MakeFullBox("stsz", 0, 0, mp4U32(0), mp4U32(uint32(len(samples))), stszSizes)
	stco := mp4MakeFullBox("stco", 0, 0, mp4U32(1), mp4U32(uint32(mdatPayloadOffset)))
	stbl := mp4MakeBox("stbl", stsd, stts, stsc, stsz, stco)

	dref := mp4MakeFullBox("dref", 0, 0, mp4U32(1), mp4MakeFullBox("url ", 0, 1))
	dinf := mp4MakeBox("dinf", dref)
	smhd := mp4MakeFullBox("smhd", 0, 0, mp4U16(0), mp4U16(0))
	minf := mp4MakeBox("minf", smhd, dinf, stbl)

	mdhd := mp4MakeFullBox("mdhd", 0, 0,
		mp4U32(0), mp4U32(0), mp4U32(timescale), mp4U32(dur32),
		mp4U16(0x55c4), mp4U16(0),
	)
	hdlr := mp4MakeFullBox("hdlr", 0, 0, mp4U32(0), []byte("soun"), make([]byte, 12), []byte{0})
	mdia := mp4MakeBox("mdia", mdhd, hdlr, minf)

	trackID := info.TrackID
	if trackID == 0 {
		trackID = 1
	}
	tkhd := mp4MakeFullBox("tkhd", 0, 7,
		mp4U32(0), mp4U32(0), mp4U32(trackID), mp4U32(0), mp4U32(dur32),
		make([]byte, 8), mp4U16(0), mp4U16(0), mp4U16(0x0100), mp4U16(0),
		make([]byte, 36), mp4U32(0), mp4U32(0),
	)
	trak := mp4MakeBox("trak", tkhd, mdia)

	nextTrackID := trackID + 1
	if nextTrackID < 2 {
		nextTrackID = 2
	}
	mvhd := mp4MakeFullBox("mvhd", 0, 0,
		mp4U32(0), mp4U32(0), mp4U32(timescale), mp4U32(dur32),
		mp4U32(0x00010000), mp4U16(0x0100), mp4U16(0),
		make([]byte, 8), make([]byte, 36), make([]byte, 24), mp4U32(nextTrackID),
	)
	if udta := buildReplayGainUdta(loudness); len(udta) > 0 {
		return mp4MakeBox("moov", mvhd, trak, udta), nil
	}
	return mp4MakeBox("moov", mvhd, trak), nil
}

func sidecarBuildMp4Head(info *sidecarInitInfo, samples []sidecarSample, loudness *Loudness) ([]byte, uint64, error) {
	ftyp := info.Ftyp
	moovPass1, err := sidecarBuildMoov(info, samples, 0, loudness)
	if err != nil {
		return nil, 0, err
	}
	var totalPayload uint64
	for _, s := range samples {
		totalPayload += uint64(s.Size)
	}
	useLarge := totalPayload > 0xfffffff0
	mdatHeaderLen := uint64(8)
	if useLarge {
		mdatHeaderLen = 16
	}
	mdatPayloadOffset := uint64(len(ftyp)) + uint64(len(moovPass1)) + mdatHeaderLen
	moovFinal, err := sidecarBuildMoov(info, samples, mdatPayloadOffset, loudness)
	if err != nil {
		return nil, 0, err
	}
	mdatHead := make([]byte, mdatHeaderLen)
	if useLarge {
		binary.BigEndian.PutUint32(mdatHead[0:4], 1)
		copy(mdatHead[4:8], "mdat")
		binary.BigEndian.PutUint64(mdatHead[8:16], totalPayload+16)
	} else {
		binary.BigEndian.PutUint32(mdatHead[0:4], uint32(totalPayload+8))
		copy(mdatHead[4:8], "mdat")
	}
	var buf bytes.Buffer
	buf.Grow(len(ftyp) + len(moovFinal) + len(mdatHead))
	buf.Write(ftyp)
	buf.Write(moovFinal)
	buf.Write(mdatHead)
	return buf.Bytes(), mdatPayloadOffset, nil
}

func sidecarMdatHeaderSize(buf []byte) (int, error) {
	if len(buf) < 8 {
		return 0, errors.New("BAD_MDAT")
	}
	size := binary.BigEndian.Uint32(buf[0:4])
	typ := string(buf[4:8])
	if typ != "mdat" {
		return 0, fmt.Errorf("EXPECT_MDAT_GOT_%s", typ)
	}
	if size == 1 {
		return 16, nil
	}
	return 8, nil
}
