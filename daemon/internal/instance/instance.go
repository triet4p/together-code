// Package instance enforces a single live daemon per workspace.
//
// Ownership is an atomic mkdir lock directory holding an owner metadata
// file (pid, workspace id, listen address, start time, and a random
// ownership token). Acquiring the directory is the atomic claim; the
// acquirer then re-reads the metadata to re-check that it still owns the
// lock before the caller serves traffic. A contender never steals a lock
// whose owner is live — liveness is decided by the owner's health
// endpoint or pid, plus a freshness grace period for an owner that is
// still starting. Only a lock that is past the stale horizon, unreachable,
// and without a live pid may be broken, after which the atomic mkdir is
// retried. Release re-checks the ownership token and never removes a
// lock owned by another token.
package instance

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

// ErrAlreadyRunning reports that another live instance owns the workspace.
var ErrAlreadyRunning = errors.New("another daemon instance is already running for this workspace")

const (
	ownerFileName = "owner.json"
	// DefaultStaleAfter is how old a lock must be, with no live owner,
	// before it may be broken.
	DefaultStaleAfter = 30 * time.Second
	// DefaultWaitTimeout bounds how long a contender waits for a
	// still-starting owner to publish metadata or health.
	DefaultWaitTimeout = 5 * time.Second
)

// Owner is the persisted lock metadata.
type Owner struct {
	PID         int    `json:"pid"`
	WorkspaceID string `json:"workspace_id"`
	ListenAddr  string `json:"listen_addr"`
	StartedAt   string `json:"started_at"`
	Token       string `json:"lock_token"`
}

// Options tunes Acquire. Nil hooks use production defaults.
type Options struct {
	PID         int
	WorkspaceID string
	ListenAddr  string
	// StaleAfter overrides DefaultStaleAfter when positive.
	StaleAfter time.Duration
	// WaitTimeout overrides DefaultWaitTimeout when positive.
	WaitTimeout time.Duration
	// Now overrides the clock when non-nil (tests).
	Now func() time.Time
	// PIDAlive reports pid liveness; nil uses the platform check.
	PIDAlive func(pid int) bool
	// ProbeHealth reports whether the recorded owner answers health;
	// nil uses an HTTP probe of the listen address.
	ProbeHealth func(ctx context.Context, owner Owner) bool
	// PollInterval overrides the contender poll cadence when positive.
	PollInterval time.Duration
}

// Lock is a held single-instance lock.
type Lock struct {
	dir   string
	owner Owner
}

func (l *Lock) Dir() string   { return l.dir }
func (l *Lock) Owner() Owner  { return l.owner }
func (l *Lock) PID() int      { return l.owner.PID }
func (l *Lock) Token() string { return l.owner.Token }

// Acquire claims the lock at dir, or returns an error wrapping
// ErrAlreadyRunning when a live owner holds it.
func Acquire(ctx context.Context, dir string, opts Options) (*Lock, error) {
	if err := ctx.Err(); err != nil {
		return nil, fmt.Errorf("instance: %w", err)
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	pidAlive := opts.PIDAlive
	if pidAlive == nil {
		pidAlive = pidAliveDefault
	}
	probe := opts.ProbeHealth
	if probe == nil {
		probe = probeHealthDefault
	}
	staleAfter := opts.StaleAfter
	if staleAfter <= 0 {
		staleAfter = DefaultStaleAfter
	}
	waitTimeout := opts.WaitTimeout
	if waitTimeout <= 0 {
		waitTimeout = DefaultWaitTimeout
	}
	poll := opts.PollInterval
	if poll <= 0 {
		poll = 100 * time.Millisecond
	}
	pid := opts.PID
	if pid <= 0 {
		pid = os.Getpid()
	}
	if err := os.MkdirAll(filepath.Dir(dir), 0o700); err != nil {
		return nil, fmt.Errorf("instance: create lock parent directory: %w", err)
	}

	deadline := nowFn().Add(waitTimeout)
	for {
		if err := ctx.Err(); err != nil {
			return nil, fmt.Errorf("instance: %w", err)
		}
		err := os.Mkdir(dir, 0o700)
		if err == nil {
			lock, aerr := claim(dir, pid, opts.WorkspaceID, opts.ListenAddr, nowFn)
			if aerr != nil {
				// Claimed the directory but failed to publish or
				// re-check ownership: back out by removing only
				// the directory we just created when it still
				// carries no foreign token.
				_, _ = removeIfTokenMatches(dir, "")
				return nil, aerr
			}
			return lock, nil
		}
		if !errors.Is(err, os.ErrExist) {
			return nil, fmt.Errorf("instance: create lock directory: %w", err)
		}
		// Contender path: inspect the existing owner.
		owner, startedAt, hasOwner, dirAge := inspect(dir, nowFn)
		live := false
		if hasOwner {
			if probe(ctx, owner) {
				live = true
			} else if owner.PID > 0 && pidAlive(owner.PID) && dirAge <= staleAfter {
				// A live pid inside the freshness horizon is
				// treated as starting/live, never stolen. Past
				// the horizon an unreachable pid alone does
				// not block breaking a stale lock.
				live = true
			}
		}
		if live {
			return nil, fmt.Errorf("instance: workspace already owned by pid %d: %w", owner.PID, ErrAlreadyRunning)
		}
		stale := false
		if hasOwner {
			age := nowFn().Sub(startedAt)
			if startedAt.IsZero() {
				age = dirAge
			}
			stale = age > staleAfter && !probe(ctx, owner)
			if stale && owner.PID > 0 && pidAlive(owner.PID) {
				// Reachable-by-pid but health-dead past the
				// horizon: still not stolen while the pid is
				// alive and health was only just probed dead
				// once. Require pid death for a pid-bearing
				// stale lock unless no pid is recorded.
				stale = false
			}
		} else {
			// No metadata yet: owner may be mid-claim. Only an
			// aged metadata-less directory is stale.
			stale = dirAge > staleAfter
		}
		if stale {
			if err := breakStale(dir); err != nil {
				return nil, err
			}
			continue
		}
		if !nowFn().Before(deadline) {
			return nil, fmt.Errorf("instance: another instance is starting or running: %w", ErrAlreadyRunning)
		}
		select {
		case <-ctx.Done():
			return nil, fmt.Errorf("instance: %w", ctx.Err())
		case <-time.After(poll):
		}
	}
}

func claim(dir string, pid int, workspaceID, listenAddr string, nowFn func() time.Time) (*Lock, error) {
	token, err := newToken()
	if err != nil {
		return nil, fmt.Errorf("instance: generate lock token: %w", err)
	}
	owner := Owner{
		PID:         pid,
		WorkspaceID: workspaceID,
		ListenAddr:  listenAddr,
		StartedAt:   nowFn().UTC().Format(time.RFC3339),
		Token:       token,
	}
	data, err := json.Marshal(owner)
	if err != nil {
		return nil, fmt.Errorf("instance: encode owner metadata: %w", err)
	}
	ownerPath := filepath.Join(dir, ownerFileName)
	if err := os.WriteFile(ownerPath, data, 0o600); err != nil {
		return nil, fmt.Errorf("instance: write owner metadata: %w", err)
	}
	// Ownership re-check: re-read the metadata and confirm our token is
	// the one on disk before trusting the claim.
	current, err := readOwner(dir)
	if err != nil {
		return nil, fmt.Errorf("instance: re-check lock ownership: %w", err)
	}
	if current.Token != token {
		return nil, fmt.Errorf("instance: lock ownership changed during claim: %w", ErrAlreadyRunning)
	}
	return &Lock{dir: dir, owner: owner}, nil
}

// Release removes the lock directory only when it still carries this
// lock's token. Releasing another owner's lock is refused.
func (l *Lock) Release(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return fmt.Errorf("instance: %w", err)
	}
	if l == nil {
		return nil
	}
	removed, err := removeIfTokenMatches(l.dir, l.owner.Token)
	if err != nil {
		return err
	}
	if !removed {
		return fmt.Errorf("instance: refusing to release a lock owned by another token: %w", ErrAlreadyRunning)
	}
	return nil
}

func removeIfTokenMatches(dir, token string) (bool, error) {
	owner, err := readOwner(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			// No metadata: only an empty-token cleanup of a
			// just-created directory we own may remove it.
			if token == "" {
				if rmErr := os.RemoveAll(dir); rmErr != nil {
					return false, fmt.Errorf("instance: remove lock directory: %w", rmErr)
				}
				return true, nil
			}
			return false, nil
		}
		return false, fmt.Errorf("instance: read owner for release: %w", err)
	}
	if owner.Token != token {
		return false, nil
	}
	if err := os.RemoveAll(dir); err != nil {
		return false, fmt.Errorf("instance: remove lock directory: %w", err)
	}
	return true, nil
}

func breakStale(dir string) error {
	if err := os.RemoveAll(dir); err != nil {
		return fmt.Errorf("instance: break stale lock: %w", err)
	}
	return nil
}

func inspect(dir string, nowFn func() time.Time) (owner Owner, startedAt time.Time, hasOwner bool, dirAge time.Duration) {
	now := nowFn()
	if info, err := os.Stat(dir); err == nil {
		dirAge = now.Sub(info.ModTime())
		if dirAge < 0 {
			dirAge = 0
		}
	}
	owner, err := readOwner(dir)
	if err != nil {
		return Owner{}, time.Time{}, false, dirAge
	}
	if t, perr := time.Parse(time.RFC3339, owner.StartedAt); perr == nil {
		startedAt = t
	}
	return owner, startedAt, true, dirAge
}

func readOwner(dir string) (Owner, error) {
	data, err := os.ReadFile(filepath.Join(dir, ownerFileName))
	if err != nil {
		return Owner{}, err
	}
	var owner Owner
	if err := json.Unmarshal(data, &owner); err != nil {
		return Owner{}, fmt.Errorf("instance: parse owner metadata: %w", err)
	}
	return owner, nil
}

func newToken() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

func probeHealthDefault(ctx context.Context, owner Owner) bool {
	if owner.ListenAddr == "" {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer cancel()
	url := "http://" + owner.ListenAddr + "/health"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return false
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return false
	}
	defer func() { _ = resp.Body.Close() }()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<20))
	return resp.StatusCode == http.StatusOK
}
