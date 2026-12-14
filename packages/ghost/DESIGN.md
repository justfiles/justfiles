# Ghost design

This document describes the target design. Today a shell opens one conversation
and gives Ghost one `Volume` for working files, memory and transcripts. The
[layout](./paths.ts) already allows several agent identities, but the
[prompt](./sections.ts) reads the soul of `main`, shared memory and recent
notes from every shell. [Consolidation](./consolidation.ts) feeds those notes
back into the same shared memory.

The goal is to keep the same agent as you move between projects, let several
agents work from the same knowledge, and keep each conversation focused.

## What changes when you switch buffers?

Suppose Ada is helping you edit a file in the Just Files repository. The
selected knowledge base (KB), `work`, covers the whole company. You switch
to a second repository, then ask Alice to review a decision there.

| Selection | First ask | Switch repository | Switch agent |
| --- | --- | --- | --- |
| Agent | Ada | Ada | Alice |
| KB | work | work | work |
| Workspace | justfiles | app-notes | app-notes |
| Conversation | Ada in justfiles | Ada in app-notes | Alice in app-notes |

Returning to Ada in `justfiles` resumes her conversation there. Alice can find
the same decision in `work` without inheriting Ada's private assessment of it.
Either agent can also work with no KB attached.

The **workspace** is the root for the task's file tools and project rules.
The asking directory can be a subdirectory. The **KB** is where the agent
looks up and records established knowledge. They can point at the same
directory, but selecting one does not require changing the other.

## Who owns what?

| Scope | Keep here | Who sees it by default |
| --- | --- | --- |
| User | Profile, stable personal facts, preferences and goals | All of the user's agents across KBs |
| Agent | Soul, avatar, experience, reflections, daily notes and transcripts | That agent across its shells |
| KB | Verifiable facts, evidence, references and documented decisions | Anyone using that KB |

A KB can record who held a view or made a decision and why. An agent's
unattributed opinion belongs in its own notes. For example, “I think SQLite
would help” is a private observation. “The team chose SQLite for this project”
belongs in the KB with the decision record as evidence. “The user prefers
seeing trade-offs before a recommendation” belongs in user memory if it is
a general preference.

### Ghost home

The shell resolves `GHOST_HOME`, defaulting to `~/.ghost`. The user can put
it on a synced volume. Ghost requires no particular workspace or KB layout
and no longer needs `~/files` as a common parent.

```text
~/.ghost/
  settings.json
  user/
    profile.md
    core.md
  skills/
  agents/
    <id>/
      soul.md
      avatar.png
      core.md
      daily/
      transcripts/
      shells/
      skills/
```

The user maintains the profile and can inspect and edit the Markdown files.
Shared skills are available to every agent. Each agent can also have its own
skills. Shell records describe devices. The live conversation database,
locks, sockets and credentials stay outside the portable home under the
shell's control.

KB names, paths and workspace defaults belong in configuration. Moving a KB
should require changing only its binding. A workspace or KB needs no
Ghost-specific files.

## How an ask gets its context

- The user explicitly chooses an agent and can select, change or detach a KB.
  A workspace can supply a default KB. An explicit selection takes precedence.
- Emacs resolves the workspace when the user starts an ask. Use the project
  root, falling back to the buffer's directory for a loose folder. Allow the
  user to pin a root. The transcript and compose buffers retain their source
  workspace. The CLI starts from the caller's working directory.
- Capture the agent, workspace, asking directory and KB together. Keep that
  selection through composition, queueing, tool calls, retries and recovery.
  Switching buffers or agents must never redirect an outstanding write.
- Resume a conversation per agent and workspace on the shell. Keep task
  notes scoped to the workspace and KB where they originated.
- In Emacs, show the active agent's name and avatar alongside the workspace
  and KB. Let the user switch agents and KBs and visit the agent home,
  workspace or local KB directly. Watch, steer, abort, transcript links and
  late replies must follow the conversation they belong to.

**Proposed default for switching KBs within one workspace.** Start or
resume a separate conversation for each KB, including the choice of no KB.
This keeps earlier search results out of the new context. Switching back
restores the previous conversation.

Context selection controls what Ghost brings into a turn. Machine tools
such as the shell's real Bash can reach beyond the workspace. Hosts that
need access isolation must enforce it at the tool and filesystem boundaries.

## What fits in a turn?

Give every persistent input a hard cap. These are starting budgets in tokens,
measured on the rendered sections. The catalogue budget covers both skill
directories together.

| Input | When included | Cap |
| --- | --- | ---: |
| `user/profile.md` | Every turn | 1,000 |
| `user/core.md` | Every turn | 2,000 |
| `agents/<id>/soul.md` | Every turn | 2,000 |
| `agents/<id>/core.md` | Every turn | 2,000 |
| Skill catalogue | Every turn | 1,000 |
| Relevant recent notes | When available | 2,000 |
| **Maximum** | | **10,000** |

This budget covers persistent context only. System instructions, tool
definitions, the conversation and retrieved material use additional space.
Load skill bodies, older notes, transcripts and KB content on demand. Select
recent notes for the current agent and task before applying the cap.

Check size on write and consolidate generated memory before it fills up.
Merge duplicates, reconcile corrections and retire obsolete entries. Check
again when building the prompt because people can edit files directly.
Warn when content is omitted and leave the original files intact. Never
automatically rewrite a user-authored profile or soul to make it fit.

## Where a new observation goes

The system prompt teaches the ownership rules. Tools bind a write to the
selected destination, enforce its budget and report whether it succeeded.
The model classifies the information without having to choose a disk path.
The following names illustrate the operations.

| Operation | Policy |
| --- | --- |
| `remember` | Record an observation privately. Use this when uncertain. |
| `rememberUser` | Save an explicit or well-established, stable fact about the user in shared core memory. |
| `recordFact` | Record supported knowledge and its source in the selected KB. |
| `recall` | Search the requested scope on demand. |

Take daily notes automatically per agent and shell. Keep enough origin
information to distinguish tasks without embedding KB paths in the prose.
Consolidate an agent's notes into its own bounded memory. Promote only
information that meets the destination's criteria. A private inference about
one interaction should never automatically become a preference for all agents.

**Memory must make sense with the KB disconnected.** Once a KB write
succeeds, remove the redundant fact from active memory. Keep any independent
lesson the agent learned. Preserve the original daily notes and transcript
as history, and avoid injecting the promoted fact again through recent notes.
Citations and links between KB pages belong in the KB. Never replace a fact
with a pointer such as “read `../design/sync.md` for the details.” Resolve
the subject afresh through the attached KB when the user needs it again.

If the KB is absent, read-only or unavailable, keep the observation in its
original notes. Report an unsuccessful requested write. Never discard the
only copy or send it to whichever KB happens to be selected later.

## KB integration

For the first implementation, the shell can give Ghost an optional
[`Volume`](../fs/volume.ts) rooted at the selected KB. Keep that binding
separate from Ghost home and the workspace. An ordinary directory is enough.
Use the KB's own index, search and conventions to find and update material.
The file tools for a workspace continue to resolve paths in that workspace.

A shell can also expose a well-described tool such as `ken` through the
existing [tool contract](./types.ts). Describe which KB it targets, how to
query it, what it can change and how it reports success. The agent can use
it alongside files. A future tool could query a remote database without a
local path at all. Keep local paths out of the memory rules and make the
KB's identity independent of how the shell reaches it.

Remote access, a provider framework and a dependency on `ken` are outside
this design's first implementation.
