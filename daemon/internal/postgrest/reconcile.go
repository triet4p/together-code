// Changed-rows reads for the sparse reconciliation poller.
//
// ListChanged pages one workspace-scoped table by its (updated_at, id)
// cursor tuple: rows strictly after the cursor, oldest first. Every
// workspace table carries updated_at (maintained by trigger) plus a
// bigint id primary key, so the tuple is a monotonic cursor that cannot
// skip a row: a later row always sorts after an earlier cursor, and a
// row updated again re-enters the scan at its new updated_at.
//
// Retry ownership: this read goes through the same per-request retry
// (capped exponential backoff on transient failures) as every other
// client call. Pass-level cadence and backoff between polls belong to
// the caller, so a failing backend is retried per request a bounded
// number of times and then left alone until the next poll.
package postgrest

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// Cursor is one table's reconciliation position: the (updated_at, id)
// tuple of the last fully processed row.
type Cursor struct {
	UpdatedAt time.Time
	ID        int64
}

// changedTables is the allowlist of tables ListChanged may read. Each
// entry is workspace-scoped and carries the updated_at trigger column.
var changedTables = map[string]bool{
	"agents":            true,
	"plans":             true,
	"tasks":             true,
	"task_dependencies": true,
	"questions":         true,
	"inbox":             true,
	"events":            true,
}

// ListChanged returns up to limit rows of table in one workspace that
// sort strictly after after, ordered by (updated_at, id) ascending.
// With hasCursor false the scan starts at the oldest row. Rows are
// decoded as generic maps (numbers as json.Number) so callers derive
// queue identities from the same representations the Realtime path
// carries.
func (c *Client) ListChanged(ctx context.Context, table, workspaceID string, after Cursor, hasCursor bool, limit int) ([]map[string]any, error) {
	table = strings.TrimSpace(table)
	if !changedTables[table] {
		return nil, fmt.Errorf("postgrest: changed-rows table %q is not allowlisted: %w", table, ErrInvalidConfig)
	}
	ws := strings.TrimSpace(workspaceID)
	if ws == "" {
		return nil, fmt.Errorf("postgrest: changed-rows workspace_id is required: %w", ErrInvalidConfig)
	}
	if hasCursor && after.UpdatedAt.IsZero() {
		return nil, fmt.Errorf("postgrest: changed-rows cursor updated_at is required: %w", ErrInvalidConfig)
	}
	q := workspaceQuery(ws)
	if hasCursor {
		ts := after.UpdatedAt.UTC().Format(time.RFC3339Nano)
		q.Set("or", fmt.Sprintf("(updated_at.gt.%s,and(updated_at.eq.%s,id.gt.%d))", ts, ts, after.ID))
	}
	q.Set("order", "updated_at.asc,id.asc")
	q.Set("limit", strconv.Itoa(clampLimit(limit)))
	respBody, err := c.doReturning(ctx, http.MethodGet, table, q.Encode(), nil, "")
	if err != nil {
		return nil, err
	}
	dec := json.NewDecoder(bytes.NewReader(respBody))
	dec.UseNumber()
	var rows []map[string]any
	if err := dec.Decode(&rows); err != nil {
		return nil, fmt.Errorf("postgrest: decode %s changed rows: %w", table, ErrTransport)
	}
	if rows == nil {
		rows = []map[string]any{}
	}
	return rows, nil
}
