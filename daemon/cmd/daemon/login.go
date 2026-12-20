// The login subcommand stores upstream credentials in the daemon's
// global credential store (~/.together-code/credentials.json). It is
// a terminal command on purpose: secrets must never be typed into an
// agent chat composer (they would enter the transcript), so there is
// deliberately no in-chat login surface.
//
// Login stores a pre-minted scoped JWT; minting stays with the
// mint-token tool and the operator signing key never reaches this
// program. Values are read from flags or prompted on stdin line by
// line, validated minimally with no network call, and never printed
// back — the summary shows only the workspace id, the Supabase host,
// the token expiry when decodable, and the store path.
package main

import (
	"bufio"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"togethercode/daemon/internal/credentials"
	"togethercode/daemon/internal/identity"
)

// runLogin executes `tc-daemon login` and returns the exit code
// (2 usage, 1 failure, 0 stored).
func runLogin(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("login", flag.ContinueOnError)
	fs.SetOutput(stderr)
	urlFlag := fs.String("url", "", "Supabase data-API base URL (prompted when omitted)")
	apiKeyFlag := fs.String("apikey", "", "publishable API key (prompted when omitted; prefer the prompt over a command line)")
	tokenFlag := fs.String("token", "", "scoped access token / JWT (prompted when omitted; prefer the prompt over a command line)")
	workspaceFlag := fs.String("workspace", "", "workspace_id to store the token for (default: workspace-id in ./<.tmp/daemon>)")
	homeFlag := fs.String("home", os.Getenv("TC_HOME"), "daemon home directory (default TC_HOME or ~/.together-code)")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() > 0 {
		fmt.Fprintln(stderr, "tc-daemon login: unexpected arguments")
		return 2
	}

	workspaceID, err := resolveLoginWorkspace(*workspaceFlag)
	if err != nil {
		fmt.Fprintln(stderr, "tc-daemon login:", err)
		return 1
	}
	home, err := credentials.ResolveHome(*homeFlag, os.LookupEnv)
	if err != nil {
		fmt.Fprintln(stderr, "tc-daemon login:", err)
		return 1
	}
	path := credentials.Path(home)
	store, _, err := credentials.Load(path)
	if err != nil {
		fmt.Fprintln(stderr, "tc-daemon login:", err)
		return 1
	}

	reader := bufio.NewReader(stdin)
	prompt := func(label, current, existing string) string {
		if strings.TrimSpace(current) != "" {
			return strings.TrimSpace(current)
		}
		if strings.TrimSpace(existing) != "" {
			// Update flow: prompt shown below still lets the
			// operator replace it; an empty answer keeps it.
			label += " [Enter keeps stored value]"
		}
		fmt.Fprint(stderr, label+": ")
		line, rerr := reader.ReadString('\n')
		if rerr != nil && line == "" {
			return existing
		}
		if v := strings.TrimSpace(line); v != "" {
			return v
		}
		return existing
	}

	supabaseURL := prompt("Supabase URL", *urlFlag, store.SupabaseURL)
	apiKey := prompt("Publishable API key", *apiKeyFlag, store.SupabaseAPIKey)
	token := prompt("Scoped access token (JWT)", *tokenFlag, store.TokenFor(workspaceID))

	host, err := validateLoginURL(supabaseURL)
	if err != nil {
		fmt.Fprintln(stderr, "tc-daemon login:", err)
		return 1
	}
	if strings.TrimSpace(apiKey) == "" {
		fmt.Fprintln(stderr, "tc-daemon login: apikey is required")
		return 1
	}
	if err := validateLoginToken(token); err != nil {
		fmt.Fprintln(stderr, "tc-daemon login:", err)
		return 1
	}

	store.SupabaseURL = supabaseURL
	store.SupabaseAPIKey = apiKey
	store.SetToken(workspaceID, token)
	if err := credentials.Save(path, store); err != nil {
		fmt.Fprintln(stderr, "tc-daemon login:", err)
		return 1
	}

	parts := []string{
		"tc-daemon login: stored credentials",
		"workspace_id=" + workspaceID,
		"supabase_host=" + host,
		"credentials_file=" + path,
	}
	if exp, ok := jwtExpiry(token); ok {
		parts = append(parts, "token_exp="+exp.Format(time.RFC3339))
	}
	fmt.Fprintln(stdout, strings.Join(parts, " "))
	return 0
}

// resolveLoginWorkspace returns the explicit workspace id, or the id
// recorded in the current directory's workspace state file
// (<cwd>/.tmp/daemon/workspace-id) when present and well-formed.
func resolveLoginWorkspace(explicit string) (string, error) {
	if id := strings.TrimSpace(explicit); id != "" {
		return id, nil
	}
	cwd, err := os.Getwd()
	if err != nil {
		return "", fmt.Errorf("workspace: cannot determine current directory (pass -workspace): %w", err)
	}
	path := filepath.Join(cwd, ".tmp", "daemon", "workspace-id")
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return "", fmt.Errorf("workspace is required: no workspace-id found at %s (pass -workspace)", path)
		}
		return "", fmt.Errorf("workspace: read %s: %w", path, err)
	}
	id := strings.TrimSpace(string(data))
	if !identity.Valid(id) {
		return "", fmt.Errorf("workspace: workspace-id file %s is corrupt (pass -workspace explicitly)", path)
	}
	return id, nil
}

func validateLoginURL(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", fmt.Errorf("url is required")
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil {
		return "", fmt.Errorf("url must be an absolute http(s) URL with a host and no userinfo")
	}
	return u.Scheme + "://" + u.Host, nil
}

func validateLoginToken(token string) error {
	token = strings.TrimSpace(token)
	if token == "" {
		return fmt.Errorf("token is required")
	}
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return fmt.Errorf("token must be a JWT (three dot-separated segments)")
	}
	for _, p := range parts {
		if p == "" {
			return fmt.Errorf("token must be a JWT (three dot-separated segments)")
		}
	}
	return nil
}

// jwtExpiry decodes the exp claim from a JWT payload without
// verifying anything (login makes no trust decision). ok=false when
// the payload does not decode to a JSON object with a positive exp.
func jwtExpiry(token string) (time.Time, bool) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return time.Time{}, false
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		payload, err = base64.URLEncoding.DecodeString(parts[1])
		if err != nil {
			return time.Time{}, false
		}
	}
	var claims struct {
		Exp int64 `json:"exp"`
	}
	if err := json.Unmarshal(payload, &claims); err != nil || claims.Exp <= 0 {
		return time.Time{}, false
	}
	return time.Unix(claims.Exp, 0).UTC(), true
}
