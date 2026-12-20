"""Drafted reviews, kept on disk until someone decides what to post.

A draft is a finished review that has not reached GitHub. Keeping it in a file
rather than in a process lets the front ends share it: the panel drafts with an
independent `praline draft` run and posts what the user ticks, the MCP server
drafts in one tool call and posts in another, and either can post a draft the
other made. Posting always takes explicit indices, and refuses when the PR has
moved on since the draft was written: comments written against old code would
land on lines that no longer say what the comment claims.
"""

import json
from pathlib import Path

from . import config, hardness
from .github import PRInfo, check_auth, get_pr
from .reviewer import (
    has_suggestion,
    log_review,
    post_accepted_comments,
    rerequest_review,
    review_pr,
)
from .verdict import flatten_review, status_label


def _path(repo_dir: Path, number: int) -> Path:
    return config.drafts_dir(repo_dir) / f"{number}.json"


def create(repo_dir: Path, repo: str, number: int, level: int, model: str) -> tuple[PRInfo, dict]:
    """Review a PR and save the result as its draft. Returns (the PR, the draft)."""
    pr = get_pr(repo, number)
    review = review_pr(
        repo_dir, repo, pr, model, custom_prompt=None, interactive=False, level=level
    )
    return pr, save(repo_dir, pr, review, level, model)


def save(repo_dir: Path, pr: PRInfo, review: dict, level: int, model: str) -> dict:
    data = {
        "number": pr.number,
        "head_sha": pr.head_sha,
        "level": level,
        "model": model,
        "created_at": config.now_iso(),
        "review": review,
        "items": flatten_review(review),
    }
    path = _path(repo_dir, pr.number)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2))
    return data


def load(repo_dir: Path, number: int) -> dict | None:
    path = _path(repo_dir, number)
    return json.loads(path.read_text()) if path.exists() else None


def discard(repo_dir: Path, number: int) -> None:
    _path(repo_dir, number).unlink(missing_ok=True)


def summary(data: dict, head_sha: str) -> dict:
    """A draft as the panel and the MCP server show it: numbered items."""
    return {
        "verdict": status_label(data["review"]),
        "level": hardness.label(data["level"]),
        "model": data["model"],
        "created_at": data["created_at"],
        "stale": data["head_sha"] != head_sha,
        "items": [
            {
                "index": i,
                "kind": item.get("severity", "nit"),
                "file": item.get("file"),
                "line": item.get("line"),
                "start_line": item.get("start_line"),
                "reply_to_id": item.get("reply_to_id"),
                "resolves_thread": bool(item.get("resolved")),
                "has_suggestion": has_suggestion(item),
                "body": item.get("body", ""),
            }
            for i, item in enumerate(data["items"])
        ],
    }


def post(
    repo_dir: Path,
    repo: str,
    number: int,
    indices: list[int] | None = None,
    request_review: bool = True,
) -> tuple[PRInfo, list[dict], dict]:
    """Post the chosen items of a PR's draft (all of them when `indices` is
    None), log the review, and drop the draft. Returns (the PR, the items
    posted, the review) for any notifier."""
    data = load(repo_dir, number)
    if data is None:
        raise ValueError(f"No draft review of #{number}. Draft one first.")
    items = data["items"]
    if indices is None:
        indices = list(range(len(items)))
    out_of_range = [i for i in indices if not 0 <= i < len(items)]
    if out_of_range:
        raise ValueError(f"No comment at index {out_of_range}: the draft has {len(items)}.")
    chosen = [items[i] for i in sorted(set(indices))]
    if not chosen:
        raise ValueError("Nothing selected, so nothing was posted.")
    pr = get_pr(repo, number)
    if pr.head_sha != data["head_sha"]:
        raise ValueError(
            f"#{number} has new commits since this draft ({data['head_sha'][:7]} -> "
            f"{pr.head_sha[:7]}). Review it again rather than post comments on old code."
        )
    failed = {id(c) for c in post_accepted_comments(repo, pr, chosen)}
    posted = [c for c in chosen if id(c) not in failed]
    if posted:
        log_review(repo_dir, pr, data["review"], posted)
    if failed:
        # Keep what did not go out, and only that, so a retry cannot post twice.
        sent = {id(c) for c in posted}
        remaining = [item for item in items if id(item) not in sent]
        _path(repo_dir, number).write_text(json.dumps({**data, "items": remaining}, indent=2))
        raise ValueError(
            f"{len(failed)} of {len(chosen)} comment(s) failed to post. They stay in the draft; "
            f"the {len(posted)} posted are no longer in it."
        )
    discard(repo_dir, number)
    if request_review:
        rerequest_review(repo, pr, check_auth())
    return pr, chosen, data["review"]
