// Package health serves the loopback liveness endpoint.
//
// The payload deliberately carries only operational metadata (pid,
// workspace identifier, component statuses, start time, listen address).
// It never carries configuration secrets, tokens, or upstream URLs, so an
// unauthenticated local probe learns nothing credential-bearing.
package health

import (
	"encoding/json"
	"net/http"
	"time"
)

// State is the metadata reported by the health endpoint.
type State struct {
	PID         int
	WorkspaceID string
	StartedAt   time.Time
	ListenAddr  string
	Components  map[string]string
}

// Payload is the JSON health response body.
type Payload struct {
	OK          bool              `json:"ok"`
	PID         int               `json:"pid"`
	WorkspaceID string            `json:"workspace_id"`
	Status      string            `json:"status"`
	StartedAt   string            `json:"started_at"`
	ListenAddr  string            `json:"listen_addr"`
	Components  map[string]string `json:"components"`
}

// Handler returns an http.Handler serving GET /health.
func Handler(state State) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		components := state.Components
		if components == nil {
			components = map[string]string{}
		}
		payload := Payload{
			OK:          true,
			PID:         state.PID,
			WorkspaceID: state.WorkspaceID,
			Status:      "running",
			StartedAt:   state.StartedAt.Format(time.RFC3339),
			ListenAddr:  state.ListenAddr,
			Components:  components,
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(payload)
	})
	return mux
}
