# Maintaining this manuscript

The repository's `.gitbook.yaml` points to `docs/gitbook/`. Edit the Markdown here and use `SUMMARY.md` for the chapter list. GitBook Git Sync can read this configuration if a space is connected to the repository.

For a source refresh, pin a single upstream commit, read the current package export maps and semantic specification, and check whether historical design notes describe retired behavior. Refresh the version notes, pinned source links, runnable examples, and validation record. Use the same Markdown to create the rendered edition.

```sh
python3 docs/gitbook/checks/check_book.py
npm --prefix .tools/gitbook ci --ignore-scripts
npm --prefix .tools/gitbook run build
python3 -m http.server 8765 --directory .tools/gitbook/dist
```

The GitHub Actions workflow verifies and builds the guide on relevant pull requests. It publishes the generated site from `main` when the repository's Pages source is set to GitHub Actions. GitHub Pages on this public repository is a public edition. The Pages workflow does not require the SDK toolchain, a Restate server, or model credentials.

The guide's TypeScript quickstarts are in `examples/`. Contextual snippets are shorter, with their full upstream examples linked where applicable.
