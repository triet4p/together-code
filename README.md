# together-code

> **ARCHIVED** — Repo này đã dừng phát triển và được lưu trữ (read-only trên GitHub).
> Định hướng sản phẩm đã thay đổi; công việc tiếp nối sẽ nằm ở một repo mới với tên/scope mới.
> Code và bằng chứng tại đây được giữ lại làm tài liệu tham khảo (reference implementation đã chứng minh ở mức M3).

## Mục đích ban đầu

Control plane cho agent với hai mục tiêu tối cao:

1. **Quản lý tiến độ (UC1)** — nguồn sự thật duy nhất trên Supabase Postgres cho
   plans/tasks/dependencies/state machine của mọi project; đóng task bằng một tool call
   (`tc_*`) thay vì sửa markdown; agent tự đăng ký danh tính + heartbeat.
2. **Quản lý từ xa (UC2)** — điện thoại PWA ↔ Supabase ↔ Go daemon trên PC ↔
   TypeScript OMP extension ↔ agent: theo dõi tiến độ, trả lời `tc_ask` (blocking),
   gửi inbox đánh thức main session khi idle, nhận Web Push.

Đặc tả đầy đủ: [`docs/problem-solution.md`](docs/problem-solution.md).

## Trạng thái cuối

- **M3 exit met with limitations** (Sprint 4 đóng 2026-12-21, owner ratified):
  matrix live trên điện thoại Android thật (Honor ALT-L32 / Brave) đạt tier-1 cho cả
  phone rows F1–F5+F3.4 và Web Push; iOS chưa đo (UNMEASURED).
- Sprint 5 (M4 hardening/release) mới ở mức plan, chưa triển khai.
- Quyết định kiến trúc: [`.agents/memory/decisions.md`](.agents/memory/decisions.md).

## Kiến trúc

```text
Phone PWA (web/) ↔ Supabase (Postgres/Auth/Realtime/RLS, push-sender Edge Function)
                       ↕  (daemon chủ động nối ra — không inbound)
                 Go daemon (daemon/) — 1 process/workspace, Realtime + polling dự phòng
                       ↕  localhost long-poll, token riêng
                 OMP extension (omp-extension/) — shim mỏng, tc_* proxy qua daemon
```

## Cấu trúc repo

| Thư mục | Nội dung |
|---|---|
| `daemon/` | Go daemon (Realtime client tự triển khai, queue/dedup/ack/heartbeat) |
| `omp-extension/` | TypeScript OMP extension + skill `tc_*` |
| `web/` | PWA điện thoại (Vite/Vitest) + smoke harness |
| `supabase/` | Migrations, RLS, `push-sender`, scoped-token mint tool |
| `docs/` | Đặc tả vĩnh viễn + PLAN/sprint-plans |
| `artifacts/` | Bằng chứng kiểm thử theo sprint (không thuộc sản phẩm) |

## Tài liệu

- [`docs/problem-solution.md`](docs/problem-solution.md) — PROBLEM / UC1 / UC2 / solution đã chốt
- [`docs/PLAN.md`](docs/PLAN.md) — milestones M0–M4 và trạng thái
- [`AGENTS.md`](AGENTS.md) — hướng dẫn làm việc trong repo (kiến trúc, lệnh chạy, quy ước)
- [`web/README.md`](web/README.md), [`daemon/README.md`](daemon/README.md), [`omp-extension/README.md`](omp-extension/README.md)

## Ghi chú

DB chỉ chứa metadata vận hành (tiến độ, câu hỏi, inbox, registry, events) — không chứa
code hay transcript. Evidence/handoff ở lại local.
