# Validation record

Source baseline is `restatedev/sdk-sessions` at `23ec4485b90f8100ee09d723e0f45176f0aa50bc`. The library and example checks ran in an isolated checkout with Node 24.22.3 and the workspace lockfile. The native addon was built from the same commit using Cargo's locked dependency set and shared core revision `bfa0347`.

| Run                                                                                                           | Result                |
| ------------------------------------------------------------------------------------------------------------- | --------------------- |
| Workspace and upstream examples TypeScript check                                                              | Passed                |
| Guide's two complete TypeScript examples checked with the pinned SDK                                          | Passed                |
| Sessions unit tests                                                                                           | 212 passed            |
| Agents unit tests, including scripted recovery cases                                                          | 945 passed, 1 skipped |
| Upstream examples tests                                                                                       | 42 passed             |
| End-to-end approval, invocation signals, and transaction cancellation against the pinned Restate Docker image | 18 passed             |

The unit and integration test results total **1,217 passed** and **1 skipped**. The latter was in the upstream agent suite.

The Restate server used the CI image `ghcr.io/restatedev/restate:session-objects-protocol@sha256:279f88befc87216e4fd21d870b8cf90267ca04e630610ca9a9a0c94f32a6f59e`. No live model provider was contacted. The model recovery claims are based on the pinned sources, scripted tests, and upstream documentation.

The structural checker covers navigation, links and anchors to manuscript pages, and existence of pinned source paths. Complete programs use Node-compatible TypeScript. Snippets embedded in a chapter may require the surrounding definitions described in that chapter.

The manuscript check passed for 25 chapters, 15 TypeScript snippets, and 49 pinned source paths. Chrome verification covered rendered chapter and download links, code copying, chapter filtering, and mobile layout and diagram enlargement. All 18 Mermaid diagrams were rendered and exported as static assets for the hosted edition.
