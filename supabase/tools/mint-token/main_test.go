package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// TestMintRoundTrip proves a minted token carries the exact claims
// row-level security depends on and a signature the JWK public half
// verifies — the two properties Supabase checks on every request.
func TestMintRoundTrip(t *testing.T) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)
	token, claims, err := mint(key, "test-kid", "ws-alpha", "", now, 30)
	if err != nil {
		t.Fatal(err)
	}
	if claims.Role != "authenticated" || claims.WorkspaceID != "ws-alpha" {
		t.Fatalf("claims = %+v, want role=authenticated workspace_id=ws-alpha", claims)
	}
	if claims.Exp != now.Add(30*24*time.Hour).Unix() {
		t.Fatalf("exp = %d, want %d", claims.Exp, now.Add(30*24*time.Hour).Unix())
	}
	if claims.Sub != deriveSub("ws-alpha") {
		t.Fatalf("sub = %q, want stable derivation %q", claims.Sub, deriveSub("ws-alpha"))
	}

	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		t.Fatalf("token has %d segments, want 3", len(parts))
	}
	headerRaw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		t.Fatal(err)
	}
	var header jwtHeader
	if err := json.Unmarshal(headerRaw, &header); err != nil {
		t.Fatal(err)
	}
	if header.Alg != "ES256" || header.Kid != "test-kid" || header.Typ != "JWT" {
		t.Fatalf("header = %+v", header)
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		t.Fatal(err)
	}
	if len(sig) != 64 {
		t.Fatalf("signature length = %d, want 64 (r||s)", len(sig))
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	r := new(big.Int).SetBytes(sig[:32])
	s := new(big.Int).SetBytes(sig[32:])
	if !ecdsa.Verify(&key.PublicKey, digest[:], r, s) {
		t.Fatal("signature does not verify against public half")
	}
	// Signature must fail for a tampered payload.
	tampered := parts[0] + "." + b64([]byte(`{"workspace_id":"ws-other"}`))
	td := sha256.Sum256([]byte(tampered))
	if ecdsa.Verify(&key.PublicKey, td[:], r, s) {
		t.Fatal("signature verified for tampered payload")
	}
}

func TestMintRejectsBadInputs(t *testing.T) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	if _, _, err := mint(key, "k", "", "", now, 30); err == nil {
		t.Fatal("empty workspace id accepted")
	}
	if _, _, err := mint(key, "k", "ws", "", now, 0); err == nil {
		t.Fatal("zero lifetime accepted")
	}
	if deriveSub("ws") != deriveSub("ws") || deriveSub("ws") == deriveSub("other") {
		t.Fatal("deriveSub is not stable per workspace")
	}
}

// writeTestKey persists a throwaway P-256 signing key in JWK form
// and returns its path. The key is generated per test; nothing
// secret-shaped is hardcoded.
func writeTestKey(t *testing.T) string {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	jwk := jwkFile{
		Kty: "EC",
		Kid: "test-kid",
		Crv: "P-256",
		X:   b64(pad32(key.PublicKey.X)),
		Y:   b64(pad32(key.PublicKey.Y)),
		D:   b64(pad32(key.D)),
	}
	raw, err := json.Marshal(jwk)
	if err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(t.TempDir(), "signing-key.jwk")
	if err := os.WriteFile(p, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func runMint(t *testing.T, args ...string) (code int, stdout, stderr string) {
	t.Helper()
	var outBuf, errBuf bytes.Buffer
	code = run(args, &outBuf, &errBuf)
	return code, outBuf.String(), errBuf.String()
}

func readCredential(t *testing.T, path string) credentialFile {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var cred credentialFile
	if err := json.Unmarshal(raw, &cred); err != nil {
		t.Fatalf("credential file does not parse: %v", err)
	}
	return cred
}

func TestRunOutCreatesCredentialFile(t *testing.T) {
	keyPath := writeTestKey(t)
	out := filepath.Join(t.TempDir(), ".tmp", "daemon", "credentials.json")
	code, stdout, stderr := runMint(t, "-key", keyPath, "-workspace", "ws-alpha", "-out", out)
	if code != 0 {
		t.Fatalf("run = %d, stderr = %q", code, stderr)
	}
	if stdout != "" {
		t.Fatalf("stdout = %q, want empty in -out mode (no token on stdout)", stdout)
	}
	if !strings.Contains(stderr, "kid=test-kid") {
		t.Errorf("stderr = %q, want the non-secret summary", stderr)
	}
	cred := readCredential(t, out)
	entry, ok := cred.Workspaces["ws-alpha"]
	if !ok {
		t.Fatalf("store has no ws-alpha entry: %+v", cred.Workspaces)
	}
	if parts := strings.Split(entry.AccessToken, "."); len(parts) != 3 {
		t.Fatalf("stored token has %d segments, want a JWT (3)", len(parts))
	}
	if strings.Contains(stderr, entry.AccessToken) {
		t.Fatal("stderr leaks the minted token in -out mode")
	}
	if cred.SupabaseURL != "" || cred.SupabaseAPIKey != "" {
		t.Errorf("new file = %+v, want token only (no invented url/key)", cred)
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(out)
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != 0o600 {
			t.Errorf("credential file mode = %o, want 0600", info.Mode().Perm())
		}
	}
}

func TestRunOutPreservesExistingFields(t *testing.T) {
	keyPath := writeTestKey(t)
	dir := t.TempDir()
	out := filepath.Join(dir, "credentials.json")
	existing := `{"supabase_url":"https://example.supabase.co","supabase_api_key":"fake-publishable-key-for-tests","workspaces":{"ws-alpha":{"access_token":"fake-old-token-for-tests"},"ws-other":{"access_token":"fake-other-token-for-tests"}}}` + "\n"
	if err := os.WriteFile(out, []byte(existing), 0o600); err != nil {
		t.Fatal(err)
	}
	code, stdout, stderr := runMint(t, "-key", keyPath, "-workspace", "ws-alpha", "-out", out)
	if code != 0 {
		t.Fatalf("run = %d, stderr = %q", code, stderr)
	}
	if stdout != "" {
		t.Fatalf("stdout = %q, want empty in -out mode", stdout)
	}
	cred := readCredential(t, out)
	if cred.SupabaseURL != "https://example.supabase.co" {
		t.Errorf("supabase_url = %q, want preserved value", cred.SupabaseURL)
	}
	if cred.SupabaseAPIKey != "fake-publishable-key-for-tests" {
		t.Errorf("supabase_api_key = %q, want preserved value", cred.SupabaseAPIKey)
	}
	token := cred.Workspaces["ws-alpha"].AccessToken
	if token == "fake-old-token-for-tests" || strings.Count(token, ".") != 2 {
		t.Errorf("ws-alpha access_token was not replaced with a minted JWT")
	}
	if cred.Workspaces["ws-other"].AccessToken != "fake-other-token-for-tests" {
		t.Errorf("ws-other access_token = %q, want preserved value", cred.Workspaces["ws-other"].AccessToken)
	}
	if strings.Contains(stderr, token) || strings.Contains(stdout, token) {
		t.Fatal("minted token leaked to stdout/stderr in -out mode")
	}
}

func TestRunWithoutOutPrintsTokenToStdout(t *testing.T) {
	keyPath := writeTestKey(t)
	code, stdout, stderr := runMint(t, "-key", keyPath, "-workspace", "ws-alpha")
	if code != 0 {
		t.Fatalf("run = %d, stderr = %q", code, stderr)
	}
	token := strings.TrimSpace(stdout)
	if len(strings.Split(token, ".")) != 3 {
		t.Fatalf("stdout = %q, want the minted JWT", stdout)
	}
	if !strings.Contains(stderr, "kid=test-kid") || strings.Contains(stderr, token) {
		t.Errorf("stderr = %q, want summary without the token", stderr)
	}
}

func TestRunOutMalformedExistingFileErrors(t *testing.T) {
	keyPath := writeTestKey(t)
	out := filepath.Join(t.TempDir(), "credentials.json")
	malformed := []byte(`{"supabase_url":`)
	if err := os.WriteFile(out, malformed, 0o600); err != nil {
		t.Fatal(err)
	}
	code, stdout, stderr := runMint(t, "-key", keyPath, "-workspace", "ws-alpha", "-out", out)
	if code != 1 {
		t.Fatalf("run = %d, want 1 for a malformed existing credential file; stderr = %q", code, stderr)
	}
	if stdout != "" {
		t.Fatalf("stdout = %q, want empty on -out failure", stdout)
	}
	raw, err := os.ReadFile(out)
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) != string(malformed) {
		t.Errorf("malformed file was overwritten: %q", raw)
	}
}
