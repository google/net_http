---
name: net-http-tools
description: Help contributors set up and synchronize a google/net_http checkout while respecting their existing environment and version-control workflow.
---

# Net HTTP Tools

Help contributors work with the `google/net_http` repository. Use these
instructions only for the setup or synchronization the user requests; they do
not prescribe a single workflow for every contributor.

## Before making changes

Inspect the existing environment first and preserve the user's work:

- Identify the current checkout, its working-tree state, remotes, operating
  system, and the user's version-control workflow. A checkout may use Git,
  Jujutsu (`jj`), or another workflow; do not assume Git commands are the
  appropriate way to modify it. A Git-backed jj checkout may also have a `.git`
  directory, so its presence alone does not establish a Git workflow.
- Prefer the existing checkout and remote names. Do not assume a path, a fork,
  specific remote names, or access to Google-internal tools.
- If the workflow, intended checkout, remote, or desired operation is unclear,
  ask before making changes. Preserve uncommitted changes and do not switch
  branches or workspaces as a side effect of inspection.
- Do not reset, delete, or rename branches, rewrite history, or force-push as
  part of setup or synchronization. Do not push unless the user requested it.

## Setup

1. If a suitable checkout already exists, use it. Otherwise, ask where the user
   wants the checkout and whether they intend to work from a fork or directly
   from the upstream repository. Clone only after these choices are clear.
2. Check whether the tools needed for the requested workflow are available.
   `gh` is optional unless the requested operation needs it. If installation or
   authentication is needed, explain the platform-appropriate steps and let the
   user handle privileged installation and interactive authentication. Suggest
   `glinux-add-repo` only when the user has established that they use gLinux.
3. Inspect existing remotes before proposing changes. If an upstream remote is
   needed, use the user's preferred name and the upstream URL
   `https://github.com/google/net_http`; do not overwrite an existing remote.
4. Report the resulting checkout and remote configuration. Do not claim that
   repository dependencies, builds, or tests are configured unless verified.

## Synchronization

1. Identify the upstream remote and relevant branch or bookmark from the
   existing configuration and the user's workflow. If uncertain, ask.
2. Inspect the local working state and available remote-tracking information.
   Explain if a fetch is needed to establish the current upstream state; fetch
   only the relevant remote when appropriate for the user's workflow.
3. Report whether the local and upstream histories have diverged and whether
   there are uncommitted changes. Propose a workflow-appropriate next step;
   do not assume that updating a Git `main` branch is appropriate for jj.
4. Only update local history or push when the user has requested the specific
   operation and its effects are clear. Preserve existing work; if the operation
   would require a reset, history rewrite, branch deletion or rename, or force
   push, stop and explain the situation instead.
