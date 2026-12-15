# Ghost design

The [shell](../shell/main.ts) gives Ghost a workspace, a portable home and
an optional knowledge base. A shell runs one daemon per selected conversation.
Embedders that supply only a single `Volume` retain the legacy `/.ghost`
layout and shared consolidation.

The goal is to keep the same agent as you move between projects, let several
agents work from the same knowledge, and keep each conversation focused.

The [companion proposal](COMPANION.md) describes opt-in observations in the
same conversation, including when the agent can stay silent.

## Using Ghost

The default agent is `main`. To add Ada, put a Markdown description in
`~/.ghost/agents/ada/soul.md`, with optional YAML frontmatter containing
`agent_name: Ada`. Put her picture in `avatar.png` beside it. Without a soul,
the agent starts with the built-in personality. All settings are optional.

An example `~/.ghost/settings.json` connects two repositories to one KB.

```json
{
	"agent": "ada",
	"model": "gpt-6.3-astra",
	"effort": "medium",
	"kbs": { "work": "~/work", "personal": "~/personal" },
	"workspaces": { "~/src/justfiles": "work", "~/src/app-notes": "work" }
}
```

The daemon reads `model` and `effort` at startup. Home settings override the
shell settings. Use `ghost status` to check the running daemon's `context`.
For chats and quick commands, `effort` accepts `minimal`, `low`, `medium`,
`high`, `xhigh` or `max`, subject to model support. Omit it to use the
provider default. A quick command can override either setting with
`--model` or `--effort`. In Emacs, a command's `:effort` overrides
`ghost-quick-effort`, which in turn overrides the daemon setting.

Run `ghost context` to inspect the resolved selection without starting a daemon.
Use `ghost --agent ada --workspace ~/src/justfiles --kb work ask "What did we decide?"`
to choose explicitly. The same options apply to watch, status, abort and other
commands. Flags override `GHOST_AGENT`, `GHOST_WORKSPACE` and `GHOST_KB`.
The CLI defaults to the current directory. A KB can be a configured name,
a directory, or `-` for none. A workspace default overrides the optional
global `kb` setting. Use absolute or home-relative paths in settings.
Unreachable directories fail selection. Detach an offline KB with `--kb -`.

Add the [Emacs directory](../shell/emacs) to `load-path` and load `ghost`.
Keep the Emacs modules, CLI and daemon on the same version. Emacs uses
one `ghost watch --json` stream to draw the transcript and sends asks with
`--reply-only`. Ordinary `ghost ask --json` clients still get a stream.
Use `M-x ghost-switch-agent`, `ghost-switch-kb` and `ghost-pin-workspace`.
A prefix argument unpins the workspace. An empty KB selection restores
defaults. Use `ghost-open-agent`, `ghost-open-kb` or `ghost-open-workspace`
to browse in Dired. A draft stays with its original selection until sent.

The default `ghost-avatar` setting, `portrait`, uses the tab line and header
line for two rows of text beside one portrait. The first row shows the
agent's name and status. The second shows model, last reply date when
space allows, and token counts. Below 52 text columns, Ghost shortens
the queue and token counts. Choose `compact`, `banner` or nil for a
single row. Changes apply to open transcripts. The transcript has its
own mode line with shortcuts and activity. The global mode line shows the
agent's name and activity without a second portrait.

For an animated portrait put `sprites.png` and `sprites.json` beside
`avatar.png` in the agent directory. The PNG is a grid of square tiles
without gaps. Number tiles from zero across each row, then down.
Each pair in the JSON gives a tile number and a duration in milliseconds.
For example, a row of four 32px tiles could use this file.

```json
{
	"tile": 32,
	"states": {
		"idle": [[0, 5000], [1, 200]],
		"thinking": [[1, 700], [2, 400]],
		"working": [[2, 200], [3, 200]],
		"writing": [[0, 200], [3, 200]],
		"done": [[1, 600]]
	}
}
```

Only `idle` is required. Missing states use it. A successful foreground
reply plays `done` once. Other states loop. Background observations
do not change the animation. Switch away and back to reload the files.
Missing or invalid sheets and the compact and banner layouts use
`avatar.png`.

In a graphical sidebar, `ghost-ask` reads in a temporary minibuffer-only
child frame at the foot of the transcript. It uses the echo area when
adjacent and stays inside the sidebar when another window sits below it.
The prompt wraps up to three rows, then scrolls to follow the cursor.
When the transcript is hidden or full-width, or child frames are unavailable,
Emacs uses its ordinary minibuffer. Use `C-u RET` in the transcript to
compose a multiline ask.

### Existing installations

To keep the old soul, avatar and skills in place, set `GHOST_HOME` to
`~/files/.ghost` for both clients. Alternatively copy the desired agent
files and skills into the new home. Review old `user.md` and `core.md` before
putting shared information in `user/profile.md` and `user/core.md`. Keep
persona-specific lessons in `agents/<id>/core.md`. The shell leaves old
files and the original conversation database intact. New conversations
start fresh so legacy notes from unrelated projects stay out of the prompt.
Existing shell sign-ins are reused. New credentials live under the shell's
private directory.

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

KB names, paths and workspace defaults belong in configuration. For local
directories the task key hashes the canonical workspace and KB paths. It
partitions daily notes and transcripts beneath each agent and selects a
database together with the home and agent ID. Two aliases to one directory
share context. Moving a directory starts a fresh task without changing the
agent's core memory. A workspace or KB needs no
Ghost-specific files.

## Conversation state

The shell gives Pi a local SQLite database for each selection. Pi records
inputs, tool work and answers there so a restart can resume a turn and a
retry can recover the outcome of the same request.

Pi compacts the model context as it fills. The daily boundary and
`ghost new` start a fresh session. Neither operation frees old SQLite
entries. Reopening a conversation resumes it even above 64 MiB.

Pi schedules resets, follow-ups and steering. Ghost saves notes on the
conversation each reset ended. It checks storage only during shutdown.
If live SQLite pages exceed 64 MiB, Ghost can reclaim space once Pi has
closed. The session must still be empty after a reset, with the notes and
transcript saved and no work in progress or queued. A handoff or a new
turn keeps that session intact, even when the daemon is idle.

Cleanup preserves the session ID, consolidation date, transcript numbering
and outcomes of the latest 50 asks and 50 observations. The next startup
can finish removing old tables if cleanup was interrupted.

## Workspace and shell

Ghost adapts a `Volume` to Pi's file tools. A host can supply a Pi `Shell`
as `GhostDeps.bash`. Use `scope: 'volume'` for an implementation that sees
only workspace paths. The macOS shell uses `scope: 'device'`, maps the
working directory to disk and sets `$GHOST_VOLUME`. The host enforces the
credential directory exclusion. Pi handles command execution, cancellation
and output limits. A host without an adapter can still use the file tools.
A custom tool with the same name replaces a built-in.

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

**Switching KBs within one workspace.** Start or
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
Count with the `o200k_base` tokenizer. Warn when content is omitted and leave the original files intact. Never
automatically rewrite a user-authored profile or soul to make it fit.

### Monitoring the starting load

Before the first ask, the portrait header shows the estimated starting
load and model capacity, for example `Base ~2.2k / 272k`. When the provider
reports input tokens, the header shows the last request instead, for
example `Last input 68k / 272k`. The single-row layouts keep the starting
estimate and percentage. Use `M-x ghost-context-usage` or `C-c C-i` in
the transcript for the breakdown. In `ghost status`, `context` holds the
starting estimate and `lastInputTokens` holds the latest input. The header
omits the ratio when the model's window size is unknown.

Ghost previews the rendered sections on open and reset and measures them
again on each turn after applying the individual caps. The estimate adds
the tool declarations and excludes provider formatting, conversation
history, the ask, selected text and tool results. It imposes no extra cap.
After a reply, `lastInputTokens` shows the provider's input for the latest
request, including cached tokens. The existing `usage` totals accumulate
across requests and can exceed the window.

## Where a new observation goes

The system prompt teaches the ownership rules. Tools bind a write to the
selected destination, enforce its budget and report whether it succeeded.
The model classifies the information without having to choose a disk path.
The [memory tools](./memory-tools.ts) implement these operations.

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
as history. A task keeps hashes of promoted lines so exact matches stay out
of both recent notes and subsequent consolidation. Paraphrases require
judgment by the agent.
Citations and links between KB pages belong in the KB. Never replace a fact
with a pointer such as “read `../design/sync.md` for the details.” Resolve
the subject afresh through the attached KB when the user needs it again.

If the KB is absent, read-only or unavailable, keep the observation in its
original notes. Report an unsuccessful requested write. Never discard the
only copy or send it to whichever KB happens to be selected later.

## KB integration

The shell can give Ghost an optional
[`Volume`](../fs/volume.ts) rooted at the selected KB. Keep that binding
separate from Ghost home and the workspace. An ordinary directory is enough.
Use the KB's own index, search and conventions to find and update material.
The shell uses a subset of Volume operations for home and KB files. Local
bindings skip symbolic links and need no index. The workspace opens the
existing `fsStore` on first use of a built-in file tool, an observation's
`read_source` included, which may create a `.jfs` index there. Watching or switching alone requires no scan.

A shell can also expose a well-described tool such as `ken` through the
existing [tool contract](./types.ts). Describe which KB it targets, how to
query it, what it can change and how it reports success. The agent can use
it alongside files. A future tool could query a remote database without a
local path at all. Keep local paths out of the memory rules and make the
KB's identity independent of how the shell reaches it.

Remote access, a provider framework and a dependency on `ken` are outside
this design's first implementation.
