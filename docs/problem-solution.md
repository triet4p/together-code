# Together-code — PROBLEM, USE CASES & SOLUTION

> Tài liệu đặc tả đích (permanent). Ghi lại vấn đề, hai mục tiêu tối cao, giải pháp/quyết định cuối cùng cho từng use case, kiến trúc hệ thống và quy trình phát triển–chất lượng. Tài liệu chỉ ghi quyết định cuối cùng; mọi thay đổi quyết định sau này phải được chủ dự án phê duyệt và ghi lại kèm lý do.

## PROBLEM

Cách quản lý công việc hiện tại của agent dựa trên plan/handoff dạng markdown phi cấu trúc, dẫn tới các vấn đề:

- **Quản lý tiến độ thủ công, dễ sai lệch**: muốn tick `done` phải đọc/sửa cả file markdown; nhiều agent cùng sửa một file dễ xung đột; theo dõi tiến độ phải làm thủ công bằng markdown nên không có nguồn sự thật đáng tin cậy.
- **Hỏi–đáp đồng bộ chặn cả phiên**: tool ask đồng bộ block toàn bộ phiên khi owner vắng mặt, không có cách trả lời từ xa và không có cơ chế chờ hiệu quả.
- **Không có danh tính và sức khỏe tập trung**: agent/subagent không có danh tính, roster hay health tập trung nên không biết ai đang chạy, ai đã dừng, ai cần chú ý.
- **Không có đường quản lý từ xa**: owner không thể theo dõi tiến độ, trả lời câu hỏi hay gửi yêu cầu vào phiên đang mở từ điện thoại.

## Mục tiêu tối cao

Hai mục tiêu là đích cuối, không phải đích trung gian:

1. **Quản lý tiến độ cho agent** (progress management)
2. **Quản lý từ xa** (remote management)

### Không thuộc đích

- Clone Slack/chat chung
- Clone Jira/Azure DevOps
- Terminal từ xa
- Computer-use làm đường thường quy

### Định vị sản phẩm

Together-code là đặc tả của sản phẩm hoàn chỉnh theo tầm nhìn đã chốt. Mục tiêu cuối cùng không bao giờ là MVP; không có phạm vi thu hẹp hay bản dùng tạm làm đích (quyết định đã ghi tại `.agents/memory/decisions.md`). Thứ tự thi công chỉ theo phụ thuộc và rủi ro.

---

## UC1 — Quản lý tiến độ (progress management)

**Bối cảnh**: owner và các agent cần một nguồn sự thật duy nhất cho tiến độ của mọi project — trạng thái task, phụ thuộc, người làm, lịch sử thay đổi — và cách đóng task không cần sửa markdown.

### SOLUTION — UC1

- **Nguồn sự thật duy nhất là DB**: tiến độ của MỌI project quản lý tập trung trên DB (Supabase cloud). DB lưu cấu trúc plan, task DAG/phụ thuộc, state machine `pending → ready → in_progress → in_review → done/blocked`, assignee, timestamp và activity event log làm audit history.
- **Ranh giới dữ liệu của DB**: DB chỉ chứa dữ liệu quản lý vận hành — plans/tasks state, questions/answers điều phối, inbox, registry workspace/agent, events và tham chiếu evidence. DB tuyệt đối không chứa code, không chứa transcript, không chứa thân file evidence/handoff. File evidence và handoff ở lại local; DB chỉ giữ link/id/digest tham chiếu.
- **Danh tính và sức khỏe agent**: agent/subagent tự đăng ký danh tính qua extension (`session_start`) + heartbeat. Mất tín hiệu hoặc `session_shutdown` → trạng thái `stale`/`attention_needed`. Không bao giờ suy diễn `done` từ sự im lặng.
- **Đóng task bằng một tool call**: đóng task là MỘT tool call (`tc_task_done` trước final message); không đọc/sửa markdown để tick. Trạng thái `blocked` phải khai báo trạng thái + lý do/next action tường minh.
- **Danh tính hai tầng**:
  - `workspace_id`: ổn định, do together-code sinh, lưu ở file local gitignore trong thư mục làm việc (theo folder + máy).
  - `session_id`: do OMP cấp qua `ctx.sessionManager.getSessionId()`, ephemeral, đăng ký lại mỗi `session_start` (kể cả sau `/new`).
  - Điện thoại chọn workspace theo tên; daemon so khớp/định tuyến phía server. Session khác không bao giờ nhận nội dung (chỉ nhận response rỗng khi hết timeout long-poll). Chỉ main session nhận tin nhắn ngoài.

---

## UC2 — Quản lý từ xa (remote management)

**Bối cảnh**: owner dùng điện thoại để theo dõi tiến độ mọi project, trả lời câu hỏi agent đang chờ và gửi yêu cầu mới vào phiên đang mở, kể cả khi không ngồi trước PC.

### SOLUTION — UC2

- **Đường đi end-to-end**: điện thoại PWA ↔ Supabase ↔ daemon trên PC ↔ extension trong OMP ↔ agent. Không remote access trực tiếp vào máy và không mở cổng inbound: daemon chủ động nối ra Supabase bằng Realtime websocket.
- **`tc_ask` là blocking tool**: agent chờ trong cùng lượt vì sau đó không còn gì để làm tiếp; chờ 0 token (tiến trình chờ, LLM không chạy); timeout là tùy chọn theo từng câu hỏi; thao tác abort của OMP giải phóng lượt chờ sạch, câu hỏi vẫn còn trên DB. Subagent vướng thì báo main qua `tc_block`, main quyết định dùng `tc_ask`.
- **Tin nhắn từ điện thoại**: vào queue → daemon poll/push → extension forward vào phiên đang mở bằng MỘT cửa duy nhất: `pi.sendUserMessage(text, {attribution:"agent"})`, kể cả khi agent đã idle sau khi xong việc (phiên còn mở thì lượt mới tự mở). Tin thuần trạng thái không vào queue này mà chỉ hiển thị trên dashboard. Ack theo `event_id` sau khi xử lý; giao nhận at-least-once + khử trùng phía nhận.
- **Compact**: do OMP tự động đảm nhiệm (ngưỡng context/idle/mid-turn). Extension nghe `auto_compaction_*` để báo trạng thái và `session_before_compact` để giữ các ID quan trọng (work/task/session) qua compact.

---

## Kiến trúc hệ thống đã chốt

### Thành phần

1. **Daemon (Go) — ngoài OMP**: 1 process/workspace, chạy dạng named service detached, sống qua cả khi đóng OMP. Canh Supabase bằng Realtime WebSocket tự triển khai theo giao thức gốc (không phụ thuộc SDK Supabase: wss endpoint + `phx_join` `postgres_changes` lọc theo `workspace_id`, heartbeat, reconnect/backoff), fallback PostgREST thưa (15–30s, backoff + jitter, tôn trọng quota). Giữ queue/dedup/ack/heartbeat. Credential nằm ở daemon; token scoped theo workspace (không dùng service_role key toàn quyền trên máy người dùng).
2. **Extension (TypeScript) — mỏng, trong OMP, kèm skill**: `session_start` đảm bảo daemon (probe localhost, chết mới spawn, idempotent), đăng ký `session_id`; vòng lặp nền nhỏ (`startAsyncJob`) lắng nghe daemon; các tool `tc_*` proxy qua localhost (agent không chạm Supabase trực tiếp); hooks vòng đời (`session_shutdown` báo offline, compaction); skill dạy agent khi nào gọi tool. Agent/model tuyệt đối không tự poll bằng LLM.
3. **Phone PWA (TypeScript)**: dashboard mọi project, bảng task, nhận/trả lời `tc_ask`, gửi inbox, picker workspace, cảnh báo agent offline/stale.
4. **Supabase**: Postgres là sole source of truth cho tiến độ mọi project + Realtime + Auth/RLS.

### Transport daemon ↔ extension

- HTTP long-poll trên localhost (~25s/request), bind `127.0.0.1`, token file trong `.tmp/` của workspace (gitignore) chống trình duyệt độc hại gọi vào.
- Event envelope dùng chung: `{seq, event_id, kind, payload}` để truyền tải thay đổi mà không phá semantics.
- Daemon đảm bảo 1 instance/workspace (lock/port); tool `tc_*` tự spawn lại daemon khi daemon chết giữa phiên.

### Ngôn ngữ

- Go cho daemon (RAM thấp, binary tĩnh cross-platform).
- TypeScript cho extension (bắt buộc vì OMP nạp TS/JS) và web PWA (tái sử dụng PC + phone).
- SQL migrations cho schema.

### Bảo mật

- Token thiết bị/workspace scoped, revoke được.
- RLS trên Supabase.
- Secret không lộ qua log.
- Không có remote shell/terminal trong sản phẩm.

---

## Quy trình phát triển & chất lượng

### Workflow nền

- Làm việc chính với `agent-workflow` + `aw-swe`: Main/planner/worker/reviewer/operator tách gate.
- Scope manifest đọc tại approved ref.
- Receipt là canonical freeze/evidence carrier (candidate → review → checkpoint); machine verdict ≠ reviewer PASS ≠ checkpoint.
- Route Light/Full do caller giao.

### Trạng thái repo

- Repo đã connect GitHub origin (`triet4p/together-code`); `main` chưa có commit — bootstrap base commit là bước đầu khi vào plan, push cần quyền riêng.
- Repo hiện trống, chỉ có `.agents/memory/decisions.md` (untracked); không có code nào để mô tả — tài liệu này là đặc tả đích.

### Lint Go — đường 2 qua aw-swe plugin

- `aw-swe` chưa hỗ trợ Go; chủ dự án đã chốt đường 2: custom rule qua `aw-swe` PLUGIN bọc `golangci-lint`.
- Plugin khai báo ở base (commit vào repo).
- Deterministic: pin version, config `.golangci.yml` commit trong repo, output chuẩn hóa.
- Chạy qua `aw-swe plugin test` (chạy 2 lần cho kết quả giống hệt) và nằm trong verdict của `aw-swe check --protected-inputs`.

### Conventions

- Ở `AGENTS.md` root: stdlib-first, lỗi `%w`, `context`, không panic ở đường daemon, log không lộ secret, file ≤800 dòng, không phase-id trong code, không absolute path.
- Worker brief luôn chỉ tên file này.

---

## Điểm cần kiểm chứng khi thi công

Các cơ chế kỹ thuật chưa có bằng chứng thực thi; cần kiểm chứng trong lúc thi công (không phải phương án thay thế):

- Extension spawn/adopt daemon dạng named service từ `session_start`.
- Race khi nhiều phiên đảm bảo daemon đồng thời.
- `fetch`/long-poll trong runtime extension.
- Phân biệt main session vs subagent session trong extension.
- Gửi tin khi composer còn chữ dở.
- Chi tiết payload/reconnect của Realtime protocol khi tự triển khai.
- Cơ chế cấp token scoped cho daemon.
- Determinism/timeout của plugin `golangci-lint`.
