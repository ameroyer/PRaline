"""The shared knowledge base: one small markdown file per entry, committed to
the reviewed repo under `.praline-kb/`, so every teammate's PRaline reads and
grows the same one.

One file per entry is what keeps sharing cheap. Two people who each add a
lesson add two files, which git merges without a conflict; only two edits to
the same entry can collide, and that conflict is one short file a person can
read. A layout of `<section>/<slug>.md` also reads well on GitHub.

Each file is a tiny header and a markdown body:

    ---
    title: Clear the comment cache in long-running loops
    sources: 12, 45
    updated: 2026-12-01
    ---
    `github.forget_all_comments` must run at the top of every monitor pass...

The model never writes these files whole. It returns operations (add, update,
remove, by entry id) and `apply` carries them out, so an update pass cannot
erase what it did not mention. PRaline writes the files into the working tree
and never commits them: people commit knowledge like any other change.
"""

import json
import re
from dataclasses import dataclass, field, replace
from datetime import date
from pathlib import Path

from .github import read_tree

KB_DIR = ".praline-kb"
MAP_FILE = "map.json"

# Section key (the folder name) -> heading, in reading order.
SECTIONS = {
    "architecture": "Architecture",
    "modules": "Module reference",
    "conventions": "Conventions",
    "invariants": "Invariants and contracts",
    "pitfalls": "Patterns to watch for",
    "approved": "Approved patterns",
    "rejected": "Rejected patterns",
    "lessons": "Lessons learned",
    "debt": "Open pain points",
}

# What each kind of pass may write. The code passes describe the code; the PR
# pass describes what merged PRs taught. `pitfalls` is fed by both.
CODE_SECTIONS = ("architecture", "modules", "conventions", "invariants", "pitfalls", "debt")
PR_SECTIONS = ("pitfalls", "approved", "rejected", "lessons")

MAX_TITLE = 100
MAX_BODY = 2000

# An update pass that removes more than this share of the entries is erasing,
# not editing: its removals are ignored and the rest of the pass is kept.
_MAX_REMOVED_FRACTION = 0.5


@dataclass
class Entry:
    section: str
    slug: str
    title: str
    body: str
    sources: list[int] = field(default_factory=list)
    updated: str = ""

    @property
    def id(self) -> str:
        return f"{self.section}/{self.slug}"

    @property
    def path(self) -> str:
        return f"{KB_DIR}/{self.section}/{self.slug}.md"


def slugify(title: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")[:60].strip("-") or "entry"


def _today() -> str:
    return date.today().isoformat()


def parse(rel_path: str, text: str) -> Entry | None:
    """One entry file, or None for anything that is not one (a README, a stray file)."""
    parts = Path(rel_path).parts
    if len(parts) != 3 or parts[1] not in SECTIONS or not parts[2].endswith(".md"):
        return None
    match = re.match(r"---\n(.*?)\n---\n?(.*)", text, re.DOTALL)
    if not match:
        return None
    header = {
        key.strip(): value.strip()
        for key, value in (
            line.split(":", 1) for line in match.group(1).splitlines() if ":" in line
        )
    }
    return Entry(
        section=parts[1],
        slug=parts[2][: -len(".md")],
        title=header.get("title", parts[2]),
        body=match.group(2).strip(),
        sources=[int(n) for n in re.findall(r"\d+", header.get("sources", ""))],
        updated=header.get("updated", ""),
    )


def serialize(entry: Entry) -> str:
    sources = ", ".join(str(n) for n in entry.sources)
    return (
        f"---\ntitle: {entry.title}\nsources: {sources}\nupdated: {entry.updated}\n---\n"
        f"{entry.body.strip()}\n"
    )


def _ordered(entries: list[Entry]) -> list[Entry]:
    order = list(SECTIONS)
    return sorted(entries, key=lambda e: (order.index(e.section), e.title.lower()))


def _from_files(files: dict[str, str]) -> list[Entry]:
    return _ordered([e for path, text in files.items() if (e := parse(path, text))])


def load_working_tree(repo_dir: Path) -> list[Entry]:
    root = repo_dir / KB_DIR
    if not root.is_dir():
        return []
    return _from_files(
        {str(p.relative_to(repo_dir)): p.read_text() for p in root.glob("*/*.md")}
    )


def load_at_ref(repo_dir: Path, ref: str) -> list[Entry]:
    """The knowledge base as committed at `ref`, or [] where it has none."""
    return _from_files(read_tree(repo_dir, ref, KB_DIR))


def load(repo_dir: Path, ref: str | None = None) -> tuple[list[Entry], str]:
    """The knowledge base and where it was read from.

    With `ref`, the knowledge committed there wins. Reviews pass the PR's base
    branch, so a PR that edits `.praline-kb/` (or a PR branch someone has
    checked out) cannot change the knowledge it is reviewed against. Then the
    working tree, then the single-document format PRaline used to keep in
    `.praline/`, read in memory until the next update writes it out."""
    if ref and (entries := load_at_ref(repo_dir, ref)):
        return entries, ref
    if entries := load_working_tree(repo_dir):
        return entries, "working tree"
    if entries := _from_legacy(repo_dir):
        return entries, "legacy .praline/ documents"
    return [], ""


def exists(repo_dir: Path) -> bool:
    return any((repo_dir / KB_DIR).glob("*/*.md")) or bool(_from_legacy(repo_dir))


def save(repo_dir: Path, entries: list[Entry]) -> None:
    """Make `.praline-kb/` hold exactly `entries`, touching only what changed."""
    root = repo_dir / KB_DIR
    wanted = {e.path: serialize(e) for e in entries}
    for existing in root.glob("*/*.md") if root.is_dir() else []:
        rel = str(existing.relative_to(repo_dir))
        if parse(rel, existing.read_text()) and rel not in wanted:
            existing.unlink()
    for rel, text in wanted.items():
        path = repo_dir / rel
        if not path.exists() or path.read_text() != text:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
    for folder in root.iterdir() if root.is_dir() else []:
        if folder.is_dir() and not any(folder.iterdir()):
            folder.rmdir()


def load_map(repo_dir: Path, legacy_file: Path) -> dict:
    """The module map: {"nodes": [], "edges": []}, from the knowledge base or,
    before its first update, the local file PRaline used to keep it in."""
    for path in (repo_dir / KB_DIR / MAP_FILE, legacy_file):
        if path.exists():
            data = json.loads(path.read_text())
            if data.get("nodes"):
                return data
    return {"nodes": [], "edges": []}


def save_map(repo_dir: Path, graph: dict) -> None:
    path = repo_dir / KB_DIR / MAP_FILE
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(graph, indent=2, sort_keys=True) + "\n")


# --- Applying a pass -------------------------------------------------------


def _clean(value, limit: int) -> str:
    return str(value or "").strip()[:limit]


def _title(value) -> str:
    """A title on one line: it is a header field, and a newline would end it."""
    return " ".join(str(value or "").split())[:MAX_TITLE]


def _unique_slug(section: str, slug: str, taken) -> str:
    """`slug`, or `slug-2`, `slug-3`... until its id is not in `taken`."""
    candidate, n = slug, 2
    while f"{section}/{candidate}" in taken:
        candidate, n = f"{slug}-{n}", n + 1
    return candidate


def _sources(raw) -> list[int]:
    if not isinstance(raw, list):
        return []
    return sorted({int(n) for n in raw if str(n).isdigit()})


def apply(
    entries: list[Entry], ops: dict, allowed: tuple[str, ...]
) -> tuple[list[Entry], list[str]]:
    """Carry out one pass's operations. Returns (entries, a line per change).

    Everything the model returns is checked: an add to a section this pass may
    not write, an update or removal of an id that does not exist, and an empty
    title or body are dropped and reported, never guessed at."""
    by_id = {e.id: e for e in entries}
    log: list[str] = []

    removals = [r for r in ops.get("remove") or [] if isinstance(r, dict)]
    if len(removals) > _MAX_REMOVED_FRACTION * max(len(entries), 1):
        log.append(
            f"ignored {len(removals)} removal(s): more than half the knowledge base at once "
            "is erasure, not editing"
        )
        removals = []
    for r in removals:
        entry = by_id.get(_clean(r.get("id"), 200))
        if entry is None or entry.section not in allowed:
            continue
        del by_id[entry.id]
        log.append(f"- removed {entry.id}: {_clean(r.get('reason'), 200) or 'no reason given'}")

    for u in ops.get("update") or []:
        if not isinstance(u, dict):
            continue
        entry = by_id.get(_clean(u.get("id"), 200))
        if entry is None or entry.section not in allowed:
            continue
        updated = replace(
            entry,
            title=_title(u.get("title")) or entry.title,
            body=_clean(u.get("body"), MAX_BODY) or entry.body,
            sources=sorted(set(entry.sources) | set(_sources(u.get("sources")))),
        )
        if updated != entry:
            by_id[entry.id] = replace(updated, updated=_today())
            log.append(f"~ updated {entry.id}")

    for a in ops.get("add") or []:
        if not isinstance(a, dict):
            continue
        section = _clean(a.get("section"), 40).lower()
        title, body = _title(a.get("title")), _clean(a.get("body"), MAX_BODY)
        if section not in allowed or not title or not body:
            log.append(f"  skipped an addition to {section or '?'}: not allowed here or empty")
            continue
        slug = _unique_slug(section, slugify(title), by_id)
        entry = Entry(section, slug, title, body, _sources(a.get("sources")), _today())
        by_id[entry.id] = entry
        log.append(f"+ added {entry.id}")

    return _ordered(list(by_id.values())), log


# --- Reading it ------------------------------------------------------------


def to_markdown(entries: list[Entry], with_ids: bool = False) -> str:
    """The entries as one document, by section. `with_ids` tags each entry with
    its id, for the update passes that must name entries to change them."""
    out = []
    for key, label in SECTIONS.items():
        group = [e for e in entries if e.section == key]
        if not group:
            continue
        out.append(f"## {label}\n")
        for e in group:
            tag = f" `[{e.id}]`" if with_ids else ""
            cite = f" ({', '.join(f'#{n}' for n in e.sources)})" if e.sources else ""
            out.append(f"### {e.title}{tag}\n\n{e.body}{cite}\n")
    return "\n".join(out)


def _from_legacy(repo_dir: Path) -> list[Entry]:
    """Entries read off the two documents older versions wrote to `.praline/`.

    Mechanical, no model call: each `##` heading maps to a section, and each
    top-level bullet or `###` subsection under it becomes one entry."""
    entries: list[Entry] = []
    for name in ("repo.md", "pr_history.md"):
        path = repo_dir / ".praline" / name
        if path.exists():
            entries += _split_legacy(path.read_text())
    taken: set[str] = set()
    unique = []
    for e in entries:
        e = replace(e, slug=_unique_slug(e.section, e.slug, taken))
        taken.add(e.id)
        unique.append(e)
    return _ordered(unique)


_LEGACY_HEADINGS = {
    "architecture": "architecture",
    "module": "modules",
    "convention": "conventions",
    "invariant": "invariants",
    "watch": "pitfalls",
    "recurring": "pitfalls",
    "approved": "approved",
    "rejected": "rejected",
    "lesson": "lessons",
    "pain": "debt",
}


def _split_legacy(doc: str) -> list[Entry]:
    entries = []
    for block in re.split(r"(?m)^## ", doc)[1:]:
        heading, _, body = block.partition("\n")
        section = next(
            (s for word, s in _LEGACY_HEADINGS.items() if word in heading.lower()), None
        )
        if section is None:
            continue
        for title, text in _legacy_items(heading.strip(), body):
            entries.append(
                Entry(
                    section,
                    slugify(title),
                    title,
                    text,
                    sorted({int(n) for n in re.findall(r"#(\d+)", text)}),
                    "",
                )
            )
    return entries


def _legacy_items(heading: str, body: str) -> list[tuple[str, str]]:
    """(title, body) pairs: `###` subsections, else top-level bullets, else the
    whole section as one entry titled by its heading."""
    if re.search(r"(?m)^### ", body):
        return [
            (t.strip(), rest.strip())
            for t, _, rest in (s.partition("\n") for s in re.split(r"(?m)^### ", body)[1:])
            if rest.strip()
        ]
    bullets = re.split(r"(?m)^- ", body)
    if len(bullets) > 1:
        return [(_title_of(b), b.strip()) for b in bullets[1:] if b.strip()]
    return [(heading, body.strip())] if body.strip() else []


def _title_of(text: str) -> str:
    """A short title for a legacy bullet: its bold lead if it has one, else
    its first sentence."""
    if bold := re.match(r"\*\*(.+?)\*\*", text.strip()):
        return bold.group(1).strip(" .:")[:MAX_TITLE]
    first = re.split(r"(?<!e\.g\.)(?<!i\.e\.)(?<=[.:])\s", text.strip(), maxsplit=1)[0]
    first = re.sub(r"[`*]", "", first).strip(" .:")
    return first if len(first) <= 80 else first[:77].rsplit(" ", 1)[0] + "..."
