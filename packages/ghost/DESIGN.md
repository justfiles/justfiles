# Ghost design

**One conversation.** One person talks to one agent in one
continuous conversation on a shell. The person can move between projects
while talking. A workspace tells Ghost where to act on this request.
A knowledge base (KB) tells it where to look up and record established
facts. Neither selects a conversation. Enable [companion mode](COMPANION.md#what-the-user-controls)
once to follow activity across Emacs. Switching projects alone causes
no inference.

**One diary.** Sensei remembers the morning's MacBook setup and the
afternoon's Linux build as one day. Each shell runs its own tools and
keeps its live conversation local. Sensei can look up a past exchange
from either machine once the files sync.

The [shell](../shell/selection.ts) selects one daemon and
database per home and agent on this device. Every turn binds its tools to
the request's origin. Each [shell](#shell-setup) writes its own part of
the agent's [daily journal](#daily-journal). Ghost reads the contributions
in chronological order and keeps session transcripts on their original paths.
Embedders supplying a single `Volume` keep the existing `/.ghost` layout
and shared consolidation.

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
Its `home` and `agent` select the conversation, kept in `runtime`; its
`origin` is where an ask or observation from here acts. Use
`ghost --agent ada --workspace ~/src/justfiles --kb work ask "What did we decide?"`
to choose explicitly. `--agent` and `GHOST_AGENT` choose the conversation
for every command. `--workspace` and `--kb` only change an ask's or
observation's origin. Flags override `GHOST_AGENT`, `GHOST_WORKSPACE` and `GHOST_KB`.
The CLI defaults to the current directory. A KB can be a configured name,
a directory, or `-` for none. A workspace default overrides the optional
global `kb` setting. Use absolute or home-relative paths in settings.
Unreachable directories fail selection. Detach an offline KB with `--kb -`.
An ask or observation also carries `--from NAME`, a short label such as
`Emacs`, and `--file PATH`, the file in the workspace it is about. The
model reads them above the input with the workspace and directory, as
`[Emacs · ~/dev/justfiles · packages/ghost/ghost.ts]`.

Add the [Emacs directory](../shell/emacs) to `load-path` and load `ghost`.
Keep the Emacs modules, CLI and daemon on the same version. Emacs uses
one `ghost watch --json` stream to draw the transcript and sends asks with
`--reply-only`. Ordinary `ghost ask --json` clients still get a stream.
Use `M-x ghost-switch-agent`, `ghost-switch-kb` and `ghost-pin-workspace`.
A prefix argument unpins the workspace. An empty KB selection restores
defaults. Use `ghost-open-agent`, `ghost-open-kb` or `ghost-open-workspace`
to browse in Dired. A draft stays with its original selection until sent.
Another project or KB keeps `*ghost*`, its watch and unseen mark: only
another agent or home shows another conversation. A path in an entry
opens in the workspace of the input it answers, which the watch gives
with each entry.

The default `ghost-avatar` setting, `scene`, shows a room above the agent's
status in graphical Emacs. The 96 px opening stays centered until the
character reaches an edge, then follows the walk. Above 1280 px the room
stays centered at its full width. The line below keeps the name and
availability, adding input tokens and model as space permits.

### Pair a character with a room

Emacs reads the character from `agents/<agent>/character/` in the selected
Ghost home. Renaming the agent carries its character with it. Rooms live
in the shared `scenes/` directory of that home. The CLI needs no rendering
settings. The Emacs package ships without character or room artwork.

Put `body.png`, `body.json` and `config.json` together in the character
directory. For example, this `config.json` selects `scenes/library/` and
makes the character linger near locations tagged `quiet`.

```json
{
  "scene": "library",
  "idle": {
    "walkSpeed": 0.85,
    "staySeconds": 12,
    "preferences": { "quiet": 4 }
  }
}
```

Both fields are optional. Use `{}` for a portrait with default idle
settings. With a conversation open and `ghost-avatar` set to `scene`,
use `M-x ghost-preview-scene` to try a room until you change conversations
or reload. `M-x ghost-select-scene` saves the choice for this agent and
reloads it. `M-x ghost-reload-appearance` discards a preview and rereads
the saved files. Scene names allow letters, digits, hyphens and underscores.

* The character atlas uses a shared pixel grid. The native
  32 × 60 drawing starts at (4, 2) in a 40 × 64 cell with pivot (20, 62).
  The 32 × 32 portrait at (4, 1) comes directly from the same cell. Supply
  `stand`, `idle`, `walk`, `think` and `work` clips for each of `front`, `se`,
  `east`, `ne`, `back`, `nw`, `west`, `sw`. Name clips like `work-sw`. A bare
  direction is also accepted for standing. Each frame is a pair of tile
  index and duration in milliseconds. Set `walkSpeed` as a multiplier and
  `staySeconds` as the target average. Emacs draws a new duration on each
  arrival. A 12-second target gives 2–22 seconds before room limits.
  The idle animation loops until departure. The highest
  matching tag weight in `preferences` determines the relative chance of
  visiting a reachable destination. Untagged locations have weight one.
* Dialogue requires one `talk.neutral` clip. The existing `talk-front` or
  `talk` also works. A character can add `talk.<emotion>` and an optional
  `listen.<emotion>` for the following eight seconds. The listening clip
  repeats or ends early to fit. Without it, the scene uses `listen.neutral`
  or front idle. A missing talking clip falls back to neutral speech.
  The character owns the entire gesture, including any turn.
* Each shared room has a `scene.json` and
  `layers.png` in `scenes/<scene>/`. Stack three 1280 × 352 layers vertically
  in room, furniture, foreground order. The opening begins at row 128.
  A location specifies the projected feet at `x`, `foot`, the projected
  `height` in pixels, `facing`, optional `tags` and whether furniture is in
  front (`behind`). An optional `maxStaySeconds` (1–300) caps an idle
  stop even mid-loop, so a quick peek stays brief across characters.
  The dialogue location can omit facing. Map activity
  names to `think` or `work` in `activities`, place actions in `actions`,
  and list allowed idle walks from each location in `paths`.

A room can stage thinking at a board and work at a desk. Tool use and
streaming text share a single writing loop. A completed foreground
answer triggers speech once. The character listens at the dialogue spot
for eight seconds before resuming its route. New foreground activity
interrupts the pause. Background observations leave the animation alone.

Emacs removes recognized expression cues from displayed assistant replies
and copied answers. The saved history keeps the original Markdown. Use
backticks for literal examples. `ghost-expression-cues` lists the prompt
vocabulary. Names from the loaded character's `talk.*` clips also work.
Portrait speech follows changes as text arrives. A scene plays the final
cue once when the reply is complete. For instance, `[curious]Try this.`
selects `talk.curious` and then `listen.curious` when available.

Emacs builds each pairing in the background with Node and ImageMagick 7
(`magick`). The cache under the XDG cache directory, `ghost/scenes/`, is
keyed by the compiler and all five input files. The portrait remains
available during compilation or when the tools are missing.

If no room is available, `scene` falls back to `portrait`. Select `portrait`
explicitly for a character beside two rows of information. Choose
`compact`, `banner` or nil for a single row. Changes apply to open
transcripts. The transcript has its own mode line with shortcuts and
activity. The global mode line shows the agent's name and activity
without a second portrait.

### Directed playback in Emacs

Load `ghost-appearance` directly to animate a character without a conversation.
`ghost-appearance-capabilities` takes an agent directory and returns its
default scene, speaking emotions, reactions and activities. Call
`(ghost-appearance-prepare agent 96 scene)` before playback. A nil scene
selects the portrait alone. Preparation waits for the cache on a miss and
signals an error if the requested art is unavailable.

`(ghost-appearance-sample performance action elapsed-ms emotion)` advances
the portrait and optional room together and returns milliseconds to the
next frame in either view. Use `talk` and `listen` with an emotion symbol,
or `idle`, `thinking` and `working`. The caller resets elapsed time for
each cut. Speech repeats without the entrance effect. Directed poses stay
in place until interrupted. Use `ghost-sprite-slice` and `ghost-scene-row`
on the two views to draw the sampled instant.

### Standalone portraits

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
persona-specific lessons in `agents/<id>/core.md`. The shell reuses
existing sign-ins and keeps new credentials in its private directory.

### Moving from workspace conversations

On first use, start one fresh session for the agent on this shell. Leave
the old databases intact. Never replay queued work from several databases
into a shared conversation or guess which old thread to resume. Read that
agent's existing task-scoped notes and mirrored transcripts in place for
recall. Preserve their dates, shell IDs and original source references.
Unknown old workspace hashes can stay unknown. Never combine private
histories from different homes or agents.

Use the [Ghost home](#ghost-home) layout for new entries. A restart or an
interrupted upgrade must neither duplicate an entry nor make an older file
unreadable. Explain the broader recall scope before upgrading a home that
previously relied on workspace separation.

**What becomes visible.** Before the upgrade, an agent recalled only the
notes and transcripts of the workspace and KB it was asked from. After it,
the agent's recall and transcript tools read every older task's notes and
transcripts of that agent and home, from every shell, and the live
conversation carries what was said in one workspace into the next ask from
another. Detaching a KB, choosing another workspace or `ghost new` does
not hide them. Keep histories that must stay apart in separate homes or
agents before upgrading, or move their files out of the home.

**Upgrade sequence.**

1. Let running asks finish. An older daemon keeps serving its own clients
   until it goes idle, then exits.
2. Update the CLI, the daemon and the Emacs modules together. A client
   without an origin in its asks and observations is refused, never sent
   to a guessed workspace.
3. The first command of the new version starts the agent's daemon in a new
   runtime directory, named by home and agent, with an empty database.
   That is the fresh session. Every later start, a second upgrade
   included, resumes it.
4. The old runtime directories, their databases, queued work and the
   task-scoped files in the home stay as they were. Nothing reads the old
   databases. Remove them by hand once nothing older runs.

## What changes when you switch buffers?

In Ken, Sensei explains why a build failed. You open Justfiles and ask
“Could that happen here too?” Sensei remembers the error immediately and
inspects Justfiles. There is no intervening summary, model call or reset.

| Action on the same shell | Conversation | Where this input belongs |
| --- | --- | --- |
| Ask Sensei in Ken | Sensei | Ken with its selected KB |
| Ask again from Justfiles | Same session | Justfiles with its selected KB |
| A Ken build finishes late | Same session | Ken, identified at build start |
| Detach the KB and ask again | Same session | Justfiles without KB tools |
| Switch to Alice | Alice's own session | Current workspace and KB |
| Return to Sensei | Resume Sensei | Current workspace and KB |

A folder, a worktree and an editor buffer all work without a project ID.
Leave discovery and naming to the caller or a tool like Ken. There is no
project registry or `--project` flag. A general conversation needs no
project. An ordinary CLI invocation still has a working directory.

**Privacy.** Context can carry information between workspaces and KBs.
Detaching a KB stops new requests from consulting it through KB tools.
Previously seen material may remain in the session, notes and history.
`ghost new` keeps memory. For independent personal histories use separate
homes. Enforce filesystem permissions at the host.

## Who owns what?

| Scope | Keep here | Who sees it by default |
| --- | --- | --- |
| User | Profile, stable personal facts, preferences and goals | All of the user's agents across KBs |
| Agent | Soul, avatar, experience, reflections and daily journal | That agent across its shells |
| Shell | Local identity, capabilities, live state and the sessions recorded here | Local tools and live conversation on this shell. The same agent can search synced transcripts on demand |
| KB | Verifiable facts, evidence, references and documented decisions | Anyone using that KB |

A KB can record who held a view or made a decision and why. An agent's
unattributed opinion belongs in its own notes. For example, “I think SQLite
would help” is a private observation. “The team chose SQLite for this project”
belongs in the KB with the decision record as evidence. “The user prefers
seeing trade-offs before a recommendation” belongs in user memory if it is
a general preference.

### Shell setup

A shell is one installation of Ghost. Its local `shell.json` identifies it
across homes, agents, workspaces and restarts. Use `GHOST_SHELL_DIR` when
set, otherwise the platform's [local state directory](../shell/paths.ts).
On macOS the record is `~/Library/Application Support/ghost/shell.json`.
The copies in agent directories describe machines that wrote history.
Never choose the local identity by searching those copies.

The first daemon start sets up the shell silently. To choose an ID before
then, run `ghost init` in a terminal and accept or edit the suggested ID
and display name. Supplying either flag skips both prompts.

```sh
ghost init --id mbp --name "Work MacBook Pro"
ghost shell
```

- The default ID combines the platform with six random lowercase hex digits,
  for example `mac-a3f921` or `linux-b937ac`. An explicit ID such as `mbp`
  stands on its own. Use ASCII letters, digits, underscores, hyphens or
  single internal dots. Reserved device names such as `NUL` are invalid.
- The ID is permanent. Initialization and concurrent first starts share
  one locked creation path. Repeating setup shows the saved identity.
  Reject an attempt to replace its ID. **No ID rename or migration.**
  Existing installations keep their UUIDs and filenames.
- The display `name` defaults to the hostname. Edit it in the local record
  and restart Ghost to refresh the published name. Renaming the computer
  never moves a file. `ghost shell` shows the ID, name, kind and local
  record path.
- Keep a random UUID inside the record to distinguish installations that
  independently chose the same short ID. For an older installation,
  its existing UUID serves both purposes. Never put the extra UUID in a new filename.
  Refuse to claim a known ID owned by another installation. Check the
  destination before publishing or appending. If two offline users pick
  the same ID, file sync can conflict before Ghost sees either copy.
  Unique IDs per installation remain necessary.

### Ghost home

The shell resolves `GHOST_HOME`, defaulting to `~/.ghost`. The user can put
it on a synced volume. Ghost requires no particular workspace or KB layout
and no longer needs `~/files` as a common parent.

**Sensei on two machines**

```text
~/.ghost/
  settings.json
  user/
    profile.md
    core.md
  skills/
  agents/
    sensei/
      soul.md
      avatar.png
      core.md
      skills/
      daily/
        2026-12-19.mbp.md
        2026-12-20.linux-b937ac.md
        2026-12-20.mbp.md
      shells/
        mbp/
          shell.json
          2026-12-20T090000.jsonl
          2026-12-20T210000.jsonl
        linux-b937ac/
          shell.json
          2026-12-20T143000.jsonl
```

Shared skills are available to every agent. Each agent can also have its
own skills. Keep live SQLite state, locks, sockets and credentials local,
outside the portable home. Reading another shell's history grants no access
to its machine or tools.

**Project skills.** Put a guide in `.agents/skills/<name>/SKILL.md` or
`.agents/skills/<name>.md` at the workspace root. Give it a `name` and
`description` in the frontmatter. Each turn lists the requesting workspace’s
skills first, then the agent’s and shared home skills. The first instance
of each name wins. Switching workspaces or editing a guide changes the
catalogue on the next turn. Use `read` for a workspace guide and `recall`
with scope `skill` for a home guide. In device Bash, use `$GHOST_VOLUME`
to find the workspace from a subdirectory. For CLI asks from below the
project root, select it with `ghost --workspace /path/to/project ask ...`.

**Finding this shell.** `ghost context` reports `shellId` and
`historyDir`. For Sensei on `mbp`, the latter is the absolute path to
`agents/sensei/shells/mbp` in the selected home. Both are null before
setup. Inspection leaves first-run choices open. In Emacs,
`M-x ghost-open-history` opens that directory in Dired for the selected
home and agent. It needs no synced `current` symlink.

### Daily journal

Write one editable `daily/YYYY-MM-DD.<shell-id>.md` per contributing
shell under the agent. Each shell appends only to its own file, even
when offline. All workspaces and sessions on that shell share the file.
Create it on the first useful note. The filename records the source once.
For example, `2026-12-20.mbp.md` might contain

```markdown
### 09:15:00 +13:00, remembered

Configured Emacs on the MacBook.

### 21:30:00 +13:00, at a new session

Decided to run a clean build on both machines.
```

Use the time of writing. Use the shared home's configured `timeZone`
for consistent calendar dates across devices, with the existing local
fallback. Keep the UTC offset on each timestamp for travel and repeated
clock hours. The session boundary remains independent of midnight.

**Read by day.** Select dates inclusively from the filename prefix.
Within a day, interleave timed sections by instant across all shells.
Break ties by source path and position in the file. Resolve the display
name from that shell's record, falling back to its ID. For example, if
the Linux shell contributes a note at 14:35, the combined view reads

```text
2026-12-20
09:15 · Work MacBook Pro   Configured Emacs on the MacBook.
14:35 · Linux              Fixed a missing header in the build.
21:30 · Work MacBook Pro   Decided to run a clean build on both machines.
```

Generate this view on demand. Keep the Markdown as the only diary on disk.
Use the same ordering for recent context, recall and consolidation, retaining
the original file and position for citations and promotion receipts. Apply
the recent-notes budget after merging, keeping the newest entries in chronological order.
Passages without an offset, including old headings, appear first within
their day in source order. Ghost preserves the original text.

`ghost journal` reads today, `ghost journal 2026-01-02` reads
one day and `ghost journal 2026-01-01 2026-01-07` reads an inclusive range.
`M-x ghost-journal` displays today for the selected agent in a read-only
buffer. Use `C-u M-x ghost-journal` and enter one or two space-separated dates.
These reads need no model call. Plain globbing such as
`daily/2026-01-0[1-7].*.md` selects the same week's new files for inspection.

**Existing homes.** Read `shells/<id>/YYYY-MM-DD.md` and
`daily/<task>/YYYY-MM-DD.<id>.md` in place alongside the flat files.
Read older headings as written and preserve their source references.
Keep promoted lines out of active memory and avoid duplicating notes on
a same-day upgrade. Leave the single-Volume layout unchanged. Moving
to the flat journal and editing a display name both preserve the live session.

### Session transcripts

- **Files.** One `YYYY-MM-DDTHHmmss.jsonl` per session, named by its
  local start time: when its first entry was said, a handoff or the first
  ask. A session with no entries leaves no file. Reserve the name
  exclusively. On collision only, try `-1`, `-2` and so on before the
  extension. Persist the chosen name and export progress with that
  session, in a state table that outlives cleanup. While a file is bound,
  its last whole line says how far the export got, since the file and the
  database can recover from a crash at different points. Keep the previous
  session's file and last entry too, and finish that file on open. Resume the same file
  after restart, even after a clock change. Never infer the active session
  or export position from the largest filename in the directory. A name
  created but never bound, after a crash, stays empty and unclaimed. On
  first open, a conversation mirrored by day carries on after its last
  mirrored entry.
- **Contents.** Keep the [mirror](mirror.ts) a readable, searchable record.
  Preserve timestamps, visible messages, compact tool call descriptions and
  useful origin labels. Keep raw observations, silent completions, tool
  results and private execution paths out of the portable transcript.
  A spoken remark appears once. A reset opens the next transcript.
  Compaction stays in the current one. No routine ID suffix or per-project
  subdirectories are needed.

## Conversation state

One Ghost home and agent on a shell select one daemon and one local SQLite
database. The shell can run different agents. Synced journal and transcript
files give other devices recall without sharing a live database. Pi records
inputs, their origins, tool work and outcomes. Resume from its current
session on restart. Ask, observe, watch, status, abort and new all address
that conversation. `ghost quick` remains outside it.

| Event | Effect |
| --- | --- |
| Change workspace, KB, buffer or companion mode | Continue the session |
| Restart Emacs, or the daemon with `ghost restart` | Resume the active session and any turn cut off, from SQLite |
| Context fills | Take useful notes, compact and continue |
| `ghost new` or `M-x ghost-new` | Take notes and begin fresh, with an optional explicit handoff |
| First new ask or admitted observation after the day boundary | Start fresh if the active context is from a previous session day |

Keep the existing [session day](timezone.ts) policy, normally 04:00 in
the configured time zone. `dayBoundary: false` disables automatic rollover.
An idle clock tick, a retry or a steer into a running turn does not start
a session. The calendar date of a journal entry is independent of this
policy. Reset leaves saved memory and older transcripts available.

Pi schedules resets, follow-ups and steering. Reset and compaction do not
free old SQLite entries. Check storage only during shutdown. If live pages
exceed 64 MiB, Ghost can reclaim space once Pi has closed. The session must
still be empty after a reset, with notes and transcript saved and no work
in progress or queued. A handoff or new turn keeps that session intact.

Cleanup preserves the session ID, its transcript binding, consolidation
date, transcript numbering and outcomes of the latest 50 asks and 50
observations. Startup can finish removing old tables after interruption.

## Workspace and shell

Ghost adapts a [`WorkspaceVolume`](./types.ts) to Pi's file tools. An ordinary
`Volume` satisfies this interface. The [local shell](../shell/local-volume.ts)
resolves each path against its workspace directory on demand. It keeps no
index, so edits by Bash or an editor are visible on the next read. It
resolves absolute link targets from the Volume root and excludes credential
storage, `.git`, `.jfs` and names from the root's `.justignore`.

A host can supply a Pi `Shell`
as `GhostDeps.bash`. Use `scope: 'volume'` for an implementation that sees
only workspace paths. The macOS shell uses `scope: 'device'`, maps the
working directory to disk and sets `$GHOST_VOLUME`. The host enforces the
credential directory exclusion. Pi handles command execution, cancellation
and output limits. A host without an adapter can still use the file tools.
A custom tool with the same name replaces a built-in.

A host serving several roots gives [`GhostDeps.bind`](types.ts) instead.
A turn's first file, Bash, KB or `read_source` call opens the workspace,
Bash and KB its origin names. Its later calls share them. They are released
when the turn ends, answered, failed or aborted, and opened again for a
turn resumed after a restart. Nothing in the process changes between turns.
A target that is gone fails the call. Emacs, open and custom tools take
the workspace from each call's origin. A custom tool's factory gets only
the agent and home. Tool declarations stay the same for every turn, so the
provider's cache holds. The prompt says whether the turn has a KB, and a
KB tool reports a missing one.

## How an ask gets its context

1. Resolve the agent and the request's origin. Emacs uses a pinned
   directory when set, otherwise the source buffer’s project root or,
   for a loose file, its directory. The CLI defaults to the caller’s
   directory. Preserve the workspace, working directory within it,
   resolved KB or explicit absence, applicable rules and editor context.
   A draft retains where it began.
2. Save this origin with the input. Give the model enough context to tell
   where “here” is and distinguish a late result. Capture an observation's
   origin where the activity occurred. Keep its restrictions throughout
   the turn. A watch displays the conversation and cannot retarget it.
3. Bind file and source reads, Bash, Emacs, open, custom tools and KB
   access for the executing turn. Resolve relative paths and tool
   environment against that origin, including after queueing, retry or
   recovery. Never mutate a shared working directory to switch turns.
   A steer cannot rebind a running turn. Refuse an incompatible steer
   and let the user send a follow-up. A steer still queued when a
   follow-up from elsewhere arrives becomes a follow-up itself, so the
   two never share a turn. If a required location disappears,
   report it and never substitute the current buffer's directory.
4. Keep one Emacs watch and transcript as locations change. Show the
   agent and current location. Open a source link relative to the entry
   that produced it. Switching agents changes the conversation on display.
   Outstanding replies stay with the agent that received the request.

Device Bash can reach beyond the workspace. The host must enforce any
required isolation at the tool and filesystem boundaries.

### Checks for a shared diary

The December 2026 trial used the built CLI and Emacs 31.1 in batch mode
on macOS 27.2.1 with Node 26.14.0 and pnpm 11.24.0. Two local daemons
used separate SQLite databases and offline copies of a home. A scripted
model and controlled clock produced three interleaved notes. After two
rounds of copying contributions both ways and restarting, the CLI, Emacs
and the next turn's recent notes agreed on their order. Each shell resumed
its own conversation and opened its own history in Dired. The second shell
searched and read the first shell's transcript by citation after a name edit.

A conflicting ID failed without replacing its owner. A UUID installation
kept its old task notes, shell days and promotion receipts intact through
same-day retries. Tests also covered inclusive ranges and repeated clock
hours. Live model responses, physical devices and conflict resolution by
a sync service were outside this trial.

### Checks for a continuous conversation

The December 2026 trial covered the existing shell directories with the
CLI and Emacs 31.1. A live model
followed a question between worktrees, cited the earlier exchange after
two resets and a restart, and recalled a journal entry on a second shell.
A scripted model let us check the exact inputs and tool reads for late
builds, a lost reply and the 04:00 rollover. The [upgrade sequence](#existing-installations)
explains how to keep histories separate.

- Summon once in Ken. Start a build there, then edit and build in
  Justfiles before Ken finishes. Both builds appear in one activity log.
  Each look reads only its own workspace. Ask “could that happen here?”
  from Justfiles and check that the answer uses Justfiles. A queued write
  or recovered tool call still uses its original directory.
- Ask from two worktrees with different KBs, then detach the KB. One
  transcript shows all three exchanges. Each request sees only the tools
  and rules for its origin. A different agent has independent history.
- Reset twice on the same day and restart the daemon. Each session has
  its own transcript, all notes share the day's journal, and recall can
  point back to an earlier exchange without inventing hidden build output.

## What fits in a turn?

Give every persistent input a hard cap. These are starting budgets in tokens,
measured on the rendered sections. Project, agent and shared skills use one
catalogue budget.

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
Build the context from identity and user memory, then the agent's core
and recent journal, the live conversation, and finally the current input
with its local context. Combine today and yesterday across this agent's
shells and workspaces under one recent-notes budget. Load skill bodies,
older notes, transcripts and KB content on demand.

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
The [memory tools](./memory-tools.ts) and [transcript tool](./transcript-tool.ts)
provide these operations.

| Operation | Policy |
| --- | --- |
| `remember` | Record an observation privately. Use this when uncertain. |
| `rememberUser` | Save an explicit or well-established, stable fact about the user in shared core memory. |
| `recordFact` | Record supported knowledge and its source in the selected KB. |
| `recall` | List, read or search the agent's journal across workspaces and shells. Keep skills and KB reads scoped to the current request. |
| `transcript` | Find prior exchanges across the agent's sessions and show the matching passage. |

Return a date, shell, filename and entry range for a transcript hit so an
answer can point back to the original exchange. Narrow by date, words or
shell. Search the existing text directly. When the original evidence was
never mirrored, say so.

Take notes at reset and compaction, and on an explicit request to remember.
A workspace switch alone needs no extraction. Keep useful decisions, plans
and unresolved questions. Distinguish witnessed activity from what the
user said. Empty or repeated material adds nothing. Consolidate across the
agent's journal into bounded private core memory. Promote a stable user
preference to shared memory only when justified.

**Memory must make sense with the KB disconnected.** Once a KB write
succeeds, remove the redundant fact from active memory. Keep any independent
lesson the agent learned. Preserve the original daily notes and transcript
as history. Keep receipts for promoted notes with their source identity so the
corresponding lines stay out of recent notes and consolidation without
suppressing an unrelated note from another source. Paraphrases require
judgment by the agent.
Citations and links between KB pages belong in the KB. Never replace a fact
with a pointer such as “read `../design/sync.md` for the details.” Resolve
the subject afresh through the attached KB when the user needs it again.

If the KB is absent, read-only or unavailable, keep the observation in its
original notes. Report an unsuccessful requested write. Never discard the
only copy or send it to whichever KB happens to be selected later.

## KB integration

The shell can give Ghost an optional
[`Volume`](../fs/volume.ts) rooted at the KB of each turn's origin. Keep that binding
separate from Ghost home and the workspace. An ordinary directory is enough.
Use the KB's own index, search and conventions to find and update material.
The shell uses a subset of Volume operations for home and KB files. Local
home and KB bindings skip symbolic links and need no index.

A shell can also expose a well-described tool such as `ken` through the
existing [tool contract](./types.ts). Describe which KB it targets, how to
query it, what it can change and how it reports success. The agent can use
it alongside files. A future tool could query a remote database without a
local path at all. Keep local paths out of the memory rules and make the
KB's identity independent of how the shell reaches it.

Remote access, a provider framework and a dependency on `ken` are outside
this design's first implementation.
