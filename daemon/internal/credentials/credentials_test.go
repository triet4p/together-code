package credentials

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

const fakeTokenA = "fake-token-a-for-tests"
const fakeTokenB = "fake-token-b-for-tests"

func TestSaveLoadRoundTripPreservesWorkspaces(t *testing.T) {
	path := Path(t.TempDir())
	f := File{
		SupabaseURL:    "https://example.supabase.co",
		SupabaseAPIKey: "fake-publishable-key-for-tests",
	}
	f.SetToken("ws-alpha", fakeTokenA)
	f.SetToken("ws-beta", fakeTokenB)
	if err := Save(path, f); err != nil {
		t.Fatal(err)
	}
	got, present, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if !present {
		t.Fatal("want present=true after Save")
	}
	if got.SupabaseURL != f.SupabaseURL || got.SupabaseAPIKey != f.SupabaseAPIKey {
		t.Errorf("loaded = %+v, want url/key preserved", got)
	}
	if got.TokenFor("ws-alpha") != fakeTokenA || got.TokenFor("ws-beta") != fakeTokenB {
		t.Errorf("loaded tokens = %q/%q, want both workspaces preserved", got.TokenFor("ws-alpha"), got.TokenFor("ws-beta"))
	}
	if got.TokenFor("ws-unknown") != "" {
		t.Errorf("TokenFor(unknown) = %q, want empty", got.TokenFor("ws-unknown"))
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != 0o600 {
			t.Errorf("credentials file mode = %o, want 0600", info.Mode().Perm())
		}
	}
}

func TestLoadMissingFile(t *testing.T) {
	_, present, err := Load(filepath.Join(t.TempDir(), FileName))
	if err != nil {
		t.Fatalf("Load missing: %v", err)
	}
	if present {
		t.Fatal("want present=false for a missing file")
	}
}

func TestLoadMalformedNamesFileWithoutValues(t *testing.T) {
	dir := t.TempDir()
	path := Path(dir)
	content := `{"supabase_url":"https://example.co","supabase_api_key":"fake-secret-malformed",`
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	_, _, err := Load(path)
	if err == nil {
		t.Fatal("want error for malformed credentials file")
	}
	if !strings.Contains(err.Error(), path) {
		t.Errorf("error = %v, want it to name %q", err, path)
	}
	if strings.Contains(err.Error(), "fake-secret-malformed") {
		t.Errorf("error leaks a stored value: %v", err)
	}
}

func TestResolveHomePrecedence(t *testing.T) {
	explicit := t.TempDir()
	envHome := t.TempDir()
	lookup := func(k string) (string, bool) {
		if k == "TC_HOME" {
			return envHome, true
		}
		return "", false
	}
	got, err := ResolveHome(explicit, lookup)
	if err != nil {
		t.Fatal(err)
	}
	if got != explicit {
		t.Errorf("ResolveHome(explicit, TC_HOME) = %q, want explicit %q", got, explicit)
	}
	got, err = ResolveHome("", lookup)
	if err != nil {
		t.Fatal(err)
	}
	if got != envHome {
		t.Errorf("ResolveHome('', TC_HOME) = %q, want %q", got, envHome)
	}
}
