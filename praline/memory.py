"""Grow the shared knowledge base: what the repo does, what its merged PRs
taught, and the module map. `knowledge` holds and edits the entries, `render`
turns them into pages; this module decides what to ask Claude for and runs the
passes."""

import re
from datetime import datetime, timezone
from pathlib import Path

from . import claude_client, config, knowledge, prompts, render
from . import graph as graph_mod
from .github import (
    FetchError,
    fetch_remote_branch,
    get_default_branch,
    get_merged_prs,
    get_merged_prs_since,
    get_recent_commits,
    get_repo_structure,
    local_commits_behind,
)


def linkify_pr_refs(text: str, repo: str) -> str:
    """Turn bare `#123` PR citations into real links to the PR on GitHub."""
    return re.sub(
        r"(?<![\[\w])#(\d+)\b",
        lambda m: f"[#{m.group(1)}](https://github.com/{repo}/pull/{m.group(1)})",
        text,
    )


def _ask_ops(system_prompt: str, user_msg: str, model: str, name: str, **kwargs) -> dict:
    raw = claude_client.ask(system_prompt, user_msg, model=model, session_name=name, **kwargs)
    return claude_client.extract_json(raw, "knowledge update")


def _existing(entries: list[knowledge.Entry]) -> str:
    return (
        "## EXISTING KNOWLEDGE BASE (entries shown with their ids)\n\n"
        + knowledge.to_markdown(entries, with_ids=True)
    )


def scan_codebase(repo_dir: Path, model: str) -> dict:
    """First-pass knowledge: let Claude read the checkout itself, read-only.

    Used only when there is no knowledge base yet. Later passes work from the
    file listing and recent commits, which is much cheaper."""
    return _ask_ops(
        prompts.INIT_CODEBASE_PROMPT,
        "Read this repository and return the knowledge base entries.",
        model,
        f"{repo_dir.name} codebase scan",
        timeout=claude_client.EXPLORE_TIMEOUT_S,
        readable=repo_dir,
    )


def _default_branch_ref(repo_dir: Path, repo: str) -> str:
    default_branch = get_default_branch(repo)
    try:
        ref = fetch_remote_branch(repo_dir, repo, default_branch)
    except FetchError as e:
        print(f"  note: could not fetch origin/{default_branch} ({e}); reading your checkout.")
        return "HEAD"
    if behind := local_commits_behind(repo_dir, ref):
        print(
            f"  note: your checkout is {behind} commit(s) behind {ref}. The code is read from "
            f"{ref}, but the knowledge base is edited in your working tree: pull first if a "
            "teammate has updated it, or the two edits may conflict."
        )
    return ref


def code_pass(repo_dir: Path, repo: str, model: str, entries: list) -> dict:
    ref = _default_branch_ref(repo_dir, repo)
    user_msg = (
        f"## Repository file structure\n\n{get_repo_structure(repo_dir, ref)}\n\n"
        f"## Recent commits (last 50, newest first)\n\n{get_recent_commits(repo_dir, ref, 50)}\n\n"
        f"{_existing(entries)}"
    )
    return _ask_ops(prompts.INIT_REPO_PROMPT, user_msg, model, f"{repo} knowledge base")


def pr_pass(repo: str, since_days: int, model: str, entries: list) -> dict:
    prs = get_merged_prs(repo, since_days=since_days)
    if not prs:
        return {}
    summaries = "\n---\n".join(
        f"### PR #{pr['number']}: {pr['title']}\n"
        f"Author: {pr['user']['login']}\n"
        f"Merged: {pr.get('merged_at', 'unknown')}\n\n"
        f"{pr.get('body') or '(no description)'}\n"
        for pr in prs
    )
    return _ask_ops(
        prompts.INIT_PR_HISTORY_PROMPT,
        f"## MERGED PRS\n\n{summaries}\n\n{_existing(entries)}",
        model,
        f"{repo} PR history",
    )


def warn_if_no_knowledge(repo_dir: Path) -> bool:
    """Say so when a repo has no knowledge base yet. Returns whether it warned.

    The unattended modes review whatever they are pointed at, so without this a
    repo that was never set up gets reviewed against the bare prompt: a real
    drop in quality, and silent. They deliberately do not build one instead: a
    first build reads the whole codebase, which is the most expensive call
    PRaline makes and not something to start on its own behalf while nobody is
    watching."""
    if knowledge.exists(repo_dir):
        return False
    print(
        "⚠ No knowledge base for this repo, so reviews have no architecture, conventions "
        "or past PR lessons to go on."
    )
    print(f"  Build it first (a few minutes, once):  praline --dir {repo_dir}  then pick [2]")
    return True


def last_updated_at(repo_dir: Path, entries: list | None = None) -> datetime | None:
    """When the knowledge base was last updated, by anyone, or None if never.

    The local state says when *this* machine last ran an update; the entries'
    dates say when anyone did, since they travel with the repo. The later wins.
    Pass `entries` when they are already loaded, to skip reading them again."""
    stamps = []
    if raw := config.load_knowledge_state(repo_dir).get("updated_at"):
        stamps.append(datetime.fromisoformat(raw.replace("Z", "+00:00")))
    if entries is None:
        entries = knowledge.load(repo_dir)[0]
    if day := max((e.updated for e in entries), default=""):
        stamps.append(datetime.fromisoformat(day).replace(tzinfo=timezone.utc))
    return max(stamps, default=None)


def merged_since_last_update(repo: str, repo_dir: Path) -> list[dict]:
    """PRs merged since the knowledge base was last built. Empty if never built."""
    since = last_updated_at(repo_dir)
    return get_merged_prs_since(repo, since) if since else []


def build_graph(repo_dir: Path, model: str) -> dict:
    """The module map, falling back to the previous one.

    The diagram is the one part of the knowledge base that is decoration: if
    Claude comes back with something unusable, the entries are still worth
    writing, so this never raises."""
    previous = load_graph(repo_dir)
    try:
        graph = graph_mod.build(repo_dir, model)
    except Exception as e:
        print(f"  ⚠ could not draw the module map: {e}")
        return previous
    if not graph["nodes"]:
        print("  ⚠ the module map came back empty; keeping the previous one.")
        return previous
    return graph


def load_graph(repo_dir: Path) -> dict:
    return knowledge.load_map(repo_dir, config.graph_file(repo_dir))


def rerender_html(repo_dir: Path, repo: str) -> Path:
    """Rewrite the local knowledge.md and knowledge.html from the entries.

    Free: no model call, no network. The pages and the entries age at different
    rates: the entries change when the repo does, the page whenever PRaline's
    template does, and a teammate's pull brings new entries without either."""
    entries, _ = knowledge.load(repo_dir)
    body = linkify_pr_refs(knowledge.to_markdown(entries), repo)
    graph = load_graph(repo_dir)
    config.save_knowledge_md(repo_dir, render.knowledge_md(repo, body))
    config.save_knowledge_html(
        repo_dir, render.knowledge_html(repo, body, graph, graph_mod.stats(repo_dir, graph))
    )
    return config.knowledge_html_file(repo_dir)


def update_knowledge(
    repo_dir: Path,
    repo: str,
    model: str,
    since_days: int = config.DEFAULT_SINCE_DAYS,
    with_graph: bool = True,
) -> tuple[Path, Path]:
    """Run the passes, write the entries into `.praline-kb/` in the working
    tree, and re-render the local pages. Returns (knowledge dir, html page)."""
    entries, source = knowledge.load(repo_dir)
    if source.startswith("legacy"):
        print(f"Moving {len(entries)} entries from the old .praline/ documents into "
              f"{knowledge.KB_DIR}/ (one file each)...")

    if not entries:
        print("Reading the whole codebase (first build, this takes a while)...")
        ops = scan_codebase(repo_dir, model)
    else:
        print("Checking the code for what changed...")
        ops = code_pass(repo_dir, repo, model, entries)
    entries, log = knowledge.apply(entries, ops, knowledge.CODE_SECTIONS)

    print(f"Reading PRs merged in the last {since_days} days...")
    ops = pr_pass(repo, since_days, model, entries)
    entries, pr_log = knowledge.apply(entries, ops, knowledge.PR_SECTIONS)

    for line in log + pr_log or ["  no changes"]:
        print(f"  {line}")
    knowledge.save(repo_dir, entries)
    print(f"  {len(entries)} entries in {repo_dir / knowledge.KB_DIR}")

    if with_graph:
        print("Drawing the module map...")
    graph = build_graph(repo_dir, model) if with_graph else load_graph(repo_dir)
    if graph["nodes"]:
        knowledge.save_map(repo_dir, graph)

    html = rerender_html(repo_dir, repo)
    config.save_knowledge_state(repo_dir, {"updated_at": config.now_iso()})
    return repo_dir / knowledge.KB_DIR, html
