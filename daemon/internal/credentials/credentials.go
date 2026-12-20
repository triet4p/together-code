// Package credentials owns the daemon's global credential store.
//
// The store lives in the daemon's own home directory
// (~/.together-code/credentials.json, moved by TC_HOME) and holds the
// Supabase URL, the publishable API key, and one scoped access token
// per workspace_id. It is deliberately independent of any workspace
// folder and of the environment of whatever shell happened to launch
// the daemon or its extension: together-code owns its credentials.
//
// On-disk shape:
//
//	{
//	  "supabase_url": "https://<ref>.supabase.co",
//	  "supabase_api_key": "...",
//	  "workspaces": {
//	    "<workspace_id>": {"access_token": "..."}
//	  }
//	}
//
// Writes are atomic with restrictive permissions (owner-only
// directory and file), mirroring the daemon's loopback token file. A
// malformed existing file is always an error naming the file; values
// are never echoed in errors or logs.
package credentials

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// FileName is the credential store file name inside the daemon home.
const FileName = "credentials.json"

// HomeDirName is the daemon global home directory name under the
// operator's home directory.
const HomeDirName = ".together-code"

// WorkspaceCredential holds the per-workspace scoped access token.
type WorkspaceCredential struct {
	AccessToken string `json:"access_token,omitempty"`
}

// File is the on-disk credential store. Every field is optional in
// the file; resolution reports whatever is still missing.
type File struct {
	SupabaseURL    string                         `json:"supabase_url,omitempty"`
	SupabaseAPIKey string                         `json:"supabase_api_key,omitempty"`
	Workspaces     map[string]WorkspaceCredential `json:"workspaces,omitempty"`
}

// ResolveHome returns the daemon home directory: the explicit value
// when non-empty, else the TC_HOME environment value when set, else
// <user home>/.together-code. A relative result is made absolute.
func ResolveHome(explicit string, lookup func(string) (string, bool)) (string, error) {
	if lookup == nil {
		lookup = os.LookupEnv
	}
	home := strings.TrimSpace(explicit)
	if home == "" {
		if v, ok := lookup("TC_HOME"); ok {
			home = strings.TrimSpace(v)
		}
	}
	if home == "" {
		userHome, err := os.UserHomeDir()
		if err != nil {
			return "", fmt.Errorf("credentials: determine home directory (set TC_HOME): %w", err)
		}
		home = filepath.Join(userHome, HomeDirName)
	}
	if !filepath.IsAbs(home) {
		abs, err := filepath.Abs(home)
		if err != nil {
			return "", fmt.Errorf("credentials: resolve home directory: %w", err)
		}
		home = abs
	}
	return home, nil
}

// Path returns the credential store path for a daemon home directory.
func Path(home string) string {
	return filepath.Join(home, FileName)
}

// TokenFor returns the scoped access token stored for workspaceID,
// or "" when the workspace has no entry.
func (f File) TokenFor(workspaceID string) string {
	if f.Workspaces == nil {
		return ""
	}
	return f.Workspaces[workspaceID].AccessToken
}

// SetToken records token as the scoped access token for workspaceID,
// creating the workspaces map when needed. Other entries are kept.
func (f *File) SetToken(workspaceID, token string) {
	if f.Workspaces == nil {
		f.Workspaces = make(map[string]WorkspaceCredential)
	}
	entry := f.Workspaces[workspaceID]
	entry.AccessToken = token
	f.Workspaces[workspaceID] = entry
}

// Load reads the credential store at path. A missing file returns
// present=false with no error; malformed content is an error naming
// the file (never containing any stored value).
func Load(path string) (File, bool, error) {
	fh, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return File{}, false, nil
		}
		return File{}, false, fmt.Errorf("credentials: open credentials file %s: %w", path, err)
	}
	defer func() { _ = fh.Close() }()
	var f File
	dec := json.NewDecoder(fh)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&f); err != nil {
		return File{}, false, fmt.Errorf("credentials: parse credentials file %s: %w", path, err)
	}
	var extra any
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		if err == nil {
			err = errors.New("unexpected trailing data")
		}
		return File{}, false, fmt.Errorf("credentials: parse credentials file %s: %w", path, err)
	}
	if f.Workspaces == nil {
		f.Workspaces = make(map[string]WorkspaceCredential)
	}
	return f, true, nil
}

// Save writes the store to path atomically: the parent directory is
// created owner-only (0700), the temp file is owner-only (0600), and
// the rename replaces the destination in one step, so a reader never
// observes a partially written store.
func Save(path string, f File) error {
	data, err := json.MarshalIndent(f, "", "  ")
	if err != nil {
		return fmt.Errorf("credentials: encode credentials file %s: %w", path, err)
	}
	data = append(data, '\n')
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("credentials: create home directory %s: %w", dir, err)
	}
	tmp, err := os.CreateTemp(dir, ".credentials.tmp-*")
	if err != nil {
		return fmt.Errorf("credentials: create temp file in %s: %w", dir, err)
	}
	tmpName := tmp.Name()
	defer func() { _ = os.Remove(tmpName) }()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("credentials: chmod temp file: %w", err)
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("credentials: write temp file: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("credentials: sync temp file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("credentials: close temp file: %w", err)
	}
	if err := os.Rename(tmpName, path); err != nil {
		return fmt.Errorf("credentials: replace credentials file %s: %w", path, err)
	}
	return nil
}
