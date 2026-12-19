// Package tokenfile ensures the local loopback API token file.
//
// The token is generated once with restrictive permissions, preserved
// across restarts, and never logged by this package. A missing or
// unusable file is (re)created atomically; an existing well-formed token
// is returned unchanged so restarts do not invalidate already-distributed
// local clients.
package tokenfile

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// Ensure returns the token stored at path, creating it atomically when
// missing or malformed.
func Ensure(ctx context.Context, path string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", fmt.Errorf("tokenfile: %w", err)
	}
	if tok, ok := readValid(path); ok {
		return tok, nil
	}
	if err := ctx.Err(); err != nil {
		return "", fmt.Errorf("tokenfile: %w", err)
	}
	candidate, err := newToken()
	if err != nil {
		return "", fmt.Errorf("tokenfile: generate token: %w", err)
	}
	if err := createAtomic(path, []byte(candidate+"\n")); err != nil {
		if errors.Is(err, os.ErrExist) {
			if tok, ok := readValid(path); ok {
				return tok, nil
			}
			return "", fmt.Errorf("tokenfile: existing token file is unusable: %w", os.ErrInvalid)
		}
		return "", fmt.Errorf("tokenfile: create token file: %w", err)
	}
	return candidate, nil
}

func readValid(path string) (string, bool) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", false
	}
	tok := strings.TrimSpace(string(data))
	if len(tok) < 32 {
		return "", false
	}
	for _, r := range tok {
		isHex := ('0' <= r && r <= '9') || ('a' <= r && r <= 'f')
		if !isHex {
			return "", false
		}
	}
	return tok, true
}

func createAtomic(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".token.tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer func() { _ = os.Remove(tmpName) }()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	// A malformed pre-existing file is replaced only after its content
	// was read above; Link refuses to overwrite, so remove-and-retry
	// once when the existing file is the malformed one we just read.
	if err := os.Link(tmpName, path); err != nil {
		if _, ok := readValid(path); ok {
			return os.ErrExist
		}
		if rmErr := os.Remove(path); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			return err
		}
		return os.Link(tmpName, path)
	}
	return nil
}

func newToken() (string, error) {
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}
