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
