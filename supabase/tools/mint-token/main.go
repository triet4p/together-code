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
// Only the minted JWT (a bearer credential) reaches stdout.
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
	"math/big"
	"os"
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

func main() {
	keyPath := flag.String("key", os.Getenv("TC_SIGNING_KEY_PATH"), "path to private signing key JWK (default env TC_SIGNING_KEY_PATH)")
	workspace := flag.String("workspace", "", "workspace_id the token is scoped to (required)")
	sub := flag.String("sub", "", "subject UUID (default: stable derivation from workspace id)")
	days := flag.Int("days", 180, "token lifetime in days")
	flag.Parse()

	if *keyPath == "" {
		fmt.Fprintln(os.Stderr, "mint-token: -key or TC_SIGNING_KEY_PATH is required")
		os.Exit(2)
	}
	key, kid, err := loadPrivateKey(*keyPath)
	if err != nil {
		fmt.Fprintln(os.Stderr, "mint-token:", err)
		os.Exit(1)
	}
	token, claims, err := mint(key, kid, *workspace, *sub, time.Now().UTC(), *days)
	if err != nil {
		fmt.Fprintln(os.Stderr, "mint-token:", err)
		os.Exit(1)
	}
	fmt.Fprintln(os.Stderr, strings.Join([]string{
		"mint-token: kid=" + kid,
		fmt.Sprintf("workspace_id=%s", claims.WorkspaceID),
		fmt.Sprintf("sub=%s", claims.Sub),
		fmt.Sprintf("exp=%s", time.Unix(claims.Exp, 0).UTC().Format(time.RFC3339)),
	}, " "))
	fmt.Println(token)
}
