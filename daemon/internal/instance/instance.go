// Package instance enforces a single live daemon per workspace.
//
// Ownership is an atomic mkdir lock directory holding an owner metadata
// file (pid, workspace id, listen address, start time, and a random
// ownership token). Acquiring the directory is the atomic claim; the
// acquirer then re-reads the metadata to re-check that it still owns the
// lock before the caller serves traffic. A contender never steals a lock
// whose owner is live — liveness is decided by the owner's health
// endpoint or pid, plus a freshness grace period for an owner that is
// still starting. A lock may be broken ahead of the stale horizon only
// when the recorded pid is confirmed dead on this machine and the lock
// is older than that grace; every other lock is broken only past the
// stale horizon. After a break the atomic mkdir is retried. Release
// re-checks the ownership token and never removes a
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

// errClaimRaced reports that a concurrent break or reclaim displaced
// this claim between the atomic mkdir and the ownership re-check. The
// caller re-enters lock evaluation from scratch instead of failing:
// the directory may be gone (retry the claim), or may now carry a new
// owner (the usual live/stale rules decide). It is never returned to
// callers directly; bounded exhaustion surfaces as ErrAlreadyRunning.
var errClaimRaced = errors.New("lock claim raced with a concurrent break or reclaim")

const (
	ownerFileName = "owner.json"
	// DefaultStaleAfter is how old a lock must be, with no live owner,
	// before it may be broken.
	DefaultStaleAfter = 30 * time.Second
	// DefaultWaitTimeout bounds how long a contender waits for a
	// still-starting owner to publish metadata or health.
	DefaultWaitTimeout = 5 * time.Second
	// DefaultDeadOwnerGrace is how old a lock must be, by its
	// recorded start time, before a confirmed-dead owner pid allows
	// reclaiming it without waiting out DefaultStaleAfter. It keeps
	// well below DefaultWaitTimeout so a replacement claims the lock
	// inside its first Acquire.
	DefaultDeadOwnerGrace = 2 * time.Second
)

// pidState is the outcome of checking a recorded owner pid. Only
// pidDead is a confirmation strong enough to reclaim a lock early;
// pidUnknown covers every check that could not prove the pid is gone,
// including a live pid this process may not inspect.
type pidState int

const (
	pidUnknown pidState = iota
	pidAlive
	pidDead
)

// breakDecision is the contender judgement for one inspected owner.
type breakDecision int

const (
	decideWait breakDecision = iota
	decideLive
	decideBreak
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
	// Used alone, a false result is treated as a confirmed dead pid,
	// matching what existing callers pass.
	PIDAlive func(pid int) bool
	// PIDConfirmedDead reports whether the pid is definitely not
	// running; nil uses the platform check. When set, it governs
	// the confirmed-dead determination: only a true result permits
	// reclaiming a lock ahead of the stale horizon. A false result
	// by itself confirms nothing — the pid may be alive, or the
	// check may simply be inconclusive.
	PIDConfirmedDead func(pid int) bool
	// DeadOwnerGrace overrides DefaultDeadOwnerGrace when positive.
	DeadOwnerGrace time.Duration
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
	pidStateOf := func(ownerPID int) pidState {
		if ownerPID <= 0 {
			return pidUnknown
		}
		if opts.PIDConfirmedDead != nil && opts.PIDConfirmedDead(ownerPID) {
			return pidDead
		}
		if opts.PIDAlive != nil {
			if opts.PIDAlive(ownerPID) {
				return pidAlive
			}
			if opts.PIDConfirmedDead != nil {
				// Neither hook confirmed death nor life: the
				// pid check is inconclusive.
				return pidUnknown
			}
			return pidDead
		}
		if opts.PIDConfirmedDead != nil {
			return pidUnknown
		}
		return pidStateDefault(ownerPID)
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
	deadGrace := opts.DeadOwnerGrace
	if deadGrace <= 0 {
		deadGrace = DefaultDeadOwnerGrace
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
	claimAttempts := 0
	// judge applies the contender rules to one inspected owner. It
	// runs on the first pass and again, on a fresh inspect, inside
	// the break mutex, so a break never acts on a stale evaluation.
	judge := func(owner Owner, startedAt time.Time, dirAge time.Duration) breakDecision {
		if probe(ctx, owner) {
			// A health-answering owner is live whatever its
			// recorded pid looks like; never steal its lock.
			return decideLive
		}
		age := dirAge
		if !startedAt.IsZero() {
			age = nowFn().Sub(startedAt)
			if age < 0 {
				age = 0
			}
		}
		state := pidUnknown
		if owner.PID > 0 {
			state = pidStateOf(owner.PID)
		}
		if state == pidDead && age >= deadGrace {
			// Confirmed-dead owner past the grace handed to
			// a just-started owner: reclaimable ahead of
			// the stale horizon.
			return decideBreak
		}
		if state == pidAlive && dirAge <= staleAfter {
			// A live pid inside the freshness horizon is
			// treated as starting/live, never stolen.
			return decideLive
		}
		// Stale-horizon path, unchanged for every lock the
		// confirmed-dead check did not settle: an inconclusive
		// pid check never breaks a lock early, but past the
		// horizon it no longer blocks reclaiming one. A
		// pid-alive but health-dead owner is still never
		// stolen.
		if age > staleAfter && state != pidAlive {
			return decideBreak
		}
		return decideWait
	}
	// breakMutexDir serializes breakers. Only the holder may
	// displace the lock directory, and it re-inspects and
	// re-judges inside the mutex immediately before displacing.
	// That closes the break-versus-claim window: while the judged
	// directory sits at the lock path no claimant can mkdir a
	// replacement, and a claimant that mkdir'd after a previous
	// break carries a live pid (or no metadata yet), so the fresh
	// judgement never displaces it. Without the mutex, a breaker
	// descheduled between judging and renaming could displace a
	// just-claimed directory.
	breakMutexDir := dir + ".breaklock"
	tryBreak := func() (bool, error) {
		for {
			err := os.Mkdir(breakMutexDir, 0o700)
			if err == nil {
				break
			}
			if !errors.Is(err, os.ErrExist) && !errors.Is(err, os.ErrPermission) {
				return false, fmt.Errorf("instance: create break lock directory: %w", err)
			}
			// Exist means another breaker holds the mutex right
			// now; a permission error means a holder is
			// releasing the directory concurrently (Windows
			// denies creating over a directory being removed).
			// Both are transient contention: retry until the
			// deadline below.
			if info, serr := os.Stat(breakMutexDir); serr == nil && nowFn().Sub(info.ModTime()) > staleAfter {
				// A holder's section is bounded well below
				// the stale horizon (health probe plus
				// rename retries); an older mutex directory
				// belongs to a holder that died inside its
				// section. Displace it aside and retry.
				if trash, terr := trashPathFor(breakMutexDir); terr == nil && renameAside(breakMutexDir, trash) == nil {
					removeTrash(trash)
				}
			}
			if !nowFn().Before(deadline) {
				return false, nil
			}
			select {
			case <-ctx.Done():
				return false, fmt.Errorf("instance: %w", ctx.Err())
			case <-time.After(breakDelay):
			}
		}
		trash := ""
		defer func() {
			if trash != "" {
				removeTrash(trash)
			}
			_ = os.RemoveAll(breakMutexDir)
		}()
		owner, startedAt, hasOwner, dirAge := inspect(dir, nowFn)
		expectedToken := ""
		breakable := false
		if !hasOwner {
			breakable = dirAge > staleAfter
		} else {
			breakable = judge(owner, startedAt, dirAge) == decideBreak
			expectedToken = owner.Token
		}
		if !breakable {
			return false, nil
		}
		broke, displacedTrash, err := displaceLock(dir, expectedToken)
		trash = displacedTrash
		return broke, err
	}
	for {
		if err := ctx.Err(); err != nil {
			return nil, fmt.Errorf("instance: %w", err)
		}
		err := os.Mkdir(dir, 0o700)
		if err == nil {
			lock, cerr := claim(dir, pid, opts.WorkspaceID, opts.ListenAddr, nowFn)
			if cerr == nil {
				return lock, nil
			}
			if !errors.Is(cerr, errClaimRaced) {
				return nil, cerr
			}
			// A concurrent break/reclaim displaced this claim.
			// Re-enter evaluation from scratch within bounds:
			// if the directory is gone the next pass claims it;
			// if a new owner took it, the contender rules below
			// judge that owner (live, dead, or stale).
			claimAttempts++
			if claimAttempts >= maxClaimAttempts || !nowFn().Before(deadline) {
				return nil, fmt.Errorf("instance: lock ownership changed during claim: %w", ErrAlreadyRunning)
			}
			continue
		}
		if errors.Is(err, os.ErrPermission) {
			// Transient contention, e.g. a concurrent release
			// or break removing the directory at this path:
			// retry within the claim bounds instead of failing
			// the claim outright.
			claimAttempts++
			if claimAttempts >= maxClaimAttempts || !nowFn().Before(deadline) {
				return nil, fmt.Errorf("instance: create lock directory: %w", err)
			}
			time.Sleep(breakDelay)
			continue
		}
		if !errors.Is(err, os.ErrExist) {
			return nil, fmt.Errorf("instance: create lock directory: %w", err)
		}
		// Contender path: inspect the existing owner.
		owner, startedAt, hasOwner, dirAge := inspect(dir, nowFn)
		if !hasOwner {
			// No readable metadata: the owner may be mid-claim,
			// or the metadata may be corrupt. Only an aged
			// metadata-less directory is stale.
			if dirAge > staleAfter {
				broke, berr := tryBreak()
				if berr != nil {
					return nil, berr
				}
				if broke {
					continue
				}
			}
		} else {
			switch judge(owner, startedAt, dirAge) {
			case decideLive:
				return nil, fmt.Errorf("instance: workspace already owned by pid %d: %w", owner.PID, ErrAlreadyRunning)
			case decideBreak:
				broke, berr := tryBreak()
				if berr != nil {
					return nil, berr
				}
				if broke {
					continue
				}
			}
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
		// Back out the directory this claim created, atomically:
		// discardClaimDir renames it aside and deletes it only
		// when it still carries this claim (or no readable
		// owner from the failed write), restoring a foreign
		// directory reclaimed into the same path untouched.
		// Deleting by path here could remove that foreign lock.
		displaced, derr := discardClaimDir(dir, token)
		if derr != nil {
			if errors.Is(derr, os.ErrNotExist) {
				return nil, fmt.Errorf("instance: write owner metadata: %w: %w", err, errClaimRaced)
			}
			return nil, derr
		}
		if displaced || errors.Is(err, os.ErrNotExist) {
			return nil, fmt.Errorf("instance: write owner metadata: %w: %w", err, errClaimRaced)
		}
		return nil, fmt.Errorf("instance: write owner metadata: %w", err)
	}
	// Ownership re-check: re-read the metadata and confirm our token
	// is the one on disk before trusting the claim. Retried briefly:
	// a concurrent break renames the directory aside and back when
	// restoring a displaced claim, so a transient missing or
	// unreadable read inside that window must not fail a claim that
	// is verifiably ours moments later. A readable foreign token, or
	// exhaustion, means this claim was displaced: report it raced so
	// the caller re-evaluates the current owner from scratch.
	for attempt := range claimRecheckAttempts {
		if attempt > 0 {
			time.Sleep(claimRecheckDelay)
		}
		current, rerr := readOwner(dir)
		if rerr != nil {
			continue
		}
		if current.Token == token {
			return &Lock{dir: dir, owner: owner}, nil
		}
		break
	}
	return nil, fmt.Errorf("instance: lock ownership changed during claim: %w", errClaimRaced)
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

// Bounds for the break/claim races against concurrent contenders.
// Renaming a directory aside is the atomic break: exactly one
// breaker displaces the lock directory, and every other contender
// re-evaluates whatever directory is (or is not) at the path from
// scratch. The attempts below only absorb transient failures such as
// a contender momentarily holding the owner file open on Windows.
const (
	breakAttempts        = 20
	breakDelay           = 10 * time.Millisecond
	claimRecheckAttempts = 5
	claimRecheckDelay    = 10 * time.Millisecond
	maxClaimAttempts     = 10
)

// displaceLock renames the lock directory the caller (holding the
// break mutex, on a fresh judgement) judged breakable to a unique
// sibling trash directory. The caller deletes the trash after
// releasing the mutex. The displaced contents are verified before
// the break is reported: a foreign lock displaced by mistake is
// renamed back untouched and false is returned for the caller to
// re-inspect. For a metadata-less lock (empty expected token) any
// readable owner is foreign, while an absent or corrupt owner file
// is what the caller already judged stale.
func displaceLock(dir, expectedToken string) (broke bool, trash string, err error) {
	trashPath, terr := trashPathFor(dir)
	if terr != nil {
		return false, "", terr
	}
	if rerr := renameAside(dir, trashPath); rerr != nil {
		if errors.Is(rerr, os.ErrNotExist) {
			// The directory is already gone; lose quietly
			// and let the caller re-evaluate the new state.
			return false, "", nil
		}
		return false, "", fmt.Errorf("instance: break stale lock: %w", rerr)
	}
	if !trashMatches(trashPath, expectedToken) {
		if err := restoreDir(trashPath, dir); err != nil {
			return false, "", err
		}
		return false, "", nil
	}
	return true, trashPath, nil
}

// trashMatches reports whether the displaced directory still carries
// the lock the breaker judged breakable. For a metadata-less break
// (empty expected token) an absent or corrupt owner file matches;
// only a readable owner is foreign.
func trashMatches(trash, expectedToken string) bool {
	owner, err := readOwner(trash)
	if err == nil {
		return owner.Token == expectedToken
	}
	return expectedToken == ""
}

// discardClaimDir backs out a failed claim's directory atomically.
// It renames the directory aside and deletes it only when it still
// carries this claim's token (or no readable owner, as expected
// after a failed metadata write); a foreign directory reclaimed
// into the path is renamed back untouched and reported displaced.
// A missing directory is reported as an error wrapping
// os.ErrNotExist so the caller can classify the claim as raced.
func discardClaimDir(dir, token string) (displaced bool, err error) {
	trash, terr := trashPathFor(dir)
	if terr != nil {
		return false, terr
	}
	if err := renameAside(dir, trash); err != nil {
		return false, err
	}
	owner, rerr := readOwner(trash)
	if rerr == nil && owner.Token != token {
		if rerr := restoreDir(trash, dir); rerr != nil {
			return true, rerr
		}
		return true, nil
	}
	removeTrash(trash)
	return false, nil
}

// trashPathFor returns a nonexistent sibling path unique to this
// break attempt, on the same filesystem as dir so the rename-aside
// is atomic.
func trashPathFor(dir string) (string, error) {
	parent := filepath.Dir(dir)
	base := filepath.Base(dir)
	for range 5 {
		token, err := newToken()
		if err != nil {
			return "", fmt.Errorf("instance: generate break path: %w", err)
		}
		candidate := filepath.Join(parent, base+".breaking-"+token)
		if _, err := os.Stat(candidate); errors.Is(err, os.ErrNotExist) {
			return candidate, nil
		}
	}
	return "", fmt.Errorf("instance: allocate break path: %w", os.ErrExist)
}

// renameAside renames src to dst with bounded retries for transient
// contention (a concurrent contender momentarily holding a file in
// src open). A missing source is returned immediately so callers can
// distinguish losing a break race from a transient failure.
func renameAside(src, dst string) error {
	var err error
	for attempt := range breakAttempts {
		if attempt > 0 {
			time.Sleep(breakDelay)
		}
		if err = os.Rename(src, dst); err == nil {
			return nil
		}
		if errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return err
}

// restoreDir renames a displaced foreign lock directory back to the
// lock path. Failure is returned loudly: the displaced owner is
// live and its lock must not be silently dropped.
func restoreDir(trash, dir string) error {
	if err := renameAside(trash, dir); err != nil {
		return fmt.Errorf("instance: restore displaced lock: %w", err)
	}
	return nil
}

// removeTrash best-effort deletes a displaced break directory with
// bounded retries for transient open handles. The directory is
// already displaced from the lock path, so a persistent failure
// only leaves an orphaned ".breaking-*" sibling behind; the break
// itself has already succeeded.
func removeTrash(trash string) {
	for attempt := range breakAttempts {
		if attempt > 0 {
			time.Sleep(breakDelay)
		}
		if os.RemoveAll(trash) == nil {
			return
		}
	}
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
