package delivery

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"togethercode/daemon/internal/realtime"
)

// InboxEventID derives the stable event identity for an inbox row. The
// inbox table carries dedup_key and a bigint id but no event_id column,
// so the identity is built from the row id when present and falls back
// to the dedup key. Both the Realtime change path and the fallback poll
// derive it the same way, so the same row collapses to one queue item
// whichever path sees it first.
func InboxEventID(id any, dedupKey string) string {
	if s := renderScalar(id); s != "" {
		return "inbox:" + s
	}
	key := strings.TrimSpace(dedupKey)
	if key != "" {
		return "inbox:" + key
	}
	return ""
}

func renderScalar(v any) string {
	switch t := v.(type) {
	case nil:
		return ""
	case string:
		return strings.TrimSpace(t)
	case json.Number:
		return t.String()
	case float64:
		if t == float64(int64(t)) {
			return fmt.Sprintf("%d", int64(t))
		}
		return fmt.Sprintf("%v", t)
	case int64:
		return fmt.Sprintf("%d", t)
	case int:
		return fmt.Sprintf("%d", t)
	default:
		return ""
	}
}

func recordString(record map[string]any, key string) string {
	if record == nil {
		return ""
	}
	if s, ok := record[key].(string); ok {
		return strings.TrimSpace(s)
	}
	return renderScalar(record[key])
}

// MessageFromChange derives the enqueue input for one Realtime change
// event. Identity rules, in order:
//
//   - events table: the row's own event_id column is the identity (and
//     its device-side dedup falls back to it); kind comes from the row.
//   - inbox table: identity is InboxEventID(id, dedup_key) and the
//     dedup key is the row's dedup_key column, so a fallback poll of
//     the same row produces the identical input.
//   - any other table: identity is derived from table, row id, and the
//     row's updated_at version stamp when the record carries one, so
//     the sparse fallback poll of the same row version collapses into
//     the Realtime-delivered item. A DELETE carries the change type in
//     its identity even then: under full replica identity its old
//     record holds the deleted row's last updated_at, and stamping it
//     with the bare version would collide with that row's delivered
//     INSERT/UPDATE item and swallow the delete notification.
//     Redeliveries of the same DELETE derive the same stamp and still
//     dedupe against each other. Records without a usable updated_at
//     (for example a DELETE old-key record) fall back to table, row id,
//     change type, and commit timestamp, which is stable across a
//     redelivery of the same change.
//
// DELETE changes may carry only the old row key; the old record is
// consulted when the new record has no id.
func MessageFromChange(ev realtime.ChangeEvent) (EnqueueInput, error) {
	record := ev.Record
	if record == nil {
		record = ev.OldRecord
	}
	in := EnqueueInput{
		Source:      SourceRealtime,
		WorkspaceID: ev.WorkspaceID,
		Kind:        strings.TrimSpace(ev.Table),
	}
	if ev.Table != "" && ev.Type != "" {
		in.Kind = ev.Table + ":" + strings.ToLower(ev.Type)
	}

	switch ev.Table {
	case "events":
		in.EventID = recordString(record, "event_id")
		if kind := recordString(record, "kind"); kind != "" {
			in.Kind = kind
		}
		if payload, ok := record["payload"]; ok && payload != nil {
			raw, err := json.Marshal(payload)
			if err != nil {
				return EnqueueInput{}, fmt.Errorf("delivery: marshal event payload: %w", err)
			}
			in.Payload = raw
		}
	case "inbox":
		in.DedupKey = recordString(record, "dedup_key")
		in.EventID = InboxEventID(record["id"], in.DedupKey)
		in.TargetAgentID = recordString(record, "target_agent_id")
		in.TargetSession = recordString(record, "target_session_id")
		if raw, err := marshalRecord(record); err == nil {
			in.Payload = raw
		}
	default:
		id := ev.RecordID
		if id == "" {
			id = renderScalar(record["id"])
		}
		if id == "" {
			return EnqueueInput{}, fmt.Errorf("delivery: change for table %q has no record id", ev.Table)
		}
		if updated := recordString(record, "updated_at"); updated != "" {
			if t, perr := time.Parse(time.RFC3339Nano, updated); perr == nil {
				if strings.EqualFold(ev.Type, realtime.EventDelete) {
					in.EventID = fmt.Sprintf("%s:%s:%s@%d", ev.Table, id, strings.ToLower(ev.Type), t.UnixNano())
				} else {
					in.EventID = fmt.Sprintf("%s:%s@%d", ev.Table, id, t.UnixNano())
				}
				if raw, err := marshalRecord(record); err == nil {
					in.Payload = raw
				}
				return in, nil
			}
		}
		ts := ""
		if !ev.CommitTimestamp.IsZero() {
			ts = fmt.Sprintf("@%d", ev.CommitTimestamp.UnixNano())
		}
		in.EventID = fmt.Sprintf("%s:%s:%s%s", ev.Table, id, strings.ToLower(ev.Type), ts)
		if raw, err := marshalRecord(record); err == nil {
			in.Payload = raw
		}
	}

	if strings.TrimSpace(in.EventID) == "" {
		return EnqueueInput{}, fmt.Errorf("delivery: change for table %q yields no event identity", ev.Table)
	}
	return in, nil
}

func marshalRecord(record map[string]any) (json.RawMessage, error) {
	if record == nil {
		return nil, nil
	}
	return json.Marshal(record)
}

// EnqueueChange derives and enqueues the message for one change event.
func (q *Queue) EnqueueChange(ev realtime.ChangeEvent) (Item, bool, error) {
	in, err := MessageFromChange(ev)
	if err != nil {
		return Item{}, false, err
	}
	return q.Enqueue(in)
}

// InboxInput derives the enqueue input for one inbox row seen by the
// fallback poll, in the exact shape Enqueue expects. Rows are maps as
// decoded from PostgREST JSON.
func InboxInput(row map[string]any) EnqueueInput {
	dedupKey := recordString(row, "dedup_key")
	return EnqueueInput{
		EventID:       InboxEventID(row["id"], dedupKey),
		DedupKey:      dedupKey,
		Kind:          recordString(row, "kind"),
		WorkspaceID:   recordString(row, "workspace_id"),
		Source:        SourceFallback,
		TargetAgentID: recordString(row, "target_agent_id"),
		TargetSession: recordString(row, "target_session_id"),
		Payload:       mustMarshal(row),
	}
}

func mustMarshal(v any) json.RawMessage {
	raw, err := json.Marshal(v)
	if err != nil {
		return nil
	}
	return raw
}

// Consume drains a Realtime dispatch channel into the queue until ctx
// is cancelled, so the subscriber's read loop never blocks on queue
// work beyond a short mutex-protected enqueue. A signal on reconcile
// (dispatch overflow upstream) invokes onReconcile when set; the queue
// itself only records the enqueue outcome of each dispatched change.
// Derivation or enqueue errors are logged (message content is never
// logged beyond table/type identifiers) and never stop consumption.
func (q *Queue) Consume(ctx context.Context, events <-chan realtime.ChangeEvent, reconcile <-chan struct{}, onReconcile func(), logger *slog.Logger) error {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-reconcile:
			if onReconcile != nil {
				onReconcile()
			}
		case ev, open := <-events:
			if !open {
				return nil
			}
			item, inserted, err := q.EnqueueChange(ev)
			if err != nil {
				logger.Warn("delivery enqueue from change failed",
					"table", ev.Table, "type", ev.Type, "error", err.Error())
				continue
			}
			logger.Info("delivery change enqueued",
				"table", ev.Table, "type", ev.Type,
				"event_id", item.EventID, "inserted", inserted, "seq", item.Seq)
		}
	}
}
