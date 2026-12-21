"""What the Claude Code panels show, as plain data.

`praline data <view>` prints one of these as JSON and the plugin draws it, so
the panels hold no logic of their own and never parse a knowledge file or call
GitHub themselves. Every view is read-only and makes no model call.
"""

import re
from pathlib import Path

from . import config, draft, knowledge, watch
from .github import (
    get_pr_issue_comments,
    get_pr_review_comments,
    infer_repo_slug,
    list_open_prs,
)
from .memory import last_updated_at, linkify_pr_refs, load_graph
from .verdict import STATUS_LABEL, is_praline, unsign

BLURB_CHARS = 280


def blurb(body: str) -> str:
    """The first paragraph of a PR description, as a one-glance summary.

    Templates, HTML comments, images and checklists are what PR bodies open
    with most often and say least, so they are skipped."""
    text = re.sub(r"<!--.*?-->", "", body or "", flags=re.DOTALL)
    for para in re.split(r"\n\s*\n", text):
        lines = [
            ln for ln in para.strip().splitlines()
            if ln.strip() and not re.match(r"\s*(#|!\[|- \[[ x]\]|<)", ln)
        ]
        if lines:
            flat = " ".join(" ".join(lines).split())
            return flat if len(flat) <= BLURB_CHARS else flat[: BLURB_CHARS - 1] + "…"
    return ""


def checkout_for(path: Path, repo: str | None) -> Path | None:
    """The local checkout a panel reads PRaline's state from, or None.

    A panel can be pointed at any `owner/repo`. When `path` is not a checkout
    of that repo, its review log and seen state belong to another repo, whose
    PR numbers would be matched against this one's, so they are not read."""
    if not (path / ".git").exists():
        if repo:
            return None
        raise ValueError(f"Not a git checkout: {path}. Pass a checkout path or owner/repo.")
    if not repo:
        return path
    try:
        same = infer_repo_slug(path).lower() == repo.lower()
    except Exception:
        same = False
    return path if same else None


def _last_reviews(repo_dir: Path) -> dict[int, dict]:
    last: dict[int, dict] = {}
    for entry in config.load_review_log(repo_dir):
        last[entry.get("number")] = entry
    return last


def pr_rows(checkout: Path | None, repo: str) -> list[dict]:
    """The open PRs in review order, with what PRaline last said about each.

    Without a local checkout there is no local state: nothing is marked new,
    and no PRaline verdict is known."""
    prs = list_open_prs(repo)
    if checkout:
        changes, reviews = watch.classify(checkout, prs), _last_reviews(checkout)
    else:
        parents = watch.stack_parents(prs)
        changes = [
            watch.PRChange(pr, watch.SEEN, parent=parents.get(pr.number))
            for pr in watch.order_prs(prs)
        ]
        reviews = {}
    rows = []
    for change in changes:
        pr, review = change.pr, reviews.get(change.pr.number)
        rows.append(
            {
                "number": pr.number,
                "title": pr.title,
                "author": pr.author,
                "url": pr.url,
                "draft": pr.draft,
                "state": change.status,
                "updated_at": pr.updated_at,
                "created_at": pr.created_at,
                "stacked_on": change.parent,
                "blurb": blurb(pr.body),
                "praline": review
                and {
                    "verdict": STATUS_LABEL.get(review.get("status"), review.get("status")),
                    "reviewed_at": review.get("reviewed_at"),
                    "behind": review.get("head_sha") != pr.head_sha,
                },
                "review_draft": (
                    draft.summary(saved, pr.head_sha)
                    if checkout and (saved := draft.load(checkout, pr.number))
                    else None
                ),
            }
        )
    return rows


def pr_comments(repo: str, number: int) -> list[dict]:
    """Every comment on a PR, oldest first, each flagged when PRaline wrote it."""
    rows = []
    for kind, comments in (
        ("general", get_pr_issue_comments(repo, number)),
        ("line", get_pr_review_comments(repo, number)),
    ):
        for c in comments:
            line = c.get("line") or c.get("original_line")
            rows.append(
                {
                    "id": c["id"],
                    "kind": kind,
                    "author": c["user"]["login"],
                    "praline": is_praline(c["body"]),
                    "body": unsign(c["body"]),
                    "url": c["html_url"],
                    "created_at": c["created_at"],
                    "where": f"{c['path']}:{line}" if kind == "line" and line else "",
                    "reply_to": c.get("in_reply_to_id"),
                }
            )
    return sorted(rows, key=lambda r: r["created_at"])


def knowledge_view(repo_dir: Path | None, repo: str) -> dict:
    """The knowledge base grouped by section, plus the module map."""
    if repo_dir is None:
        raise ValueError(
            f"The knowledge base is read from a local checkout of {repo}. "
            "Open the panel with its path instead, e.g. /praline-knowledge ~/src/repo"
        )
    entries, source = knowledge.load(repo_dir)
    updated = last_updated_at(repo_dir, entries)
    graph = load_graph(repo_dir)
    labels = {n["id"]: n["label"] for n in graph["nodes"]}
    deps: dict[str, list[str]] = {}
    for edge in graph["edges"]:
        deps.setdefault(edge["from"], []).append(labels[edge["to"]])
    return {
        "repo": repo,
        "source": source,
        "directory": str(repo_dir / knowledge.KB_DIR),
        "html": str(config.knowledge_html_file(repo_dir)),
        "updated_at": updated.isoformat() if updated else None,
        "total": len(entries),
        "sections": [
            {
                "key": key,
                "label": label,
                "entries": [
                    {
                        "id": e.id,
                        "title": e.title,
                        "body": linkify_pr_refs(e.body, repo),
                        "sources": e.sources,
                        "updated": e.updated,
                        "path": e.path,
                    }
                    for e in entries
                    if e.section == key
                ],
            }
            for key, label in knowledge.SECTIONS.items()
            if any(e.section == key for e in entries)
        ],
        "modules": [
            {**n, "depends_on": deps.get(n["id"], [])} for n in graph["nodes"]
        ],
    }
