---
name: knowledge
description: Build, update or read PRaline's shared knowledge base for this repo (conventions, invariants, pitfalls, lessons from merged PRs). Use when the user asks to build or refresh the PRaline knowledge base, asks what PRaline knows about the repo, or presses Update in the PRaline knowledge panel.
---

# PRaline's knowledge base

The knowledge base lives in `.praline-kb/` at the root of the reviewed repo: one small markdown file per entry, grouped in folders by section, plus `map.json` for the module map. It is meant to be committed, so every teammate's reviews use the same knowledge. Reviews read it from the PR's base branch, so a PR cannot change the knowledge it is reviewed against.

Pass the checkout path the request names as `repo_dir` to every PRaline tool, else the session's working directory, as an absolute path.

## Reading it

Call the PRaline MCP tool `knowledge_base`. It says where the entries are, how many each section holds, when it was last updated, and which PRs merged since. Pass `include_content` when you need the entries themselves, to answer a question about the repo's conventions or past lessons. Quote entries by their file path.

Point the user at `/praline-knowledge` for the panel view.

## Building or updating it

1. Call `knowledge_base` first. A first build reads the whole codebase and takes several minutes; an update reads recent commits and merged PRs and is cheaper. Say which one is about to happen.
2. Call `update_knowledge_base`. Leave `redraw_module_map` at its default for a first build. For a routine update, set it to false unless the user asked for the map or the code's structure changed: it is the most expensive call PRaline makes.
3. Report the changes from the tool's `log`: entries added, updated and removed, with the reason for each removal.
4. Tell the user to look over `git diff -- .praline-kb/` and commit it, so their teammates get it. Do not commit it yourself unless they ask. If git reports a conflict in a `.praline-kb/` file, it is one short file: help resolve it by keeping the more specific wording and the union of the `sources`.

An entry can be edited by hand like any other file. Keep the header (`title`, `sources`, `updated`) intact.
