# Validation record

Source baseline is **`restatedev/sdk-sessions` v0.14.1** at `760574673a7f575e20eb14ac173c7667672c35b5`, built with `restate-sdk-shared-core` 8.7.4 at revision `b0db3a820be41e5a263207d2d0fd45b2634c9b78` (including PR `#125` Explicit Recovery VM and PR `#129` audit fixes) and `@restatedev/restate-sdk` 1.18.2.

| Check                                                                                                                                                                                                       | Result                                                                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Structural manuscript check (`python3 docs/gitbook/checks/check_book.py`)                                                                                                                                   | Passed — 29 chapters, 33 Markdown files, 26 Mermaid diagrams, 41 contextual TypeScript snippets, 55 pinned source paths |
| Standalone TypeScript examples (`examples/*.ts`: `notes.ts`, `orders.ts`, `assistant.ts`, `langgraph-teller.ts`, `opencode-teller.ts`, `approval.ts`) checked via `tsc --noEmit` against workspace packages | Passed (0 errors; inline chapter fences are contextual excerpts rather than standalone files)                           |
| Upstream `@restatedev/sessions` & `@restatedev/agents` test baseline (`v0.14.1` / PR `#83` + `#84`)                                                                                                         | Passed (sessions 212, agents 945, examples 42, native Rust 6; shared-core 649 lib + 20 tunnel)                          |

The structural checker validates `SUMMARY.md` coverage, Markdown headings and balanced code fences, all relative links and heading anchors, `.gitbook.yaml`, and the existence of every pinned GitHub source path against commit `760574673a7f575e20eb14ac173c7667672c35b5`.

No live model provider was contacted during validation. All framework recovery, storage engine, and VM claims were verified directly against the pinned `sdk-sessions` and `sdk-shared-core` sources and tests.
