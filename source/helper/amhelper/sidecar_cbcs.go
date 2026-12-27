package main

// CBCS (SAMPLE-AES) sample decryptor for the amdl online lossless pipeline.
// Matches Apple Music's observed encryption pattern: 0/0 full-block AES-128-CBC
// per protected subsample region with constant IV and plaintext tail (<16B).

import (
	"crypto/aes"
	"crypto/cipher"
	"errors"
)

type cbcsSubSample struct {
	Clear     int
	Protected int
}

func cbcsDecryptProtected(key, iv, buf []byte) ([]byte, error) {
	if len(key) != 16 || len(iv) != 16 {
		return nil, errors.New("CBCS_INVALID_KEY_OR_IV")
	}
	out := make([]byte, len(buf))
	full := (len(buf) / aes.BlockSize) * aes.BlockSize
	if full == 0 {
		copy(out, buf)
		return out, nil
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	cipher.NewCBCDecrypter(block, iv).CryptBlocks(out[:full], buf[:full])
	if full < len(buf) {
		copy(out[full:], buf[full:])
	}
	return out, nil
}

func cbcsDecryptSample(key, iv, sampleBuf []byte, subSamples []cbcsSubSample) ([]byte, error) {
	if len(sampleBuf) == 0 {
		return []byte{}, nil
	}
	regions := subSamples
	if len(regions) == 0 {
		regions = []cbcsSubSample{{Clear: 0, Protected: len(sampleBuf)}}
	}
	out := make([]byte, len(sampleBuf))
	pos := 0
	for _, ss := range regions {
		if pos >= len(sampleBuf) {
			break
		}
		clearLen := ss.Clear
		if clearLen < 0 {
			clearLen = 0
		}
		if clearLen > len(sampleBuf)-pos {
			clearLen = len(sampleBuf) - pos
		}
		copy(out[pos:pos+clearLen], sampleBuf[pos:pos+clearLen])
		pos += clearLen

		protLen := ss.Protected
		if protLen < 0 {
			protLen = 0
		}
		if protLen > len(sampleBuf)-pos {
			protLen = len(sampleBuf) - pos
		}
		if protLen > 0 {
			dec, err := cbcsDecryptProtected(key, iv, sampleBuf[pos:pos+protLen])
			if err != nil {
				return nil, err
			}
			copy(out[pos:pos+protLen], dec)
			pos += protLen
		}
	}
	if pos < len(sampleBuf) {
		copy(out[pos:], sampleBuf[pos:])
	}
	return out, nil
}
