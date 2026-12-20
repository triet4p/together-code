package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"math/big"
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
