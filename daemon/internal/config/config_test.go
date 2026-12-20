package config

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const fakeKey = "fake-api-key-for-tests-12345"

func envLookup(m map[string]string) func(string) (string, bool) {
	return func(k string) (string, bool) {
		// Hermetic daemon home: tests never read the developer's real
		// ~/.together-code store unless they set TC_HOME (or
		// Options.HomeDir) explicitly. The default points at a path
		// Load only ever reads, and which no test creates.
		if k == EnvHome {
			if v, ok := m[k]; ok {
				return v, ok
			}
			return filepath.Join(os.TempDir(), "togethercode-config-tests-absent-home"), true
		}
		v, ok := m[k]
		return v, ok
	}
}

func baseEnv(ws string) map[string]string {
	return map[string]string{
		EnvSupabaseURL:    "https://example.supabase.co",
		EnvSupabaseAPIKey: fakeKey,
		EnvWorkspaceDir:   ws,
	}
}

func TestDefaultsApplied(t *testing.T) {
	ws := t.TempDir()
	cfg, err := Load(context.Background(), Options{LookupEnv: envLookup(baseEnv(ws))})
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.ListenAddr != DefaultListenAddr {
		t.Errorf("ListenAddr = %q, want %q", cfg.ListenAddr, DefaultListenAddr)
	}
	if cfg.PollInterval != DefaultPollInterval || cfg.HeartbeatInterval != DefaultHeartbeat {
		t.Errorf("intervals = %v/%v, want defaults", cfg.PollInterval, cfg.HeartbeatInterval)
	}
	if cfg.PollInterval != 20*time.Second {
		t.Errorf("sparse poll default = %v, want 20s (inside the 15-30s contract)", cfg.PollInterval)
	}
	if cfg.FallbackActive != DefaultFallbackActive || cfg.FallbackBackoffMax != DefaultFallbackBackoffMax {
		t.Errorf("fallback cadence = %v/%v, want defaults %v/%v", cfg.FallbackActive, cfg.FallbackBackoffMax, DefaultFallbackActive, DefaultFallbackBackoffMax)
	}
	if !strings.HasSuffix(cfg.TokenPath, filepath.Join(".tmp", "daemon", "token")) {
		t.Errorf("TokenPath = %q, want default under state dir", cfg.TokenPath)
	}
	if cfg.StateDir() != filepath.Join(ws, ".tmp", "daemon") {
		t.Errorf("StateDir = %q", cfg.StateDir())
	}
}

func TestPrecedenceFileEnvAndOverrides(t *testing.T) {
	wsFile := t.TempDir()
	wsEnv := t.TempDir()
	dir := t.TempDir()
	filePath := filepath.Join(dir, "daemon.json")
	content := `{
		"workspace_dir": "` + filepath.ToSlash(wsFile) + `",
		"supabase_url": "https://file.example.co",
		"supabase_api_key": "` + fakeKey + `",
		"listen_addr": "127.0.0.1:19001",
		"poll_interval": "11s"
	}`
	if err := os.WriteFile(filePath, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{
		EnvWorkspaceDir: wsEnv,
		EnvListenAddr:   "127.0.0.1:19002",
		EnvPollInterval: "22s",
	}
	cfg, err := Load(context.Background(), Options{
		ConfigFile: filePath,
		LookupEnv:  envLookup(env),
		Overrides:  Overrides{ListenAddr: "127.0.0.1:19003"},
	})
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.WorkspaceDir != wsEnv {
		t.Errorf("WorkspaceDir = %q, want env %q over file %q", cfg.WorkspaceDir, wsEnv, wsFile)
	}
	if cfg.SupabaseURL != "https://file.example.co" {
		t.Errorf("SupabaseURL = %q, want file value (env unset)", cfg.SupabaseURL)
	}
	if cfg.ListenAddr != "127.0.0.1:19003" {
		t.Errorf("ListenAddr = %q, want override over env over file", cfg.ListenAddr)
	}
	if cfg.PollInterval != 22*time.Second {
		t.Errorf("PollInterval = %v, want env 22s over file 11s", cfg.PollInterval)
	}
}

func TestMissingRequiredConfig(t *testing.T) {
	ws := t.TempDir()
	cases := []struct {
		name string
		env  map[string]string
	}{
		{"missing url", map[string]string{EnvSupabaseAPIKey: fakeKey, EnvWorkspaceDir: ws}},
		{"missing key", map[string]string{EnvSupabaseURL: "https://example.co", EnvWorkspaceDir: ws}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := Load(context.Background(), Options{LookupEnv: envLookup(tc.env)})
			if err == nil {
				t.Fatal("want error")
			}
			if strings.Contains(err.Error(), fakeKey) {
				t.Errorf("error leaks secret: %v", err)
			}
		})
	}
}

func TestSupabaseURLShapesNormalizeToHostBase(t *testing.T) {
	ws := t.TempDir()
	accepted := []struct{ in, want string }{
		{"https://example.supabase.co", "https://example.supabase.co"},
		{"https://example.supabase.co/", "https://example.supabase.co"},
		{"https://example.supabase.co/rest/v1", "https://example.supabase.co"},
		{"https://example.supabase.co/rest/v1/", "https://example.supabase.co"},
		{"http://127.0.0.1:54321/rest/v1/", "http://127.0.0.1:54321"},
	}
	for _, tc := range accepted {
		env := baseEnv(ws)
		env[EnvSupabaseURL] = tc.in
		cfg, err := Load(context.Background(), Options{LookupEnv: envLookup(env)})
		if err != nil {
			t.Errorf("accepted shape %q: Load: %v", tc.in, err)
			continue
		}
		if cfg.SupabaseURL != tc.want {
			t.Errorf("shape %q normalized to %q, want %q", tc.in, cfg.SupabaseURL, tc.want)
		}
	}
	rejected := []string{
		"https://example.co/rest/v1/inbox",
		"https://example.co/other",
		"https://example.co/REST/V1",
		"https://example.co//rest/v1",
		"https://example.co?apikey=x",
		"https://example.co/rest/v1?select=id",
		"https://example.co/#frag",
	}
	for _, in := range rejected {
		env := baseEnv(ws)
		env[EnvSupabaseURL] = in
		_, err := Load(context.Background(), Options{LookupEnv: envLookup(env)})
		if err == nil {
			t.Errorf("rejected shape %q: Load succeeded, want error", in)
			continue
		}
		if strings.Contains(err.Error(), fakeKey) {
			t.Errorf("shape %q: error leaks secret: %v", in, err)
		}
	}
}

func TestValidationRejectsBadValuesWithoutLeakingSecrets(t *testing.T) {
	ws := t.TempDir()
	bad := []struct {
		name string
		mut  func(map[string]string)
	}{
		{"non-loopback listen", func(m map[string]string) { m[EnvListenAddr] = "0.0.0.0:18765" }},
		{"bad url scheme", func(m map[string]string) { m[EnvSupabaseURL] = "ftp://example.co" }},
		{"url with userinfo", func(m map[string]string) {
			m[EnvSupabaseURL] = "https://" + fakeKey + "@example.co"
		}},
		{"bad duration", func(m map[string]string) { m[EnvPollInterval] = "soon" }},
		{"zero poll", func(m map[string]string) { m[EnvPollInterval] = "0s" }},
		{"backoff inverted", func(m map[string]string) {
			m[EnvBackoffMin] = "10s"
			m[EnvBackoffMax] = "5s"
		}},
		{"sparse poll above range", func(m map[string]string) { m[EnvPollInterval] = "31s" }},
		{"sparse poll below range", func(m map[string]string) { m[EnvPollInterval] = "14s" }},
		{"fallback active not below sparse", func(m map[string]string) { m[EnvFallbackActive] = "20s" }},
		{"fallback active below minimum", func(m map[string]string) { m[EnvFallbackActive] = "500ms" }},
		{"fallback backoff below active", func(m map[string]string) { m[EnvFallbackBackoffMax] = "1s" }},
		{"missing workspace dir", func(m map[string]string) {
			m[EnvWorkspaceDir] = filepath.Join(ws, "does-not-exist")
		}},
	}
	for _, tc := range bad {
		t.Run(tc.name, func(t *testing.T) {
			env := baseEnv(ws)
			tc.mut(env)
			_, err := Load(context.Background(), Options{LookupEnv: envLookup(env)})
			if err == nil {
				t.Fatal("want error")
			}
			if strings.Contains(err.Error(), fakeKey) {
				t.Errorf("error leaks secret: %v", err)
			}
		})
	}
}

func TestExplicitMissingConfigFileErrors(t *testing.T) {
	ws := t.TempDir()
	missing := filepath.Join(t.TempDir(), "nope.json")
	_, err := Load(context.Background(), Options{
		ConfigFile: missing,
		LookupEnv:  envLookup(baseEnv(ws)),
	})
	if err == nil {
		t.Fatal("want error for explicit missing config file")
	}
}

func TestUnknownConfigFieldErrors(t *testing.T) {
	ws := t.TempDir()
	dir := t.TempDir()
	p := filepath.Join(dir, "bad.json")
	if err := os.WriteFile(p, []byte(`{"surprise_field": 1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(context.Background(), Options{ConfigFile: p, LookupEnv: envLookup(baseEnv(ws))}); err == nil {
		t.Fatal("want error for unknown field")
	}
}

func TestConfigViaEnvFileVariable(t *testing.T) {
	ws := t.TempDir()
	dir := t.TempDir()
	p := filepath.Join(dir, "daemon.json")
	content := `{"supabase_url":"https://example.co","supabase_api_key":"` + fakeKey + `"}`
	if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{EnvConfigFile: p, EnvWorkspaceDir: ws}
	cfg, err := Load(context.Background(), Options{LookupEnv: envLookup(env)})
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.SupabaseURL != "https://example.co" {
		t.Errorf("SupabaseURL = %q", cfg.SupabaseURL)
	}
}

const fakeScopedToken = "fake-scoped-token-for-tests-12345"

const testWorkspaceID = "11111111-2222-4333-8444-555555555555"
const otherWorkspaceID = "22222222-3333-4444-8555-666666666666"

func writeGlobalCredentials(t *testing.T, home, content string) string {
	t.Helper()
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(home, "credentials.json")
	if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func writeWorkspaceID(t *testing.T, ws, id string) {
	t.Helper()
	dir := filepath.Join(ws, ".tmp", "daemon")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "workspace-id"), []byte(id+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestGlobalCredentialsOnlyResolvesUpstream(t *testing.T) {
	ws := t.TempDir()
	home := t.TempDir()
	writeWorkspaceID(t, ws, testWorkspaceID)
	writeGlobalCredentials(t, home, `{
		"supabase_url": "https://file.example.co/rest/v1/",
		"supabase_api_key": "`+fakeKey+`",
		"workspaces": {"`+testWorkspaceID+`": {"access_token": "`+fakeScopedToken+`"}}
	}`)
	// Zero TC_SUPABASE_* environment: the global credential store
	// alone must resolve every upstream field (cold spawn from a
	// shell that never exported the variables).
	env := map[string]string{EnvWorkspaceDir: ws}
	cfg, err := Load(context.Background(), Options{LookupEnv: envLookup(env), HomeDir: home})
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.SupabaseURL != "https://file.example.co" {
		t.Errorf("SupabaseURL = %q, want normalized store value", cfg.SupabaseURL)
	}
	if cfg.SupabaseAPIKey != fakeKey {
		t.Errorf("SupabaseAPIKey = %q, want store value", cfg.SupabaseAPIKey)
	}
	if cfg.SupabaseAccessToken != fakeScopedToken {
		t.Errorf("SupabaseAccessToken = %q, want store value for this workspace", cfg.SupabaseAccessToken)
	}
	if want := filepath.Join(home, "credentials.json"); cfg.CredentialsPath() != want {
		t.Errorf("CredentialsPath = %q, want %q", cfg.CredentialsPath(), want)
	}
	if cfg.HomeDir != home {
		t.Errorf("HomeDir = %q, want %q", cfg.HomeDir, home)
	}
}

func TestGlobalCredentialsTokenSelectedPerWorkspace(t *testing.T) {
	ws := t.TempDir()
	home := t.TempDir()
	writeWorkspaceID(t, ws, testWorkspaceID)
	// The store carries a token only for a DIFFERENT workspace: it
	// must never be selected for this one.
	writeGlobalCredentials(t, home, `{
		"supabase_url": "https://file.example.co",
		"supabase_api_key": "`+fakeKey+`",
		"workspaces": {"`+otherWorkspaceID+`": {"access_token": "`+fakeScopedToken+`"}}
	}`)
	env := map[string]string{EnvWorkspaceDir: ws}
	cfg, err := Load(context.Background(), Options{LookupEnv: envLookup(env), HomeDir: home})
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.SupabaseAccessToken != "" {
		t.Errorf("SupabaseAccessToken = %q, want empty (other workspace's token must not leak)", cfg.SupabaseAccessToken)
	}
}

func TestGlobalCredentialsEnvOverridesPerField(t *testing.T) {
	ws := t.TempDir()
	home := t.TempDir()
	writeWorkspaceID(t, ws, testWorkspaceID)
	writeGlobalCredentials(t, home, `{
		"supabase_url": "https://file.example.co",
		"supabase_api_key": "`+fakeKey+`",
		"workspaces": {"`+testWorkspaceID+`": {"access_token": "`+fakeScopedToken+`"}}
	}`)
	// TC_HOME comes through the environment map here (no
	// Options.HomeDir), proving the lookup path as well.
	env := map[string]string{
		EnvHome:                home,
		EnvWorkspaceDir:        ws,
		EnvSupabaseURL:         "https://env.example.co",
		EnvSupabaseAccessToken: "", // empty must not override the store
	}
	cfg, err := Load(context.Background(), Options{LookupEnv: envLookup(env)})
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.HomeDir != home {
		t.Errorf("HomeDir = %q, want TC_HOME %q", cfg.HomeDir, home)
	}
	if cfg.SupabaseURL != "https://env.example.co" {
		t.Errorf("SupabaseURL = %q, want non-empty env over store", cfg.SupabaseURL)
	}
	if cfg.SupabaseAPIKey != fakeKey {
		t.Errorf("SupabaseAPIKey = %q, want store value (env unset)", cfg.SupabaseAPIKey)
	}
	if cfg.SupabaseAccessToken != fakeScopedToken {
		t.Errorf("SupabaseAccessToken = %q, want store value (empty env ignored)", cfg.SupabaseAccessToken)
	}
}

func TestMalformedGlobalCredentialsErrors(t *testing.T) {
	ws := t.TempDir()
	home := t.TempDir()
	path := writeGlobalCredentials(t, home, `{"supabase_url":"https://example.co","supabase_api_key":"fake-secret-malformed-value",`)
	// Even with a complete environment, a malformed credential
	// store is a startup error naming the file — never a silent
	// fallback to partial credentials.
	_, err := Load(context.Background(), Options{LookupEnv: envLookup(baseEnv(ws)), HomeDir: home})
	if err == nil {
		t.Fatal("want error for malformed global credentials")
	}
	if !strings.Contains(err.Error(), "credentials.json") || !strings.Contains(err.Error(), path) {
		t.Errorf("error = %v, want it to name %q", err, path)
	}
	if strings.Contains(err.Error(), "fake-secret-malformed-value") || strings.Contains(err.Error(), fakeKey) {
		t.Errorf("error leaks a secret value: %v", err)
	}
}

func TestMissingUpstreamEverywhereErrors(t *testing.T) {
	ws := t.TempDir()
	env := map[string]string{EnvWorkspaceDir: ws}
	_, err := Load(context.Background(), Options{LookupEnv: envLookup(env), HomeDir: t.TempDir()})
	if err == nil {
		t.Fatal("want error when upstream fields are absent from env and store")
	}
	if !strings.Contains(err.Error(), "supabase_url is required") {
		t.Errorf("error = %v, want it to name the missing field", err)
	}
}
