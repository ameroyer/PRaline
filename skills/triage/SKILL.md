---
name: triage
description: Show which open pull requests need attention, using PRaline. Use when the user asks what is new on the repo, which PRs to look at, or for a PR digest.
---

# What needs attention

Pass the session's working directory, as an absolute path, as `repo_dir` to every PRaline tool.

1. Call the PRaline MCP tool `list_prs`. It returns the open PRs in review order (oldest first, a stacked PR after the one it builds on), each with a blurb, whether it is new or updated since the last check, and PRaline's last verdict.
2. Show one table: number (linked to its URL), title, author, state (new, updated, draft), and PRaline's last verdict with "new commits since" when `behind` is true. Drafts last.
3. Below it, name the PRs worth reviewing first: new or updated, not drafts, and either never reviewed or behind. One line each, with the reason.
4. Offer to review one with the `praline:review` skill, and mention `/praline-prs` for the panel.
5. Only if the user asks to acknowledge them, call `check_new` with `mark_seen` set to true.
