package postgrest

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"togethercode/daemon/internal/delivery"
)

// InboxEventIDPrefix marks delivery items derived from an inbox row:
// the queue identity for such a row is "inbox:<row id>", with the row's
// dedup_key carried alongside. Only those items have an inbox row whose
// status this client can persist.
const inboxEventIDPrefix = "inbox:"

// AckInbox marks the inbox row identified by (workspaceID, dedupKey)
// as acked, stamping acked_at. The row is matched in the query string
// so no other workspace's rows can be touched.
func (c *Client) AckInbox(ctx context.Context, workspaceID, dedupKey string, ackedAt time.Time) error {
	workspaceID = strings.TrimSpace(workspaceID)
	dedupKey = strings.TrimSpace(dedupKey)
	if workspaceID == "" {
		return fmt.Errorf("postgrest: ack inbox workspace_id is required: %w", errInvalidValue)
	}
	if dedupKey == "" {
		return fmt.Errorf("postgrest: ack inbox dedup_key is required: %w", errInvalidValue)
	}
	row := map[string]any{"status": delivery.StateAcked}
	if !ackedAt.IsZero() {
		row["acked_at"] = ackedAt.UTC().Format(time.RFC3339)
	}
	body, err := json.Marshal(row)
	if err != nil {
		return fmt.Errorf("postgrest: marshal inbox ack: %w", err)
	}
	query := url.Values{
		"workspace_id": {"eq." + workspaceID},
		"dedup_key":    {"eq." + dedupKey},
	}.Encode()
	return c.do(ctx, http.MethodPatch, "inbox", query, body, "return=minimal")
}

// PersistAck records a delivery ack in PostgREST for the transport's
// ack endpoint. Inbox-derived items (event identity "inbox:<row id>")
// patch their inbox row to acked; other deliveries (for example rows
// of the events table) have no inbox row to update and are a no-op,
// so their ack remains queue-local. An item without a workspace id or
// dedup key cannot be matched to a row and is likewise left
// unpersisted rather than patched against a guessed identity.
func (c *Client) PersistAck(ctx context.Context, item delivery.Item) error {
	if !strings.HasPrefix(item.EventID, inboxEventIDPrefix) {
		return nil
	}
	if strings.TrimSpace(item.WorkspaceID) == "" || strings.TrimSpace(item.DedupKey) == "" {
		return nil
	}
	return c.AckInbox(ctx, item.WorkspaceID, item.DedupKey, time.Now().UTC())
}
