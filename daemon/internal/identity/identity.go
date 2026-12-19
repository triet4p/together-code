// Package identity resolves the stable per-workspace identifier.
//
// The identifier is generated once into a local, gitignored file inside the
// workspace state directory (per folder and per machine). Creation is
// atomic under concurrency: writers write a complete temporary file and
// hard-link it into place, so the visible file is never partially written
// and racing callers adopt the single winner's value. A corrupt existing
// file is an error and is never silently regenerated, because silently
// minting a new identifier would split one workspace into two identities.
package identity

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const fileName = "workspace-id"

// ErrCorrupt marks an existing identity file that cannot be trusted.
var ErrCorrupt = errors.New("workspace identity file is corrupt")

// FilePath returns the identity file path for a state directory.
func FilePath(stateDir string) string {
	return filepath.Join(stateDir, fileName)
}

// Ensure returns the stable workspace identifier stored in stateDir,
// creating it atomically on first use.
func Ensure(ctx context.Context, stateDir string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", fmt.Errorf("identity: %w", err)
	}
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return "", fmt.Errorf("identity: create state directory: %w", err)
	}
	path := FilePath(stateDir)
	if id, ok, err := readValid(path); err != nil {
		return "", err
	} else if ok {
		return id, nil
	}
	if err := ctx.Err(); err != nil {
		return "", fmt.Errorf("identity: %w", err)
	}
	candidate, err := newID()
	if err != nil {
		return "", fmt.Errorf("identity: generate identifier: %w", err)
	}
	if err := createAtomic(path, []byte(candidate+"\n")); err != nil {
		if errors.Is(err, os.ErrExist) {
			// Lost the race: adopt the winner's complete file.
			return readAfterRace(path)
		}
		return "", fmt.Errorf("identity: create identifier file: %w", err)
	}
	return candidate, nil
}

func readAfterRace(path string) (string, error) {
	id, ok, err := readValid(path)
	if err != nil {
		return "", err
	}
	if !ok {
		return "", fmt.Errorf("identity: %s: %w", path, ErrCorrupt)
	}
	return id, nil
}

func readValid(path string) (string, bool, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", false, nil
	}
	if err != nil {
		return "", false, fmt.Errorf("identity: read identifier file: %w", err)
	}
	id := strings.TrimSpace(string(data))
	if !Valid(id) {
		return "", false, fmt.Errorf("identity: %s: %w", path, ErrCorrupt)
	}
	return id, true, nil
}

// createAtomic writes data to a temporary file in the same directory and
// hard-links it to path. The link fails with fs.ErrExist when another
// caller already created path, so the destination is never overwritten and
// never observed partially written.
func createAtomic(path string, data []byte) error {
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".workspace-id.tmp-*")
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
	if err := os.Link(tmpName, path); err != nil {
		return err
	}
	return nil
}

// Valid reports whether s is a canonical hyphenated UUID string.
func Valid(s string) bool {
	if len(s) != 36 {
		return false
	}
	for i, r := range s {
		switch i {
		case 8, 13, 18, 23:
			if r != '-' {
				return false
			}
		default:
			if !isHex(byte(r)) {
				return false
			}
		}
	}
	return true
}

func isHex(b byte) bool {
	return ('0' <= b && b <= '9') || ('a' <= b && b <= 'f') || ('A' <= b && b <= 'F')
}

func newID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16]), nil
}
