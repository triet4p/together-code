package proxy_test

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"

	"togethercode/daemon/internal/postgrest"
	"togethercode/daemon/internal/proxy"
)

const hex64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

func TestCreateTaskWithEvidenceRefsAndAudit(t *testing.T) {
	svc, mock := newService(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		switch r.URL.Path {
		case "/rest/v1/tasks":
			respond(w, 201, taskJSON(7, "pending"))
		case "/rest/v1/events":
			respond(w, 201, ``)
		default:
			respond(w, 404, `{}`)
		}
	})
	row, err := svc.CreateTask(context.Background(), proxy.CreateTaskInput{
		Title:           "Write docs",
		EvidenceLink:    strPtr("https://example.invalid/evidence/7"),
		EvidenceRefID:   strPtr("ev-7"),
		EvidenceDigest:  strPtr("sha256:" + hex64),
		AssigneeAgentID: strPtr("agent-1"),
	})
	if err != nil {
		t.Fatalf("CreateTask: %v", err)
	}
	if row.ID != 7 || row.State != "pending" {
		t.Fatalf("created row: %+v", row)
	}
	reqs := mock.requests()
	if len(reqs) != 2 || reqs[0].method != http.MethodPost || reqs[0].path != "/rest/v1/tasks" {
		t.Fatalf("requests: %+v", reqs)
	}
	body := decodeBody(t, reqs[0].body)
	for _, key := range []string{"evidence_link", "evidence_ref_id", "evidence_digest", "assignee_agent_id", "title", "state", "workspace_id"} {
		if _, ok := body[key]; !ok {
			t.Fatalf("insert body missing %s: %v", key, body)
		}
	}
	for key := range body {
		if strings.Contains(key, "body") || strings.Contains(key, "transcript") || strings.Contains(key, "content") || strings.Contains(key, "code") {
			t.Fatalf("insert body carries non-reference column %s: %v", key, body)
		}
	}
	events := eventRequests(t, mock)
	if len(events) != 1 || events[0]["kind"] != "task.created" {
		t.Fatalf("events: %v", events)
	}
}

func TestEvidenceBodyShapedAndOversizeRejectedNoWrites(t *testing.T) {
	svc, mock := newService(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		respond(w, 500, `{}`)
	})
	ctx := context.Background()
	cases := []proxy.CreateTaskInput{
		{Title: "x", EvidenceLink: strPtr("first line\nsecond line transcript")},
		{Title: "x", EvidenceLink: strPtr("https://example.invalid/" + strings.Repeat("a", 2100))},
		{Title: "x", EvidenceRefID: strPtr("ref with spaces")},
		{Title: "x", EvidenceRefID: strPtr(strings.Repeat("r", 300))},
		{Title: "x", EvidenceDigest: strPtr("not-a-digest")},
		{Title: "x", EvidenceDigest: strPtr("zzzz" + hex64[:60])},
		{Title: "x", EvidenceLink: strPtr("https://example.invalid/a b")},
	}
	for i, in := range cases {
		if _, err := svc.CreateTask(ctx, in); !errors.Is(err, proxy.ErrInvalid) {
			t.Fatalf("case %d: err = %v, want ErrInvalid", i, err)
		}
	}
	if len(mock.requests()) != 0 {
		t.Fatalf("rejected evidence issued requests: %+v", mock.requests())
	}
}

// TestEvidenceDigestPrefixed128HexAccepted pins the digest length
// rule: the 128-char cap applies to the hex part after the
// optional algorithm prefix, and the whole value is bounded at
// 149 chars (longest prefix + separator + longest hex part). A
// 128-hex digest carrying a "sha512:" prefix (135 chars total)
// is therefore valid, while an over-long hex part or an
// over-total value is rejected before any write.
func TestEvidenceDigestPrefixed128HexAcceptedAndCapsEnforced(t *testing.T) {
	hex128 := strings.Repeat("ab", 64)
	svc, mock := newService(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		switch r.URL.Path {
		case "/rest/v1/tasks":
			respond(w, 201, taskJSON(7, "pending"))
		case "/rest/v1/events":
			respond(w, 201, ``)
		default:
			respond(w, 404, `{}`)
		}
	})
	ctx := context.Background()
	for _, digest := range []string{
		"sha512:" + hex128,
		strings.Repeat("a", 20) + ":" + hex128,
		hex128,
	} {
		if _, err := svc.CreateTask(ctx, proxy.CreateTaskInput{Title: "x", EvidenceDigest: strPtr(digest)}); err != nil {
			t.Fatalf("valid digest %q... (%d chars): %v", digest[:min(len(digest), 12)], len(digest), err)
		}
	}
	before := len(mock.requests())
	for _, digest := range []string{
		strings.Repeat("a", 129),
		"sha512:" + strings.Repeat("a", 129),
		strings.Repeat("a", 21) + ":" + hex128,
	} {
		if _, err := svc.CreateTask(ctx, proxy.CreateTaskInput{Title: "x", EvidenceDigest: strPtr(digest)}); !errors.Is(err, proxy.ErrInvalid) {
			t.Fatalf("oversize digest (%d chars): err = %v, want ErrInvalid", len(digest), err)
		}
	}
	if len(mock.requests()) != before {
		t.Fatalf("rejected digests issued requests: %+v", mock.requests()[before:])
	}
}

func TestCreateBlockedRequiresReasonAndEntryStateRules(t *testing.T) {
	svc, mock := newService(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		respond(w, 500, `{}`)
	})
	ctx := context.Background()
	if _, err := svc.CreateTask(ctx, proxy.CreateTaskInput{Title: "x", State: "blocked"}); !errors.Is(err, proxy.ErrInvalid) {
		t.Fatalf("blocked create without reason: %v", err)
	}
	if _, err := svc.CreateTask(ctx, proxy.CreateTaskInput{Title: "x", State: "blocked", BlockedReason: strPtr("why")}); !errors.Is(err, proxy.ErrInvalid) {
		t.Fatalf("blocked create with reason only: %v", err)
	}
	if _, err := svc.CreateTask(ctx, proxy.CreateTaskInput{Title: "x", State: "blocked", BlockedNextAction: strPtr("do x")}); !errors.Is(err, proxy.ErrInvalid) {
		t.Fatalf("blocked create with next action only: %v", err)
	}
	if _, err := svc.CreateTask(ctx, proxy.CreateTaskInput{Title: "x", State: "done"}); !errors.Is(err, proxy.ErrInvalidTransition) {
		t.Fatalf("create in done: %v", err)
	}
	if _, err := svc.CreateTask(ctx, proxy.CreateTaskInput{Title: "x", BlockedReason: strPtr("why")}); !errors.Is(err, proxy.ErrInvalid) {
		t.Fatalf("blocked fields on pending create: %v", err)
	}
	if len(mock.requests()) != 0 {
		t.Fatalf("rejected creates issued requests: %+v", mock.requests())
	}
}

func TestValidTransitionToDoneInOneCall(t *testing.T) {
	svc, mock := newService(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/rest/v1/tasks":
			respond(w, 200, taskJSON(7, "in_review"))
		case r.Method == http.MethodPatch && r.URL.Path == "/rest/v1/tasks":
			respond(w, 200, taskJSON(7, "done"))
		case r.URL.Path == "/rest/v1/events":
			respond(w, 201, ``)
		default:
			respond(w, 404, `{}`)
		}
	})
	row, err := svc.UpdateTask(context.Background(), 7, proxy.UpdateTaskInput{
		State:          strPtr("done"),
		EvidenceDigest: strPtr(hex64),
	})
	if err != nil {
		t.Fatalf("UpdateTask: %v", err)
	}
	if row.State != "done" {
		t.Fatalf("row state %q", row.State)
	}
	var patch recorded
	for _, r := range mock.requests() {
		if r.method == http.MethodPatch {
			patch = r
		}
	}
	if patch.method == "" {
		t.Fatal("no PATCH issued")
	}
	if !strings.Contains(patch.query, "state=eq.in_review") {
		t.Fatalf("patch query %q missing state guard", patch.query)
	}
	body := decodeBody(t, patch.body)
	if body["state"] != "done" || body["evidence_digest"] != hex64 {
		t.Fatalf("patch body: %v", body)
	}
	events := eventRequests(t, mock)
	if len(events) != 1 || events[0]["kind"] != "task.transitioned" {
		t.Fatalf("events: %v", events)
	}
	payload, _ := events[0]["payload"].(map[string]any)
	if payload["from_state"] != "in_review" || payload["to_state"] != "done" {
		t.Fatalf("audit payload: %v", payload)
	}
}

func TestInvalidTransitionRejectedNoWriteIssued(t *testing.T) {
	svc, mock := newService(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		if r.Method == http.MethodGet {
			respond(w, 200, taskJSON(7, "pending"))
			return
		}
		respond(w, 500, `{}`)
	})
	_, err := svc.UpdateTask(context.Background(), 7, proxy.UpdateTaskInput{State: strPtr("in_progress")})
	if !errors.Is(err, proxy.ErrInvalidTransition) {
		t.Fatalf("err = %v, want ErrInvalidTransition", err)
	}
	if len(mock.writes()) != 0 {
		t.Fatalf("invalid transition issued writes: %+v", mock.writes())
	}
	if len(mock.requests()) != 1 {
		t.Fatalf("requests = %d, want the single validation GET", len(mock.requests()))
	}
}

func TestBlockedLifecycleExplicitReasonClearedOnUnblock(t *testing.T) {
	state := "in_progress"
	svc, mock := newService(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		switch {
		case r.Method == http.MethodGet:
			if state == "blocked" {
				respond(w, 200, blockedTaskJSON(7))
			} else {
				respond(w, 200, taskJSON(7, state))
			}
		case r.Method == http.MethodPatch:
			b := decodeBody(t, body)
			if b["state"] == "blocked" {
				state = "blocked"
				respond(w, 200, blockedTaskJSON(7))
			} else {
				state = "ready"
				respond(w, 200, taskJSON(7, "ready"))
			}
		case r.URL.Path == "/rest/v1/events":
			respond(w, 201, ``)
		default:
			respond(w, 404, `{}`)
		}
	})
	ctx := context.Background()
	// Blocked without reason: rejected, no write.
	if _, err := svc.UpdateTask(ctx, 7, proxy.UpdateTaskInput{State: strPtr("blocked")}); !errors.Is(err, proxy.ErrInvalid) {
		t.Fatalf("blocked without reason: %v", err)
	}
	if len(mock.writes()) != 0 {
		t.Fatalf("blocked-without-reason issued writes: %+v", mock.writes())
	}
	// Blocked with only one of the two explicit fields: rejected,
	// no write. Entering blocked needs both reason and next action.
	if _, err := svc.UpdateTask(ctx, 7, proxy.UpdateTaskInput{State: strPtr("blocked"), BlockedReason: strPtr("why")}); !errors.Is(err, proxy.ErrInvalid) {
		t.Fatalf("blocked with reason only: %v", err)
	}
	if _, err := svc.UpdateTask(ctx, 7, proxy.UpdateTaskInput{State: strPtr("blocked"), BlockedNextAction: strPtr("do x")}); !errors.Is(err, proxy.ErrInvalid) {
		t.Fatalf("blocked with next action only: %v", err)
	}
	if len(mock.writes()) != 0 {
		t.Fatalf("single-field blocked issued writes: %+v", mock.writes())
	}
	// Blocked with explicit reason + next action: accepted.
	row, err := svc.UpdateTask(ctx, 7, proxy.UpdateTaskInput{
		State:             strPtr("blocked"),
		BlockedReason:     strPtr("waiting on vendor"),
		BlockedNextAction: strPtr("ping vendor tomorrow"),
	})
	if err != nil {
		t.Fatalf("block with reason: %v", err)
	}
	if row.State != "blocked" {
		t.Fatalf("row state %q", row.State)
	}
	// Unblock clears the stored block context in the same patch.
	row, err = svc.UpdateTask(ctx, 7, proxy.UpdateTaskInput{State: strPtr("ready")})
	if err != nil {
		t.Fatalf("unblock: %v", err)
	}
	if row.State != "ready" {
		t.Fatalf("row state %q", row.State)
	}
	var patches []map[string]any
	for _, r := range mock.requests() {
		if r.method == http.MethodPatch {
			patches = append(patches, decodeBody(t, r.body))
		}
	}
	if len(patches) != 2 {
		t.Fatalf("patches = %d, want 2: %v", len(patches), patches)
	}
	if patches[0]["blocked_reason"] != "waiting on vendor" || patches[0]["blocked_next_action"] != "ping vendor tomorrow" {
		t.Fatalf("block patch: %v", patches[0])
	}
	if patches[1]["blocked_reason"] != nil || patches[1]["blocked_next_action"] != nil {
		t.Fatalf("unblock patch must clear block fields: %v", patches[1])
	}
	if got := len(eventRequests(t, mock)); got != 2 {
		t.Fatalf("audit events = %d, want 2", got)
	}
}

func TestDoneTaskFrozenAndNoopUpdate(t *testing.T) {
	svc, mock := newService(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		if r.Method == http.MethodGet {
			respond(w, 200, taskJSON(7, "done"))
			return
		}
		respond(w, 500, `{}`)
	})
	_, err := svc.UpdateTask(context.Background(), 7, proxy.UpdateTaskInput{Title: strPtr("new title")})
	if !errors.Is(err, proxy.ErrInvalidTransition) {
		t.Fatalf("done update: %v", err)
	}
	if len(mock.writes()) != 0 {
		t.Fatalf("done update issued writes: %+v", mock.writes())
	}
}

func TestNonStateUpdateAuditsTaskUpdated(t *testing.T) {
	svc, mock := newService(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		switch {
		case r.Method == http.MethodGet:
			respond(w, 200, taskJSON(7, "ready"))
		case r.Method == http.MethodPatch:
			respond(w, 200, taskJSON(7, "ready"))
		case r.URL.Path == "/rest/v1/events":
			respond(w, 201, ``)
		default:
			respond(w, 404, `{}`)
		}
	})
	if _, err := svc.UpdateTask(context.Background(), 7, proxy.UpdateTaskInput{AssigneeAgentID: strPtr("agent-2")}); err != nil {
		t.Fatalf("UpdateTask: %v", err)
	}
	events := eventRequests(t, mock)
	if len(events) != 1 || events[0]["kind"] != "task.updated" {
		t.Fatalf("events: %v", events)
	}
}

func TestConcurrentTransitionSurfacesConflict(t *testing.T) {
	gets := 0
	svc, _ := newService(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		switch {
		case r.Method == http.MethodGet:
			gets++
			respond(w, 200, taskJSON(7, "in_progress"))
		case r.Method == http.MethodPatch:
			respond(w, 200, `[]`) // state guard missed: row moved concurrently
		default:
			respond(w, 404, `{}`)
		}
	})
	_, err := svc.UpdateTask(context.Background(), 7, proxy.UpdateTaskInput{State: strPtr("in_review")})
	if !errors.Is(err, proxy.ErrConflict) {
		t.Fatalf("err = %v, want ErrConflict", err)
	}
	if gets != 2 {
		t.Fatalf("validation GET + distinguishing GET = %d, want 2", gets)
	}
}

func TestAuditFailureSurfacesTypedUpstreamError(t *testing.T) {
	svc, mock := newService(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		switch r.URL.Path {
		case "/rest/v1/tasks":
			if r.Method == http.MethodGet {
				respond(w, 200, taskJSON(7, "ready"))
			} else {
				respond(w, 200, taskJSON(7, "in_progress"))
			}
		case "/rest/v1/events":
			respond(w, 500, `{"message":"boom secret-token-should-not-matter"}`)
		default:
			respond(w, 404, `{}`)
		}
	})
	_, err := svc.UpdateTask(context.Background(), 7, proxy.UpdateTaskInput{State: strPtr("in_progress")})
	if err == nil {
		t.Fatal("audit failure must surface")
	}
	if !errors.Is(err, postgrest.ErrHTTPStatus) {
		t.Fatalf("err = %v, want it to wrap ErrHTTPStatus", err)
	}
	if mock.countPath("/rest/v1/events") == 0 {
		t.Fatal("event append was never attempted")
	}
}

func TestAddDependencySelfDuplicateCycleAndHappyPath(t *testing.T) {
	ctx := context.Background()
	// Self-edge: rejected before any store call.
	svc0, mock0 := newService(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		respond(w, 500, `{}`)
	})
	if _, err := svc0.AddDependency(ctx, 7, proxy.AddDependencyInput{DependsOnTaskID: 7}); !errors.Is(err, proxy.ErrInvalid) {
		t.Fatalf("self edge: %v", err)
	}
	if len(mock0.requests()) != 0 {
		t.Fatalf("self edge issued requests: %+v", mock0.requests())
	}

	// Cycle: 9 already depends on 7, so 7 -> 9 would close a cycle.
	svc, mock := newService(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/rest/v1/tasks":
			respond(w, 200, taskJSON(9, "ready"))
		case r.Method == http.MethodGet && r.URL.Path == "/rest/v1/task_dependencies":
			respond(w, 200, `[{"id":1,"workspace_id":"ws-1","task_id":9,"depends_on_task_id":7,"created_at":"2026-12-20T09:00:00Z","updated_at":"2026-12-20T09:00:00Z"}]`)
		default:
			respond(w, 500, `{}`)
		}
	})
	if _, err := svc.AddDependency(ctx, 7, proxy.AddDependencyInput{DependsOnTaskID: 9}); !errors.Is(err, proxy.ErrConflict) {
		t.Fatalf("cycle edge: %v", err)
	}
	if mock.countPath("/rest/v1/task_dependencies") != 1 { // the list GET only
		t.Fatalf("cycle edge must not POST; requests: %+v", mock.requests())
	}

	// Duplicate: edge already listed.
	svc2, mock2 := newService(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/rest/v1/tasks":
			respond(w, 200, taskJSON(9, "ready"))
		case r.Method == http.MethodGet && r.URL.Path == "/rest/v1/task_dependencies":
			respond(w, 200, `[{"id":1,"workspace_id":"ws-1","task_id":7,"depends_on_task_id":9,"created_at":"2026-12-20T09:00:00Z","updated_at":"2026-12-20T09:00:00Z"}]`)
		default:
			respond(w, 500, `{}`)
		}
	})
	if _, err := svc2.AddDependency(ctx, 7, proxy.AddDependencyInput{DependsOnTaskID: 9}); !errors.Is(err, proxy.ErrConflict) {
		t.Fatalf("duplicate edge: %v", err)
	}
	posts := 0
	for _, r := range mock2.requests() {
		if r.method == http.MethodPost {
			posts++
		}
	}
	if posts != 0 {
		t.Fatalf("duplicate edge issued %d POSTs", posts)
	}

	// Happy path: insert + audit.
	svc3, mock3 := newService(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/rest/v1/tasks":
			respond(w, 200, taskJSON(9, "ready"))
		case r.Method == http.MethodGet && r.URL.Path == "/rest/v1/task_dependencies":
			respond(w, 200, `[]`)
		case r.Method == http.MethodPost && r.URL.Path == "/rest/v1/task_dependencies":
			respond(w, 201, `[{"id":5,"workspace_id":"ws-1","task_id":7,"depends_on_task_id":9,"created_at":"2026-12-20T09:00:00Z","updated_at":"2026-12-20T09:00:00Z"}]`)
		case r.URL.Path == "/rest/v1/events":
			respond(w, 201, ``)
		default:
			respond(w, 404, `{}`)
		}
	})
	row, err := svc3.AddDependency(ctx, 7, proxy.AddDependencyInput{DependsOnTaskID: 9})
	if err != nil {
		t.Fatalf("AddDependency: %v", err)
	}
	if row.ID != 5 || row.TaskID != 7 || row.DependsOnTaskID != 9 {
		t.Fatalf("edge row: %+v", row)
	}
	events := eventRequests(t, mock3)
	if len(events) != 1 || events[0]["kind"] != "task.dependency_added" {
		t.Fatalf("events: %v", events)
	}
}

func TestReadsWorkspacePlansInboxAndTaskFilters(t *testing.T) {
	svc, mock := newService(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		switch r.URL.Path {
		case "/rest/v1/tasks":
			respond(w, 200, taskJSON(7, "ready"))
		case "/rest/v1/workspaces":
			respond(w, 200, `[{"id":"ws-1","display_name":"repo","created_at":"2026-12-20T09:00:00Z","updated_at":"2026-12-20T09:00:00Z"}]`)
		case "/rest/v1/plans":
			respond(w, 200, `[{"id":3,"workspace_id":"ws-1","title":"Roadmap","status":"active","created_at":"2026-12-20T09:00:00Z","updated_at":"2026-12-20T09:00:00Z"}]`)
		case "/rest/v1/inbox":
			respond(w, 200, `[{"id":4,"workspace_id":"ws-1","target_agent_id":null,"target_session_id":"sess-1","message":"hello","dedup_key":"k-1","status":"pending","delivered_at":null,"acked_at":null,"created_at":"2026-12-20T09:00:00Z","updated_at":"2026-12-20T09:00:00Z"}]`)
		default:
			respond(w, 404, `{}`)
		}
	})
	ctx := context.Background()
	tasks, err := svc.ListTasks(ctx, proxy.TaskFilter{State: "ready", AssigneeAgentID: "agent-1"})
	if err != nil || len(tasks) != 1 {
		t.Fatalf("ListTasks: %v rows=%d", err, len(tasks))
	}
	ws, err := svc.GetWorkspace(ctx)
	if err != nil || ws.ID != "ws-1" || ws.DisplayName != "repo" {
		t.Fatalf("GetWorkspace: %v %+v", err, ws)
	}
	plans, err := svc.ListPlans(ctx, "active", 0)
	if err != nil || len(plans) != 1 || plans[0].ID != 3 {
		t.Fatalf("ListPlans: %v %+v", err, plans)
	}
	plan, err := svc.GetPlan(ctx, 3)
	if err != nil || plan.Title != "Roadmap" {
		t.Fatalf("GetPlan: %v %+v", err, plan)
	}
	inbox, err := svc.ListInbox(ctx, "pending", 0)
	if err != nil || len(inbox) != 1 || inbox[0].DedupKey != "k-1" {
		t.Fatalf("ListInbox: %v %+v", err, inbox)
	}
	one, err := svc.GetInbox(ctx, 4)
	if err != nil || one.Message != "hello" {
		t.Fatalf("GetInbox: %v %+v", err, one)
	}
	var taskListQuery string
	for _, r := range mock.requests() {
		if r.path == "/rest/v1/tasks" && r.method == http.MethodGet && strings.Contains(r.query, "assignee_agent_id=eq.agent-1") {
			taskListQuery = r.query
		}
	}
	if !strings.Contains(taskListQuery, "state=eq.ready") {
		t.Fatalf("task list query = %q, want state filter", taskListQuery)
	}
	if _, err := svc.ListInbox(ctx, "bogus", 0); !errors.Is(err, proxy.ErrInvalid) {
		t.Fatalf("bogus inbox status: %v", err)
	}
}
