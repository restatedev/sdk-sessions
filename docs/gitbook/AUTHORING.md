# Maintaining this manuscript

The book is plain Markdown, read on GitHub: start at [README.md](README.md). Mermaid diagrams render there too.

`SUMMARY.md` is the chapter list, and `README.md` repeats it under "Contents"; the check fails when the two differ. The repository's `.gitbook.yaml` points to `docs/gitbook/`, so a GitBook space can also read the book through Git Sync.

For a source refresh, pin a single upstream commit, read the current package export maps and semantic specification, and check whether historical design notes describe retired behavior. Refresh the version notes, pinned source links, runnable examples, and validation record.

```sh
python3 docs/gitbook/checks/check_book.py
```

The GitHub Actions workflow runs this check on pull requests that touch the book. It does not need the SDK toolchain, a Restate server, or model credentials.

The guide's TypeScript quickstarts are in `examples/`. Contextual snippets are shorter, with their full upstream examples linked where applicable.
