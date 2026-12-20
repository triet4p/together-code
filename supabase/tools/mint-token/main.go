// Command mint-token issues a workspace-scoped Supabase access token.
//
// The token is an ES256 JWT signed with the operator's own imported
// signing key (Project Settings -> JWT Keys in the dashboard). Its
// claims select the Postgres "authenticated" role and pin the token
// to exactly one workspace_id, which row-level security enforces.
// The daemon presents it as TC_SUPABASE_ACCESS_TOKEN next to the
// publishable API key; it is not a replacement for the API key.
//
// Custody rules: the private JWK file stays on the operator machine
// in a gitignored location, is never printed, and is never committed.
// Only the minted JWT (a bearer credential) reaches stdout — unless
// -out is given, in which case the JWT is written into the daemon's
// global credential store (~/.together-code/credentials.json) under
// this workspace's entry and never reaches stdout at all.
package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// jwkFile is the subset of a P-256 JWK this tool consumes. Extra
// fields produced by key generators (use, key_ops, ext) are ignored.
type jwkFile struct {
	Kty string `json:"kty"`
	Kid string `json:"kid"`
	Crv string `json:"crv"`
	X   string `json:"x"`
	Y   string `json:"y"`
	D   string `json:"d"`
}

type jwtHeader struct {
	Alg string `json:"alg"`
	Kid string `json:"kid"`
	Typ string `json:"typ"`
}

type tokenClaims struct {
	Sub         string `json:"sub"`
	Role        string `json:"role"`
	WorkspaceID string `json:"workspace_id"`
	Iat         int64  `json:"iat"`
	Exp         int64  `json:"exp"`
}

func loadPrivateKey(path string) (*ecdsa.PrivateKey, string, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, "", fmt.Errorf("read signing key: %w", err)
	}
	var j jwkFile
	if err := json.Unmarshal(raw, &j); err != nil {
		return nil, "", fmt.Errorf("parse signing key JWK: %w", err)
	}
	if j.Kty != "EC" || j.Crv != "P-256" {
		return nil, "", fmt.Errorf("signing key: need EC P-256 JWK, got kty=%q crv=%q", j.Kty, j.Crv)
	}
	if j.Kid == "" {
		return nil, "", errors.New("signing key: missing kid")
	}
	if j.D == "" || j.X == "" || j.Y == "" {
		return nil, "", errors.New("signing key: JWK missing d/x/y (private key required to mint)")
	}
	decode := func(s string) (*big.Int, error) {
		b, err := base64.RawURLEncoding.DecodeString(s)
		if err != nil {
			return nil, err
		}
		return new(big.Int).SetBytes(b), nil
	}
	d, err := decode(j.D)
	if err != nil {
		return nil, "", fmt.Errorf("signing key: decode d: %w", err)
	}
	x, err := decode(j.X)
	if err != nil {
		return nil, "", fmt.Errorf("signing key: decode x: %w", err)
	}
	y, err := decode(j.Y)
	if err != nil {
		return nil, "", fmt.Errorf("signing key: decode y: %w", err)
	}
	key := &ecdsa.PrivateKey{
		PublicKey: ecdsa.PublicKey{Curve: elliptic.P256(), X: x, Y: y},
		D:         d,
	}
	if !key.PublicKey.Curve.IsOnCurve(x, y) {
		return nil, "", errors.New("signing key: public point is not on the P-256 curve")
	}
	return key, j.Kid, nil
}

// deriveSub returns a stable UUID-shaped subject for a workspace so
// repeated mints for one workspace share one subject identity.
func deriveSub(workspaceID string) string {
	sum := sha256.Sum256([]byte("tc-workspace-subject\x00" + workspaceID))
	sum[6] = (sum[6] & 0x0f) | 0x40 // version 4 shape
	sum[8] = (sum[8] & 0x3f) | 0x80 // variant shape
	return fmt.Sprintf("%x-%x-%x-%x-%x", sum[0:4], sum[4:6], sum[6:8], sum[8:10], sum[10:16])
}

func b64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

// mint builds and signs the JWT, then verifies the signature against
// the public half before returning it. Issuance can never silently
// emit a token whose signature does not check out.
func mint(key *ecdsa.PrivateKey, kid, workspaceID, sub string, now time.Time, days int) (string, tokenClaims, error) {
	if workspaceID == "" {
		return "", tokenClaims{}, errors.New("workspace id is required")
	}
	if days <= 0 {
		return "", tokenClaims{}, errors.New("days must be positive")
	}
	if sub == "" {
		sub = deriveSub(workspaceID)
	}
	claims := tokenClaims{
		Sub:         sub,
		Role:        "authenticated",
		WorkspaceID: workspaceID,
		Iat:         now.Unix(),
		Exp:         now.Add(time.Duration(days) * 24 * time.Hour).Unix(),
	}
	headerJSON, err := json.Marshal(jwtHeader{Alg: "ES256", Kid: kid, Typ: "JWT"})
	if err != nil {
		return "", tokenClaims{}, err
	}
	claimsJSON, err := json.Marshal(claims)
	if err != nil {
		return "", tokenClaims{}, err
	}
	signingInput := b64(headerJSON) + "." + b64(claimsJSON)
	digest := sha256.Sum256([]byte(signingInput))
	r, s, err := ecdsa.Sign(rand.Reader, key, digest[:])
	if err != nil {
		return "", tokenClaims{}, fmt.Errorf("sign: %w", err)
	}
	sig := make([]byte, 0, 64)
	sig = append(sig, pad32(r)...)
	sig = append(sig, pad32(s)...)
	if !ecdsa.Verify(&key.PublicKey, digest[:], r, s) {
		return "", tokenClaims{}, errors.New("self-verify failed: signature does not match public half")
	}
	return signingInput + "." + b64(sig), claims, nil
}

func pad32(v *big.Int) []byte {
	b := v.Bytes()
	if len(b) >= 32 {
		return b[len(b)-32:]
	}
	out := make([]byte, 32)
	copy(out[32-len(b):], b)
	return out
}

// credentialFile is the daemon's global credential store shape
// (~/.together-code/credentials.json). The mint tool only ever sets
// workspaces[<workspace_id>].access_token; the URL, publishable API
// key, and every other workspace's entry are preserved verbatim when
// the file already exists.
type credentialFile struct {
	SupabaseURL    string                         `json:"supabase_url,omitempty"`
	SupabaseAPIKey string                         `json:"supabase_api_key,omitempty"`
	Workspaces     map[string]workspaceCredential `json:"workspaces,omitempty"`
}

type workspaceCredential struct {
	AccessToken string `json:"access_token,omitempty"`
}

// updateCredentialFile reads the credential store at path when it
// exists (preserving its URL/API-key fields and other workspaces'
// tokens, erroring on malformed content rather than discarding it),
// sets this workspace's access token, and writes the file back
// atomically with mode-restricted permissions, mirroring the
// daemon's own token/cursor file discipline: parent directory 0700,
// temp file 0600, rename over the destination. The token value never
// appears in errors.
func updateCredentialFile(path, workspaceID, token string) error {
	if workspaceID == "" {
		return errors.New("workspace id is required for -out")
	}
	var cred credentialFile
	raw, err := os.ReadFile(path)
	switch {
	case err == nil:
		dec := json.NewDecoder(strings.NewReader(string(raw)))
		dec.DisallowUnknownFields()
		if derr := dec.Decode(&cred); derr != nil {
			return fmt.Errorf("parse credential file %s: %w", path, derr)
		}
		var extra any
		if derr := dec.Decode(&extra); derr != nil && !errors.Is(derr, io.EOF) {
			return fmt.Errorf("parse credential file %s: %w", path, derr)
		} else if derr == nil {
			return fmt.Errorf("parse credential file %s: unexpected trailing data", path)
		}
	case errors.Is(err, os.ErrNotExist):
		// New file: only the token field is written.
	default:
		return fmt.Errorf("read credential file %s: %w", path, err)
	}
	if cred.Workspaces == nil {
		cred.Workspaces = make(map[string]workspaceCredential)
	}
	cred.Workspaces[workspaceID] = workspaceCredential{AccessToken: token}
	data, err := json.MarshalIndent(cred, "", "  ")
	if err != nil {
		return fmt.Errorf("encode credential file %s: %w", path, err)
	}
	data = append(data, '\n')
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create credential dir %s: %w", dir, err)
	}
	tmp, err := os.CreateTemp(dir, ".credentials.tmp-*")
	if err != nil {
		return fmt.Errorf("create credential temp in %s: %w", dir, err)
	}
	tmpName := tmp.Name()
	defer func() { _ = os.Remove(tmpName) }()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("chmod credential temp: %w", err)
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write credential temp: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close credential temp: %w", err)
	}
	if err := os.Rename(tmpName, path); err != nil {
		return fmt.Errorf("replace credential file %s: %w", path, err)
	}
	return nil
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

// run executes one mint invocation and returns the process exit
// code. Without -out the token goes to stdout (2 on usage error, 1
// on failure); with -out the token goes only into the credential
// file and stdout stays empty. The non-secret stderr summary
// (kid, workspace, subject, expiry) is printed in both modes.
func run(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("mint-token", flag.ContinueOnError)
	fs.SetOutput(stderr)
	keyPath := fs.String("key", os.Getenv("TC_SIGNING_KEY_PATH"), "path to private signing key JWK (default env TC_SIGNING_KEY_PATH)")
	workspace := fs.String("workspace", "", "workspace_id the token is scoped to (required)")
	sub := fs.String("sub", "", "subject UUID (default: stable derivation from workspace id)")
	days := fs.Int("days", 180, "token lifetime in days")
	out := fs.String("out", "", "write the minted token into this daemon credential store (default location ~/.together-code/credentials.json; preserves supabase_url/supabase_api_key and other workspaces' tokens; nothing is printed to stdout)")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() > 0 {
		fmt.Fprintln(stderr, "mint-token: unexpected arguments")
		return 2
	}

	if *keyPath == "" {
		fmt.Fprintln(stderr, "mint-token: -key or TC_SIGNING_KEY_PATH is required")
		return 2
	}
	key, kid, err := loadPrivateKey(*keyPath)
	if err != nil {
		fmt.Fprintln(stderr, "mint-token:", err)
		return 1
	}
	token, claims, err := mint(key, kid, *workspace, *sub, time.Now().UTC(), *days)
	if err != nil {
		fmt.Fprintln(stderr, "mint-token:", err)
		return 1
	}
	summary := []string{
		"mint-token: kid=" + kid,
		fmt.Sprintf("workspace_id=%s", claims.WorkspaceID),
		fmt.Sprintf("sub=%s", claims.Sub),
		fmt.Sprintf("exp=%s", time.Unix(claims.Exp, 0).UTC().Format(time.RFC3339)),
	}
	if *out != "" {
		if err := updateCredentialFile(*out, *workspace, token); err != nil {
			fmt.Fprintln(stderr, "mint-token:", err)
			return 1
		}
		summary = append(summary, "credential_file="+*out)
		fmt.Fprintln(stderr, strings.Join(summary, " "))
		return 0
	}
	fmt.Fprintln(stderr, strings.Join(summary, " "))
	fmt.Fprintln(stdout, token)
	return 0
}
