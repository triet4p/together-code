package fallback

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"togethercode/daemon/internal/postgrest"
)

// Cursor is one table's reconciliation position, the (updated_at, id)
// tuple of the last fully processed row. It is the PostgREST client's
// cursor type: the same value seeds the next changed-rows query and is
// persisted between process restarts.
type Cursor = postgrest.Cursor

type cursorEntry struct {
	UpdatedAt string `json:"updated_at"`
	ID        int64  `json:"id"`
}

type cursorFile struct {
	WorkspaceID string                 `json:"workspace_id"`
	Tables      map[string]cursorEntry `json:"tables"`
}

// loadCursors reads the persisted per-table cursors. A missing file
// yields no cursors (first run: each table scans from its oldest row).
// A file written for another workspace is ignored rather than applied,
// since its positions name a different workspace's rows. A corrupt
// file is an error: guessing a position could skip rows or replay
// history, so the operator must see the failure instead.
func loadCursors(path, workspaceID string) (map[string]Cursor, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return map[string]Cursor{}, nil
		}
		return nil, fmt.Errorf("fallback: read cursor file: %w", err)
	}
	var cf cursorFile
	if err := json.Unmarshal(raw, &cf); err != nil {
		return nil, fmt.Errorf("fallback: decode cursor file: %w", err)
	}
	if strings.TrimSpace(cf.WorkspaceID) != workspaceID {
		return map[string]Cursor{}, nil
	}
	out := make(map[string]Cursor, len(cf.Tables))
	for table, entry := range cf.Tables {
		ts, err := parseTime(entry.UpdatedAt)
		if err != nil {
			return nil, fmt.Errorf("fallback: cursor file table %s: %w", table, err)
		}
		out[table] = Cursor{UpdatedAt: ts, ID: entry.ID}
	}
	return out, nil
}

// saveCursors atomically replaces the cursor file: the new contents go
// to a temporary file in the same directory, are synced, and are then
// renamed over the target, so a crash mid-write leaves either the old
// or the new file, never a torn one.
func saveCursors(path, workspaceID string, cursors map[string]Cursor) error {
	cf := cursorFile{WorkspaceID: workspaceID, Tables: make(map[string]cursorEntry, len(cursors))}
	for table, cur := range cursors {
		cf.Tables[table] = cursorEntry{
			UpdatedAt: cur.UpdatedAt.UTC().Format(time.RFC3339Nano),
			ID:        cur.ID,
		}
	}
	raw, err := json.Marshal(cf)
	if err != nil {
		return fmt.Errorf("fallback: encode cursor file: %w", err)
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return fmt.Errorf("fallback: create cursor dir: %w", err)
	}
	tmp, err := os.CreateTemp(dir, ".fallback-cursor-*.tmp")
	if err != nil {
		return fmt.Errorf("fallback: create cursor temp: %w", err)
	}
	tmpName := tmp.Name()
	defer func() { _ = os.Remove(tmpName) }()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("fallback: chmod cursor temp: %w", err)
	}
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("fallback: write cursor temp: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("fallback: sync cursor temp: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("fallback: close cursor temp: %w", err)
	}
	if err := os.Rename(tmpName, path); err != nil {
		return fmt.Errorf("fallback: replace cursor file: %w", err)
	}
	return nil
}
