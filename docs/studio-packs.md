# Studio Pack: AgentHub làm xưởng game đa thể loại, đa engine (bản nháp để duyệt)

> **Cho phiên Claude trên máy anh:** Tài liệu này là kiến trúc tổng thể. Tên file và hàm nhắc đến (`lead-orchestrator.ts`, `memoryBlock`, `skillsBlock`, `update_project_memory`, `skills-sync.ts`) lấy theo bản trên GitHub (`b738b15`), cũ hơn code trên máy. **Đối chiếu với code local trước khi làm**, ưu tiên dùng lại cơ chế đã có. Làm lần lượt từng đợt ở mục 7, mỗi đợt build và chạy `vitest` theo `CLAUDE.md`.

Thay thế bản `Agenthub_Xcity_Studio_Architecture.md`. Hai giả định sai của bản cũ đã được sửa:

- XCity là **Unity 6 / C#**, chạy iOS và Android, không phải game Web (Vite/Three.js).
- **Đợt 0 (PR #3)** đã merge ngày 2026-12-15.

## 1. Mục tiêu

AgentHub điều phối được **nhiều game, nhiều thể loại, nhiều engine** (Unity, Web, Godot, sau này thêm engine khác). Kỷ luật studio lấy từ **Claude Code Game Studios (CCGS) v1.3.0**, bản quyền MIT, repo `Donchitos/Claude-Code-Game-Studios`. Lõi AgentHub vẫn gọn và không phụ thuộc vào một engine nào.

## 2. CCGS có gì thật (đã đọc mã nguồn bản 1.3.0)

| Thành phần | Số lượng | Đánh giá |
|---|---|---|
| Agent (`.claude/agents`) | 49 (lead, designer, programmer, QA…; 5 Unity, 5 Godot, 5 Unreal) | Dùng được làm prompt vai trò. Agent theo engine chỉ là kiến thức chung. |
| Skill (`.claude/skills`) | 78 (brainstorm → GDD → ADR → epic/story → sprint → QA → release) | Giá trị chính cho làm game mới. |
| Chipset thể loại (`.claude/genres/chipsets`) | 69 (city-builder, roguelike, tower-defense, racing, visual-novel…) | Giá trị cao khi làm nhiều thể loại. |
| Rules theo đường dẫn (`.claude/rules`) | 14, glob phủ cả Godot, Unity, Unreal, Web | Một số rule không hợp với code có sẵn. Ví dụ "cấm static singleton" ngược với `XCityBootstrap` gồm khoảng 52 file partial. |
| Hook (`.claude/hooks`) | 18: `validate-read`, `validate-write`, `session-start`, `pre-compact`… | Chỉ chạy trong Claude Code. |
| Bảng engine (`.claude/engines/engines.tsv`) | Godot, Unity, Unreal, Web | **Chỉ Web có đủ** lệnh run, build, test, smoke và driver chụp ảnh (Playwright). Dòng Unity để trống cả 4 lệnh. README ghi nhánh engine chưa được thử thực tế. |
| `active.md` (`session-state.sh` + template) | 1 | Thiết kế tốt: khối CHECKPOINT khoảng 25 dòng bị **ghi đè** mỗi lần, phần ghi chú tự chuyển sang log khi dài. |

**Hệ quả:** CCGS hiệu lực đầy đủ chỉ khi **Claude Code** chạy trong repo game. Codex và AGY không đọc `.claude/`. Vì vậy chọn cách **lai**.

## 3. Kiến trúc lai

```
repo game (XCity, game mới…)
├── .claude/            ← CCGS nguyên bản, Lead (Claude Code) dùng trực tiếp: skill, hook, rule
├── project.yaml        ← cấu hình CCGS: engine, code_root, lệnh test…
├── production/session-state/active.md   ← checkpoint dùng chung mọi agent
└── .agenthub/pack.yaml ← AgentHub đọc: vai trò → agent CCGS nào, rule nào tiêm cho Executor
```

- **Lead (Claude, hoặc AGY nếu dùng bản chuyển đổi của CCGS):** chạy trong repo game nên tự có đủ skill, hook và rule của CCGS.
- **Executor (Codex Pool, AGY):** AgentHub đọc `.agenthub/pack.yaml`, lấy phần thân của agent CCGS tương ứng và các rule có glob khớp với file trong phạm vi Brief, rồi **tiêm vào prompt**. Việc tiêm đặt cạnh `memoryBlock` và `skillsBlock` sẵn có trong `lead-orchestrator.ts`. Không cần viết lại CCGS.
- **Critic:** cùng cơ chế, lấy agent `lead-programmer` hoặc `technical-director` cộng với rule khớp diff.
- **Cập nhật CCGS bản mới:** chép đè `.claude/`. Repo chỉ giữ phần riêng trong `pack.yaml` và rule tự viết (`.claude/rules/local-*.md`).

### `pack.yaml` tối thiểu

```yaml
engine: unity              # unity | web | godot | <khác>
genre: city-builder        # tên chipset CCGS, tùy chọn
roles:                     # vai AgentHub → agent CCGS
  gameplay: gameplay-programmer
  render:   technical-artist
  ui:       ui-programmer
  critic:   lead-programmer
rules_off: [gameplay-code] # rule CCGS không hợp với code hiện có
verify:                    # lệnh kiểm chứng, chỉ xuất quan sát (pass/fail, log, ảnh)
  - dotnet build Tests/XCity.CompileCheck --no-incremental
  - dotnet test Tests/XCity.Simulation.Tests
capture: ci                # web: playwright | godot: headless | unity: ci | none
```

AgentHub **không** chứa logic riêng cho từng engine. Engine nào cũng chỉ là `verify` và `capture` trong pack.

## 4. Thay đổi trong lõi AgentHub

Mọi thay đổi đều không phụ thuộc engine.

1. **Checkpoint `active.md`:**
   - Đọc và ghi đúng định dạng CCGS: khối giữa `<!-- CHECKPOINT -->` và `<!-- /CHECKPOINT -->`.
   - Tiêm khối này vào prompt Executor và Critic, đặt cạnh "ghi nhớ dài hạn dự án". Ghi nhớ dài hạn (`update_project_memory`, SQLite) dành cho quy ước lâu dài; `active.md` dành cho việc đang làm.
   - Thêm tool MCP `update_checkpoint` cho Lead.
   - Khi Codex Pool xoay sang tài khoản khác vì gặp `429` hoặc dùng ≥ 90%, task mới nhận checkpoint cộng `git diff` thay vì đọc lại lịch sử.
2. **`read_doc_section` (MCP):** port `md-section.sh` (liệt kê tiêu đề theo số dòng, trích một section) và `read-guard` (từ chối đọc nguyên file trên 40 KB, trả về mục lục). Áp dụng cho Lead và Critic. Executor Codex không đi qua MCP nên chỉ nhận hướng dẫn trong prompt.
3. **Nạp pack:** đọc `.agenthub/pack.yaml` theo repo, kiểm tra schema, báo lỗi rõ ràng. Thiếu pack thì giữ nguyên hành vi hiện tại, để AgentHub, NiKAudio… không bị ảnh hưởng.
4. **Verify và capture gắn vào Thẻ Duyệt:**
   - Chạy các lệnh `verify` trong worktree, gom pass/fail và log rút gọn.
   - Với `capture: playwright` (Web), chạy driver của CCGS lấy ảnh và lỗi console.
   - Với `capture: ci` (Unity), kéo artifact ảnh từ workflow evidence của repo qua GitHub API.
   - Ảnh hiển thị trên Thẻ Duyệt (Desktop và iPhone PWA).
   - Script chỉ xuất quan sát, không tự quyết định duyệt.

## 5. Theo engine

| Engine | Verify | Capture | Ghi chú |
|---|---|---|---|
| **Web** | `npm run build`, `npm test` (scaffold CCGS) | Playwright + `one-shot-driver.js` của CCGS | Nhánh chín nhất của CCGS. Nên dùng cho game mới nhỏ để thử quy trình. |
| **Godot** | Lệnh `test` và `smoke` headless trong `engines.tsv` | Godot headless chụp khung hình (tự viết) | Cần cài Godot trên máy daemon. |
| **Unity (XCity)** | `verify-unity-meta.py`, `CompileCheck` (2 cấu hình), khoảng 1268 test xUnit | Workflow `XCITY_CAPTURE_PREVIEW` trên GitHub CI, kéo artifact về | Máy daemon Windows chưa chắc có Unity license. Test NUnit EditMode chạy trên CI. |

Riêng XCity:
- Tắt `gameplay-code` (singleton, config) và các rule có glob `Assets/**` mà XCity không theo.
- Thêm `local-sim.md` cho `Assets/Scripts/Simulation/**`: tính xác định (deterministic), không dùng API Unity, có test xUnit đi kèm.
- Giữ quy tắc riêng trong `XCity/CLAUDE.md`: mỗi PR một việc, không commit ảnh LFS, file mới phải có `.meta`.

## 6. Luồng làm việc

Giữ hai chế độ như bản cũ:

- **minimal:** Brief → Executor trên worktree → verify, capture, Critic (giới hạn `maxHandoffLoops`) → Thẻ Duyệt.
- **story:** dùng skill CCGS (`/create-architecture`, `/architecture-decision`, `/create-stories`) để ra ADR và các story có tiêu chí nghiệm thu, rồi mới giao Codex Pool chạy song song.

Game mới: `/start` hoặc `/brainstorm` của CCGS cộng với chipset thể loại, sau đó `/setup-engine`.

## 7. Lộ trình

| Đợt | Hạng mục | Xong khi |
|---|---|---|
| 1 | `active.md` checkpoint + `update_checkpoint` + tiêm vào prompt Executor/Critic | Xoay tài khoản Codex giữa chừng mà task vẫn làm tiếp đúng bước. Có test. |
| 2 | `read_doc_section` + read-guard 40 KB | Lead đọc GDD lớn theo section. Có test. |
| 3 | Nạp `pack.yaml` + tiêm agent/rule CCGS cho Executor/Critic | Repo không có pack chạy y như cũ. Repo có pack nhận đúng prompt vai trò. |
| 4 | Verify và capture trên Thẻ Duyệt (Web trước, Unity qua CI sau) | Ảnh và kết quả test hiện trên iPhone PWA. |
| 5 | Chạy thử: 1 game Web nhỏ mới + 1 tính năng nhỏ của XCity | Đo quota thực tế, chỉnh prompt và ngưỡng. |

## 8. Ngoài phạm vi / để sau

- **Model nguồn ngoài cho Lead/Critic** (HTTP Pool, Gemini): gác lại. Không tự động hóa giao diện web hay cookie của dịch vụ AI (vi phạm điều khoản và có rủi ro mất tài khoản).
- **Agent Unreal:** chưa có nhu cầu.
- **Chép 49 agent vào prompt cùng lúc:** không làm. Chỉ tiêm agent của vai đang chạy.

## 9. Chưa kiểm tra

- Chưa chạy thử skill hay hook nào của CCGS. Mới đọc mã nguồn.
- Chưa kiểm tra hook của CCGS (bash) chạy được trên Windows/PowerShell của máy daemon hay không. CCGS có nhắc tới Git Bash.
- Chưa đo kích thước tài liệu thiết kế thực tế để chắc ngưỡng 40 KB là hợp lý.
- Chưa xem bản chuyển đổi CCGS sang AGY (`aziib/gemini-antigravity-game-studios`).
