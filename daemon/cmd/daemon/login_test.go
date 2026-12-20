package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"togethercode/daemon/internal/credentials"
)

// Every test passes -home <temp dir>: the real ~/.together-code is
// never touched. All credential-shaped strings are obviously fake.

const (
	fakeLoginURL      = "https://example.supabase.co"
	fakeLoginAPIKey   = "fake-publishable-key-for-login-tests"
	fakeLoginToken    = "fakeheader.fakepayload.fakesignature"
	fakeOtherToken    = "otherheader.otherpayload.othersignature"
	fakeLoginWSID     = "11111111-2222-4333-8444-555555555555"
	fakeLoginOtherWID = "22222222-3333-4444-8555-666666666666"
)

func runLoginForTest(t *testing.T, stdin string, args ...string) (code int, stdout, stderr string) {
	t.Helper()
	var outBuf, errBuf bytes.Buffer
	code = runLogin(args, strings.NewReader(stdin), &outBuf, &errBuf)
	return code, outBuf.String(), errBuf.String()
}

func loadStore(t *testing.T, home string) credentials.File {
	t.Helper()
	store, present, err := credentials.Load(credentials.Path(home))
	if err != nil {
		t.Fatal(err)
	}
	if !present {
		t.Fatal("want credentials file present")
	}
	return store
}

func TestLoginFlagsStorePreservingOtherWorkspace(t *testing.T) {
	home := t.TempDir()
	existing := credentials.File{SupabaseURL: "https://old.example.co", SupabaseAPIKey: "fake-old-key"}
	existing.SetToken(fakeLoginOtherWID, fakeOtherToken)
	if err := credentials.Save(credentials.Path(home), existing); err != nil {
		t.Fatal(err)
	}
	code, stdout, stderr := runLoginForTest(t, "",
		"-home", home, "-workspace", fakeLoginWSID,
		"-url", fakeLoginURL, "-apikey", fakeLoginAPIKey, "-token", fakeLoginToken)
	if code != 0 {
		t.Fatalf("login = %d, stderr = %q", code, stderr)
	}
	for _, leaked := range []string{fakeLoginAPIKey, fakeLoginToken} {
		if strings.Contains(stdout, leaked) || strings.Contains(stderr, leaked) {
			t.Fatalf("login output leaks a secret value: stdout=%q stderr=%q", stdout, stderr)
		}
	}
	if !strings.Contains(stdout, "workspace_id="+fakeLoginWSID) || !strings.Contains(stdout, "supabase_host=https://example.supabase.co") {
		t.Errorf("summary = %q, want workspace id and host only", stdout)
	}
	store := loadStore(t, home)
	if store.SupabaseURL != fakeLoginURL || store.SupabaseAPIKey != fakeLoginAPIKey {
		t.Errorf("store url/key not updated: %+v", store.SupabaseURL)
	}
	if store.TokenFor(fakeLoginWSID) != fakeLoginToken {
		t.Error("stored token for workspace missing")
	}
	if store.TokenFor(fakeLoginOtherWID) != fakeOtherToken {
		t.Error("other workspace's token was not preserved")
	}
}

func TestLoginPromptsMissingValuesOnStdin(t *testing.T) {
	home := t.TempDir()
	stdin := fakeLoginURL + "\n" + fakeLoginAPIKey + "\n" + fakeLoginToken + "\n"
	code, stdout, stderr := runLoginForTest(t, stdin,
		"-home", home, "-workspace", fakeLoginWSID)
	if code != 0 {
		t.Fatalf("login = %d, stderr = %q", code, stderr)
	}
	store := loadStore(t, home)
	if store.SupabaseURL != fakeLoginURL || store.SupabaseAPIKey != fakeLoginAPIKey || store.TokenFor(fakeLoginWSID) != fakeLoginToken {
		t.Errorf("prompted values not stored correctly")
	}
	if strings.Contains(stdout, fakeLoginToken) || strings.Contains(stdout, fakeLoginAPIKey) {
		t.Errorf("summary leaks a prompted secret: %q", stdout)
	}
}

func TestLoginWorkspaceDefaultsToCwdStateFile(t *testing.T) {
	ws := t.TempDir()
	stateDir := filepath.Join(ws, ".tmp", "daemon")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stateDir, "workspace-id"), []byte(fakeLoginWSID+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Chdir(ws)
	home := t.TempDir()
	code, stdout, stderr := runLoginForTest(t, "",
		"-home", home,
		"-url", fakeLoginURL, "-apikey", fakeLoginAPIKey, "-token", fakeLoginToken)
	if code != 0 {
		t.Fatalf("login = %d, stderr = %q", code, stderr)
	}
	if !strings.Contains(stdout, "workspace_id="+fakeLoginWSID) {
		t.Errorf("summary = %q, want workspace resolved from cwd state file", stdout)
	}
	if store := loadStore(t, home); store.TokenFor(fakeLoginWSID) != fakeLoginToken {
		t.Error("token not stored under the cwd workspace id")
	}
}

func TestLoginMissingWorkspaceErrors(t *testing.T) {
	t.Chdir(t.TempDir())
	code, _, stderr := runLoginForTest(t, "",
		"-home", t.TempDir(),
		"-url", fakeLoginURL, "-apikey", fakeLoginAPIKey, "-token", fakeLoginToken)
	if code != 1 {
		t.Fatalf("login = %d, want 1; stderr = %q", code, stderr)
	}
	if !strings.Contains(stderr, "workspace") {
		t.Errorf("stderr = %q, want it to name the missing workspace", stderr)
	}
}

func TestLoginRejectsBadTokenShapeWithoutLeaking(t *testing.T) {
	home := t.TempDir()
	code, stdout, stderr := runLoginForTest(t, "",
		"-home", home, "-workspace", fakeLoginWSID,
		"-url", fakeLoginURL, "-apikey", fakeLoginAPIKey, "-token", "not-a-jwt-value")
	if code != 1 {
		t.Fatalf("login = %d, want 1; stderr = %q", code, stderr)
	}
	if !strings.Contains(stderr, "token") {
		t.Errorf("stderr = %q, want it to name the token field", stderr)
	}
	if strings.Contains(stderr, "not-a-jwt-value") || strings.Contains(stdout, "not-a-jwt-value") {
		t.Errorf("rejected token value leaked: stdout=%q stderr=%q", stdout, stderr)
	}
	if _, present, err := credentials.Load(credentials.Path(home)); err != nil || present {
		t.Errorf("rejected login must not create a store: present=%v err=%v", present, err)
	}
}

func TestLoginSummaryShowsDecodableTokenExpiry(t *testing.T) {
	header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"ES256","typ":"JWT"}`))
	payloadBytes, err := json.Marshal(map[string]any{"exp": int64(2000000000)})
	if err != nil {
		t.Fatal(err)
	}
	payload := base64.RawURLEncoding.EncodeToString(payloadBytes)
	token := header + "." + payload + ".fakesignature"
	home := t.TempDir()
	code, stdout, stderr := runLoginForTest(t, "",
		"-home", home, "-workspace", fakeLoginWSID,
		"-url", fakeLoginURL, "-apikey", fakeLoginAPIKey, "-token", token)
	if code != 0 {
		t.Fatalf("login = %d, stderr = %q", code, stderr)
	}
	wantExp := "token_exp=" + time.Unix(2000000000, 0).UTC().Format(time.RFC3339)
	if !strings.Contains(stdout, wantExp) {
		t.Errorf("summary = %q, want %q", stdout, wantExp)
	}
	if strings.Contains(stdout, token) {
		t.Errorf("summary leaks the token: %q", stdout)
	}
}
