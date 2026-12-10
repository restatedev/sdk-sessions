"""Check the manuscript against its pinned sdk-sessions checkout."""

import argparse
import re
import subprocess
from collections import Counter
from pathlib import Path
from urllib.parse import unquote, urlsplit

BOOK = Path(__file__).resolve().parents[1]
REPO = BOOK.parents[1]
PIN = "760574673a7f575e20eb14ac173c7667672c35b5"
PREFIX = "/restatedev/sdk-sessions/blob/"
FENCES = re.compile(r"^```([^\n]*)\n(.*?)^```[ \t]*$", re.M | re.S)
LINKS = re.compile(r"\[[^\]\n]+\]\(([^)\s]+)\)")


def anchors(title_text):
    titles = re.findall(r"^#{1,6}\s+(.+?)\s*$", title_text, re.M)
    return {
        re.sub(r"[^\w\s-]", "", title.lower()).strip().replace(" ", "-")
        for title in titles
    }


def check(source):
    errors = []
    tree = subprocess.run(
        ["git", "-C", str(source), "ls-tree", "-r", "-z", "--name-only", PIN],
        capture_output=True,
        text=True,
    )
    if tree.returncode:
        raise SystemExit(f"SDK snapshot {PIN} is missing. Fetch repository history and run again.")
    source_paths = set(tree.stdout.split("\0"))

    contents = {path: path.read_text() for path in sorted(BOOK.rglob("*.md"))}
    counts = Counter()
    pinned_paths = set()
    for path, content in contents.items():
        name = path.relative_to(BOOK)
        if not content.startswith("# "):
            errors.append(f"{name}: missing title")
        blocks = FENCES.findall(content)
        if len(re.findall(r"^```", content, re.M)) != 2 * len(blocks):
            errors.append(f"{name}: unbalanced fences")
        counts.update(lang.strip() for lang, _ in blocks)
        for link in LINKS.findall(FENCES.sub("", content)):
            uri = urlsplit(link)
            if (uri.hostname == "github.com" and uri.path.startswith(PREFIX)):
                sha, _, target = unquote(uri.path[len(PREFIX):]).partition("/")
                if sha != PIN or target not in source_paths:
                    errors.append(f"{name}: invalid pinned source {link}")
                pinned_paths.add(target)
                continue
            if uri.netloc or uri.scheme:
                continue
            target = (path.parent / unquote(uri.path)).resolve() if uri.path else path
            if not target.is_file() or not target.is_relative_to(BOOK):
                errors.append(f"{name}: invalid local link {link}")
            elif uri.fragment and target in contents:
                if unquote(uri.fragment) not in anchors(contents[target]):
                    errors.append(f"{name}: invalid local anchor {link}")

    nav = LINKS.findall(contents[BOOK / "SUMMARY.md"])
    if len(set(nav)) != len(nav):
        errors.append("Duplicate pages in SUMMARY.md")
    if set(nav) & {"AUTHORING.md", "VALIDATION.md", "SUMMARY.md"}:
        errors.append("Support pages are not chapters")
    for folder in ("start", "sessions", "agents", "integrations", "applications", "architecture", "reference"):
        for path in (BOOK / folder).glob("*.md"):
            if path.relative_to(BOOK).as_posix() not in nav:
                errors.append(f"{path.name}: chapter missing from SUMMARY.md")

    readme = contents[BOOK / "README.md"]
    listed = LINKS.findall(readme.partition("\n## Contents\n")[2].partition("\n## ")[0])
    if listed != [link for link in nav if link != "README.md"]:
        errors.append("README.md's contents differ from SUMMARY.md")

    config = (REPO / ".gitbook.yaml").read_text()
    for entry in ("root: ./docs/gitbook/", "readme: README.md", "summary: SUMMARY.md"):
        if entry not in config:
            errors.append(f"GitBook configuration missing {entry}")

    if errors:
        raise SystemExit("\n".join(errors))
    print(
        f"{len(nav)} chapters, {len(contents)} Markdown files, "
        f"{counts['mermaid']} diagrams, {counts['ts']} TypeScript chapter snippets, "
        f"{len(pinned_paths)} pinned source paths."
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=REPO)
    check(parser.parse_args().source.resolve())
