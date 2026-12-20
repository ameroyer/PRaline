"""Review a PR with Claude and run the interactive per-comment approval loop."""

import re
import textwrap
from pathlib import Path

from . import claude_client, config, hardness, knowledge, prompts
from .github import (
    DiffTooLargeError,
    FetchError,
    PRInfo,
    add_pr_worktree,
    fetch_pr_refs,
    fetch_remote_branch,
    find_review_thread_id,
    get_compare_diff,
    get_pr,
    get_pr_comment_authors,
    get_pr_diff,
    get_pr_diff_local,
    get_pr_diffstat_local,
    get_pr_issue_comments,
    get_pr_review_comments,
    post_pr_comment,
    post_pr_review_comment,
    post_pr_review_reply,
    read_tree,
    remove_pr_worktree,
    request_review,
    resolve_review_thread,
)
from .term import DIM, YELLOW, _c, confirm, plain
from .verdict import (
    count_items,
    flatten_review,
    is_praline,
    overview_of,
    sign,
    status_key,
    status_label,
    unsign,
)

SEVERITY_LABEL = {
    "overall": "📋 OVERALL",
    "reply": "↩️  REPLY",
    "bug": "🐛 BUG",
    "warning": "⚠️  WARNING",
    "nit": "💬 nit",
}


RECENT_REVIEWS_IN_PROMPT = 8


def _format_review_log(repo_dir: Path, pr: PRInfo | None) -> str:
    """PRaline's own past reviews, as context for this one.

    Two things matter and both come from the log: what was already said about
    *this* PR on an earlier pass (so a re-review builds on it instead of
    repeating it), and what was said about the PRs around it (so a stack gets
    reviewed as one story rather than N unrelated diffs). Earlier passes over
    the same PR come first and are never crowded out by the recency window."""
    entries = config.load_review_log(repo_dir)
    if not entries:
        return ""

    same_pr = [e for e in entries if pr and e.get("number") == pr.number]
    others = [e for e in entries if not (pr and e.get("number") == pr.number)]
    chosen = same_pr[-RECENT_REVIEWS_IN_PROMPT:] + others[-RECENT_REVIEWS_IN_PROMPT:]
    if not chosen:
        return ""

    lines = []
    for e in chosen:
        mine = " (THIS PR, earlier pass)" if pr and e.get("number") == pr.number else ""
        head = (
            f"- **#{e.get('number')} {e.get('title', '')}**{mine} "
            f"by {e.get('author', '?')}, reviewed {e.get('reviewed_at', '?')}, "
            f"verdict `{e.get('status', '?')}`, "
            f"{e.get('comments_added', 0)} comment(s), {e.get('comments_left', 0)} reply(ies)"
        )
        lines.append(head)
        if e.get("summary"):
            lines.append(f"  - what I said: {e['summary']}")
    return "\n".join(lines)


# Review rules a repo can keep at its root, read the way Anthropic's managed
# review reads them: from the base branch only, so the PR under review cannot
# rewrite the rules it is judged by.
RULE_FILES = ("REVIEW.md", "CLAUDE.md", "AGENTS.md")
MAX_RULES_CHARS = 20_000


def _repo_rules(repo_dir: Path, ref: str) -> str:
    found = read_tree(repo_dir, ref, *RULE_FILES)
    return "\n\n".join(
        f"### {name}\n\n{found[name].strip()[:MAX_RULES_CHARS]}"
        for name in RULE_FILES
        if found.get(name, "").strip()
    )


def _base_ref(repo_dir: Path, repo: str, pr: PRInfo) -> str:
    """The base branch as a local ref, refreshed when the network allows.

    The knowledge base is read from here (see knowledge.load), so a stale ref
    only means slightly older knowledge, never the PR's own edits to it."""
    try:
        return fetch_remote_branch(repo_dir, repo, pr.base_branch)
    except FetchError:
        return f"origin/{pr.base_branch}"


def _build_review_prompt(
    repo_dir: Path,
    repo: str,
    custom_prompt: str | None,
    pr: PRInfo,
    level: int = hardness.DEFAULT,
) -> str:
    # The depth setting is orthogonal to the prompt itself: it says how hard to
    # look, not what to look for, so it applies to a custom prompt too.
    base = custom_prompt or prompts.DEFAULT_REVIEW_PROMPT
    base += "\n\n---\n" + hardness.get(level).addendum
    ref = _base_ref(repo_dir, repo, pr)
    entries, source = knowledge.load(repo_dir, ref=ref)
    if source:
        print(_c(f"  Knowledge base: {len(entries)} entries, from {source}.", DIM))
    rules = _repo_rules(repo_dir, ref)
    review_log = _format_review_log(repo_dir, pr)

    if rules:
        base += f"\n\n---\n## REPO REVIEW RULES (base branch `{pr.base_branch}`)\n\n{rules}"
    if entries:
        base += f"\n\n---\n## REPO KNOWLEDGE\n\n{knowledge.to_markdown(entries)}"
    if review_log:
        base += (
            "\n\n---\n## YOUR OWN RECENT REVIEWS IN THIS REPO\n\n"
            "These are reviews you (PRaline) already did here, newest last. Use them: do not "
            "repeat a point you already made on this PR, do carry a concern forward if the new "
            "diff still has it, and read a stacked PR in light of the one below it. If an earlier "
            "verdict no longer holds, say so plainly rather than pretending it never happened.\n\n"
            f"{review_log}"
        )
    return base


def _session_name(repo_dir: Path, repo: str, pr: PRInfo) -> str:
    """Name this review's Claude session, under claude_client.SESSION_PREFIX.

    The pass number is counted from the review log, so a re-review of the same
    PR reads "(review 2)". Only facts PRaline holds go in: the PR title is
    written by whoever opened the PR, and this string reaches argv."""
    passes = sum(1 for e in config.load_review_log(repo_dir) if e.get("number") == pr.number)
    return f"{repo} PR #{pr.number} (review {passes + 1})"


def log_review(repo_dir: Path, pr: PRInfo, review: dict, items: list[dict]) -> None:
    """Record this review in `.praline/review_log.json`, the memory that
    _format_review_log feeds back into later prompts."""
    config.append_review_log(
        repo_dir,
        {
            "number": pr.number,
            "title": pr.title,
            "author": pr.author,
            "url": pr.url,
            "head_sha": pr.head_sha,
            "base_branch": pr.base_branch,
            "head_branch": pr.head_branch,
            "reviewed_at": config.now_iso(),
            "status": status_key(review) or "unknown",
            "status_label": status_label(review),
            "summary": overview_of(review, items),
            **count_items(items),
        },
    )


def rerequest_review(repo: str, pr: PRInfo, reviewer_login: str) -> None:
    """Put yourself back in the PR's reviewer list after PRaline had its say,
    so an approval is two clicks away instead of a hunt through the PR list.

    Skipped for your own PRs (GitHub rejects that with a 422) and reported but
    never fatal: the review itself is already posted by the time we get here."""
    if not reviewer_login or reviewer_login.lower() == pr.author.lower():
        return
    try:
        request_review(repo, pr.number, reviewer_login)
        print(_c(f"  ✓ review re-requested from @{reviewer_login}", DIM))
    except Exception as e:
        print(_c(f"  ✗ could not re-request your review on #{pr.number}: {e}", YELLOW))


def build_comment_lookup(repo: str, number: int) -> dict[int, dict]:
    """Map review-comment id -> {author, body, path, line}, for showing reply
    context in the CLI (which thread/comment a `reply` item is answering)."""
    lookup = {}
    for c in get_pr_review_comments(repo, number):
        lookup[c["id"]] = {
            "author": "PRaline" if is_praline(c["body"]) else c["user"]["login"],
            "body": unsign(c["body"]),
            "path": c.get("path"),
            "line": c.get("line") or c.get("original_line"),
        }
    return lookup


def get_pr_status(repo: str, number: int, pr: PRInfo | None = None) -> dict:
    """Small pre-review snapshot: size of the diff and who's been commenting.

    Pass `pr` when the caller already holds a PRInfo from `get_pr`. The list
    endpoint omits the counts, so a PR that came from `list_open_prs` must be
    refetched and callers holding one of those should leave `pr` alone."""
    pr = pr or get_pr(repo, number)
    authors = get_pr_comment_authors(repo, number)
    return {
        "changed_files": pr.changed_files,
        "additions": pr.additions,
        "deletions": pr.deletions,
        "comment_count": pr.comment_count + pr.review_comment_count,
        "comment_authors": authors,
    }


def _format_existing_conversation(repo: str, number: int) -> str:
    """Render the PR's existing comment thread (top-level + line comments,
    including replies), tagged with comment IDs, so the model can see what's
    already been discussed and — for line comments — reply into the same
    thread instead of re-raising it or bolting on a disconnected new comment."""
    issue_comments = get_pr_issue_comments(repo, number)
    review_comments = get_pr_review_comments(repo, number)
    if not issue_comments and not review_comments:
        return ""

    def who(c: dict) -> str:
        return "PRaline (you)" if is_praline(c["body"]) else c["user"]["login"]

    entries = []
    for c in issue_comments:
        entries.append((c["created_at"], f"**{who(c)}** (general): {unsign(c['body'])}"))
    for c in review_comments:
        reply_tag = f" (reply to #{c['in_reply_to_id']})" if c.get("in_reply_to_id") else ""
        loc = f"{c.get('path')}:{c.get('line') or c.get('original_line')}"
        header = f"**{who(c)}** on {loc}, comment id `{c['id']}`{reply_tag}"
        entries.append((c["created_at"], f"{header}: {unsign(c['body'])}"))
    entries.sort(key=lambda e: e[0])
    return "\n".join(f"- {body}" for _, body in entries)


def _untrusted(text: str) -> str:
    """Fence PR-supplied text, so the prompt can tell the model it is data.

    A closing tag inside the text would end the fence early and let what
    follows pass for instructions, so any tag spelling in it is defused."""
    defused = re.sub(r"<(/?)untrusted", r"<\1untrusted-text", text, flags=re.IGNORECASE)
    return f"<untrusted>\n{defused}\n</untrusted>"


# A re-review diff larger than this is not "what changed since last time" in
# any useful sense (a rebase onto a moved base, typically), so it is left out.
MAX_INCREMENTAL_DIFF_CHARS = 100_000


def _changes_since_last_review(repo_dir: Path, repo: str, pr: PRInfo) -> str:
    """The diff from the head PRaline last reviewed to the current head, or ""
    on a first review, an unchanged head, or a history GitHub cannot compare
    (a force-push dropped the old head)."""
    previous = [
        e for e in config.load_review_log(repo_dir) if e.get("number") == pr.number
    ]
    old = previous[-1].get("head_sha") if previous else None
    if not old or old == pr.head_sha:
        return ""
    try:
        diff = get_compare_diff(repo, old, pr.head_sha)
    except Exception:
        return ""
    if not diff.strip() or len(diff) > MAX_INCREMENTAL_DIFF_CHARS:
        return ""
    print(_c(f"  Re-review: focusing on what changed since {old[:7]}.", DIM))
    span = f"{old[:7]}..{pr.head_sha[:7]}"
    return f"### Changes since your last review ({span})\n```diff\n{diff}\n```"


def _build_user_msg(repo_dir: Path, repo: str, pr: PRInfo, diff_section: str) -> str:
    conversation = _format_existing_conversation(repo, pr.number)
    body = (
        f"## PR #{pr.number}: {pr.title}\n\n"
        f"**Author:** {pr.author}\n"
        f"**Branch:** `{pr.head_branch}` → `{pr.base_branch}`\n\n"
        f"### Description\n{pr.body or '(none)'}\n\n"
    )
    if conversation:
        body += (
            "### Existing conversation on this PR (chronological, with comment ids)\n"
            "Read this thread carefully before looking at the diff for new issues. "
            "Do not re-raise anything already covered here: replied-to or "
            "discussed points are handled, even if you'd word it differently.\n\n"
            f"{conversation}\n\n"
        )
    if incremental := _changes_since_last_review(repo_dir, repo, pr):
        body += incremental + "\n\n"
    return _untrusted(body + diff_section)


def review_pr(
    repo_dir: Path,
    repo: str,
    pr: PRInfo,
    model: str,
    custom_prompt: str | None,
    interactive: bool = True,
    level: int = hardness.DEFAULT,
) -> dict:
    """Call Claude to review the PR. Returns parsed JSON response.

    PRs too large for GitHub's diff endpoint (406) fall back to a local git
    diff; `interactive` gates the explore-mode question there (auto mode has
    no prompts, so it enables explore mode directly).

    `level` is the hardness setting: at the top level the review additionally
    runs against a read-only checkout, so Claude can read around the diff."""
    try:
        diff = get_pr_diff(repo, pr.number)
    except DiffTooLargeError:
        return _review_huge_pr(repo_dir, repo, pr, model, custom_prompt, interactive, level)

    system_prompt = _build_review_prompt(repo_dir, repo, custom_prompt, pr, level)
    user_msg = _build_user_msg(repo_dir, repo, pr, f"### Diff\n```diff\n{diff}\n```")
    name = _session_name(repo_dir, repo, pr)
    if hardness.explores(level):
        raw = _ask_in_checkout(repo_dir, repo, pr, system_prompt, user_msg, model, name)
    else:
        raw = claude_client.ask(system_prompt, user_msg, model=model, session_name=name)
    review = claude_client.extract_json(raw)
    if hardness.verifies(level):
        review = _verify(review, diff, model, name)
    return review


def _verify(review: dict, diff: str, model: str, name: str) -> dict:
    """Drop the findings a second, skeptical pass cannot back with the code.

    Only new findings (`comments` and `bugs`) are checked. The summary and the
    replies answer the existing conversation, which this pass does not see. A
    verifier that fails keeps every finding: the review is still worth showing."""
    findings = [("comments", c) for c in review.get("comments", [])] + [
        ("bugs", b) for b in review.get("bugs", [])
    ]
    if not findings:
        return review
    listing = "\n\n".join(
        f"{n}. [{f.get('severity', 'bug')}] {f.get('file') or 'general'}:{f.get('line') or ''}\n"
        f"{f.get('body', '')}"
        for n, (_, f) in enumerate(findings, 1)
    )
    print(_c(f"  Double-checking {len(findings)} finding(s)...", DIM))
    try:
        raw = claude_client.ask(
            prompts.VERIFY_PROMPT,
            _untrusted(f"### Diff\n```diff\n{diff}\n```")
            + f"\n\n## Draft findings\n\n{listing}",
            model=model,
            session_name=f"{name} verify",
        )
        verdict = claude_client.extract_json(raw, "verification")
        if not isinstance(verdict.get("keep"), list):
            raise ValueError("no `keep` list in the reply")
        keep = {int(n) for n in verdict["keep"] if str(n).strip().isdigit()}
    except Exception as e:
        print(_c(f"  · verification failed ({e}); keeping every finding.", YELLOW))
        return review
    for d in verdict.get("dropped", []):
        if isinstance(d, dict):
            print(_c(f"  · dropped finding {d.get('n')}: {d.get('why', '')}", DIM))
    kept = [(kind, f) for n, (kind, f) in enumerate(findings, 1) if n in keep]
    return {
        **review,
        "comments": [f for kind, f in kept if kind == "comments"],
        "bugs": [f for kind, f in kept if kind == "bugs"],
    }


def _ask_in_checkout(
    repo_dir: Path,
    repo: str,
    pr: PRInfo,
    system_prompt: str,
    user_msg: str,
    model: str,
    name: str,
) -> str:
    """Run the review from a temporary read-only checkout of the PR head, so
    Claude can Read/Glob/Grep the code the diff sits in.

    The checkout is a convenience, not the review: if the PR head cannot be
    fetched (no network, no access to the fork), fall back to reviewing the
    diff on its own rather than failing."""
    try:
        fetch_pr_refs(repo_dir, repo, pr)
        worktree = add_pr_worktree(repo_dir, pr.head_sha)
    except Exception as e:
        print(_c(f"  · no checkout to explore ({e}); reviewing the diff alone.", DIM))
        return claude_client.ask(system_prompt, user_msg, model=model, session_name=name)

    print(_c("  Reading the repo around the diff...", DIM))
    try:
        return claude_client.ask(
            system_prompt + prompts.HARDNESS_EXPLORE_ADDENDUM,
            user_msg,
            model=model,
            timeout=claude_client.EXPLORE_TIMEOUT_S,
            readable=worktree,
            session_name=name,
        )
    finally:
        remove_pr_worktree(repo_dir, worktree)


DIFF_FILE = "PRALINE_DIFF.patch"


def _review_huge_pr(
    repo_dir: Path,
    repo: str,
    pr: PRInfo,
    model: str,
    custom_prompt: str | None,
    interactive: bool,
    level: int = hardness.DEFAULT,
) -> dict:
    """Review a PR whose diff GitHub refuses to render (406, ~300+ files).

    The diff comes from local git instead, which has no size limit. In explore
    mode the PR head is additionally checked out in a temporary worktree and
    Claude navigates it with read-only tools, paging through the diff from a
    scratch file, so the review survives diffs that would not fit in context."""
    name = _session_name(repo_dir, repo, pr)
    print(_c(f"⚠ Huge PR, careful: #{pr.number} exceeds GitHub's diff API limits.", YELLOW))
    print(_c("  Falling back to a local git diff (fetching the PR head from origin)...", DIM))
    fetch_pr_refs(repo_dir, repo, pr)
    diff = get_pr_diff_local(repo_dir, pr)
    diffstat = get_pr_diffstat_local(repo_dir, pr)
    # The last --stat line reads "N files changed, X insertions(+), Y deletions(-)".
    # PRInfo counts can't be used here: they are 0 unless the PR came from get_pr.
    print(f"  {diffstat.splitlines()[-1].strip()}")
    print(f"  Diff size: {len(diff.splitlines())} lines ({len(diff) // 1024} KB)")
    if hardness.verifies(level):
        # The double-check pass re-reads the whole diff, which is exactly what
        # does not fit here, so say it is skipped rather than imply it ran.
        print(_c("  Findings are not double-checked on a diff this size.", DIM))

    if hardness.explores(level):
        print(_c(f"  Depth {hardness.label(level)}: exploring the checkout anyway.", DIM))
        explore = True
    elif interactive:
        print(
            "  A diff this size may not fit the model's context in one prompt. In explore\n"
            "  mode, Claude instead reviews from a temporary read-only checkout of the PR\n"
            "  (Read/Glob/Grep only, credential files denied, no shell, no network) and\n"
            "  pages through the diff from a file. Declining inlines the full diff instead."
        )
        explore = confirm("Enable explore mode?")
    else:
        print(_c("  Auto mode: enabling explore mode (nobody around to ask).", DIM))
        explore = True

    if not explore:
        user_msg = _build_user_msg(repo_dir, repo, pr, f"### Diff\n```diff\n{diff}\n```")
        system_prompt = _build_review_prompt(repo_dir, repo, custom_prompt, pr, level)
        raw = claude_client.ask(system_prompt, user_msg, model=model, session_name=name)
        return claude_client.extract_json(raw)

    worktree = add_pr_worktree(repo_dir, pr.head_sha)
    try:
        (worktree / DIFF_FILE).write_text(diff)
        diff_section = (
            f"### Diff stat\n```\n{diffstat}\n```\n\n"
            f"### Diff\nToo large to include here. The full diff is in `{DIFF_FILE}` at the "
            "checkout root; read it in slices as instructed."
        )
        system_prompt = _build_review_prompt(repo_dir, repo, custom_prompt, pr, level)
        system_prompt += prompts.HUGE_PR_EXPLORE_ADDENDUM
        print(_c("  Explore mode: Claude is reviewing from a temporary checkout...", DIM))
        raw = claude_client.ask(
            system_prompt,
            _build_user_msg(repo_dir, repo, pr, diff_section),
            model=model,
            timeout=claude_client.EXPLORE_TIMEOUT_S,
            readable=worktree,
            session_name=name,
        )
    finally:
        remove_pr_worktree(repo_dir, worktree)
    return claude_client.extract_json(raw)


def _location(c: dict) -> str:
    """`path/to/file.py:12` or `path/to/file.py:12-15` for a range."""
    if not c.get("file"):
        return ""
    if not c.get("line"):
        return c["file"]
    start = c.get("start_line")
    span = f"{start}-{c['line']}" if start and start < c["line"] else str(c["line"])
    return f"{c['file']}:{span}"


def has_suggestion(c: dict) -> bool:
    """Whether the comment carries a one-click GitHub suggestion block."""
    return "```suggestion" in c.get("body", "")


def _quote(text: str, width: int = 76, max_lines: int = 3) -> str:
    wrapped = textwrap.wrap(plain(text).strip().replace("\n", " "), width=width)
    if len(wrapped) > max_lines:
        wrapped = wrapped[:max_lines]
        wrapped[-1] = wrapped[-1].rstrip() + "…"
    return "\n".join(f"  │ {line}" for line in wrapped)


def _display_comment(idx: int, total: int, c: dict, comment_lookup: dict | None = None) -> None:
    label = SEVERITY_LABEL.get(c.get("severity", "nit"), "💬")
    location = _location(c)
    print(f"\n{'─'*60}")
    if c.get("reply_to_id"):
        resolved_tag = "  ✓ marks resolved" if c.get("resolved") else ""
        print(f"[{idx}/{total}] {label} replying to comment #{c['reply_to_id']}{resolved_tag}")
        original = (comment_lookup or {}).get(c["reply_to_id"])
        if original:
            loc = original.get("path") or ""
            if original.get("line"):
                loc += f":{original['line']}"
            print(f"  context: @{plain(original['author'])} {('on ' + loc) if loc else ''}:")
            print(_quote(original["body"]))
        print()
    else:
        suggests = _c("  🔧 with suggestion", DIM) if has_suggestion(c) else ""
        print(f"[{idx}/{total}] {label}  {location}{suggests}")
    # A suggestion block is code: wrapping it would break the exact indentation
    # GitHub commits, so bodies carrying one are printed as written.
    body = plain(c["body"])
    print(body if has_suggestion(c) else textwrap.fill(body, width=80, subsequent_indent="  "))
    print()


def _prompt_action(c: dict) -> tuple[str, str]:
    """
    Ask the user: accept / reject / edit.
    Returns (action, final_body) where action is 'accept' | 'reject'.
    """
    while True:
        choice = input("  [a]ccept  [r]eject  [e]dit  > ").strip().lower()
        if choice in ("a", "accept"):
            return "accept", c["body"]
        if choice in ("r", "reject"):
            return "reject", c["body"]
        if choice in ("e", "edit"):
            print("  Enter new comment (blank line to finish):")
            lines = []
            while True:
                line = input("  > ")
                if line == "":
                    break
                lines.append(line)
            new_body = "\n".join(lines).strip()
            if new_body:
                return "accept", new_body
            print("  (empty, keeping the original)")


def run_approval_loop(review: dict, comment_lookup: dict | None = None) -> list[dict]:
    """
    Show all comments first, then go one by one. The overall summary is
    included as the first item — if accepted, it's posted as the top-level
    PR comment; the rest post as line/general review comments or, for
    `reply` items, as a reply into the original thread (see comment_lookup,
    which supplies the original comment's author/body for on-screen context).
    Returns list of accepted comments (with final body).
    """
    all_items = flatten_review(review)
    print(f"\n{'═'*60}")
    print(f"PRaline's verdict: {status_label(review)}")
    if not all_items:
        print("No comments to review.")
        return []

    print("OVERVIEW: all proposed comments")
    print(f"{'═'*60}")
    for i, c in enumerate(all_items, 1):
        label = SEVERITY_LABEL.get(c.get("severity", "nit"), "💬")
        loc = _location(c)
        if has_suggestion(c):
            loc += " 🔧"
        if c.get("reply_to_id"):
            original = (comment_lookup or {}).get(c["reply_to_id"])
            who = f" to @{original['author']}" if original else ""
            resolved_tag = " ✓resolves" if c.get("resolved") else ""
            loc = f"↩ reply{who} on #{c['reply_to_id']}{resolved_tag}"
        print(f"  {i:2}. {label}  {loc or '(general)'}")
        # One line in the overview, so a body with a suggestion block in it
        # doesn't spill its newlines across the list.
        preview = " ".join(plain(c["body"]).split())
        print(f"      {preview[:80]}{'…' if len(preview) > 80 else ''}")

    print(f"\n{'═'*60}")
    print("REVIEW: comment by comment")
    print(f"{'═'*60}")

    accepted = []
    for i, c in enumerate(all_items, 1):
        _display_comment(i, len(all_items), c, comment_lookup)
        action, final_body = _prompt_action(c)
        if action == "accept":
            accepted.append({**c, "body": final_body})
            print("  ✓ accepted")
        else:
            print("  ✗ rejected")

    return accepted


def post_accepted_comments(repo: str, pr: PRInfo, accepted: list[dict]) -> list[dict]:
    """Post each item, carrying on past a failure. Returns the items that failed."""
    failed: list[dict] = []
    if not accepted:
        print("Nothing to post.")
        return failed

    print(f"\nPosting {len(accepted)} comment(s) to PR #{pr.number}...")
    for c in accepted:
        file_ = c.get("file")
        line_ = c.get("line")
        reply_to_id = c.get("reply_to_id")
        body = sign(c["body"])
        try:
            if reply_to_id:
                post_pr_review_reply(repo, pr.number, reply_to_id, body)
                print(f"  ✓ reply to comment #{reply_to_id}")
                if c.get("resolved"):
                    try:
                        thread_id = find_review_thread_id(repo, pr.number, reply_to_id)
                        if thread_id:
                            resolve_review_thread(thread_id)
                            print(f"    ✓ marked thread #{reply_to_id} resolved")
                    except Exception as e:
                        print(f"    ✗ could not resolve thread: {e}")
            elif file_ and line_:
                start = c.get("start_line")
                post_pr_review_comment(
                    repo, pr.number, body, file_, line_, pr.head_sha, start_line=start
                )
                span = f"{start}-{line_}" if start and start < line_ else str(line_)
                print(f"  ✓ line comment on {file_}:{span}")
            else:
                post_pr_comment(repo, pr.number, body)
                print("  ✓ general comment")
        except Exception as e:
            print(f"  ✗ failed: {e}")
            failed.append(c)
    return failed
