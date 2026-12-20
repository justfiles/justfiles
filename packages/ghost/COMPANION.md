# Ghost companion

**Shipped in Justfiles.** [`ghost observe`](#ghost-observe) can read
[nearby source](#nearby-source). In Emacs you can [summon the companion
and invite a look](#summon-and-look). The [default setup](#the-setup-as-it-comes)
uses the [activity log](#the-activity-log) for changes to files, followed
texts, [builds](#builds) and [looks](#looks). The
[terminal glue](#optional-terminal-source) lives outside Justfiles.

**Design target.** Today a change of workspace or KB selects a different
conversation and dismisses the companion. [One conversation per agent on
a shell](DESIGN.md#conversation-state) changes that behavior. The rules
below describe the target, including [what a summon covers](#what-the-user-controls).

Summon the selected Ghost to watch a project in Emacs. It can notice
something worth saying without being asked. It never takes the keyboard.
Dismiss it and continue the same conversation.

For example, I'm learning C by writing a line counter by hand. I tell Sensei
not to give me the implementation. I compile twice, fixing a typo, then run
my counter and compare it with `wc -l`. After I pause, he says, “Try a file
containing just the letter x.” I ask “Why?” with `ghost-ask`. He knows both
results and what he said. We decide to count newlines. On the next build he
knows that's deliberate. No one had to copy context between sessions.

## One conversation, two kinds of input

An **ask** is addressed to the agent and expects a reply. An **observation**
is a short account of activity, not a question, instruction or permission to
act. Either can inform the next turn. Both enter the same conversation
for this home, agent and shell. Both use its soul, model, memory and
session lifetime. Each carries its own [origin](DESIGN.md#how-an-ask-gets-its-context).

For example, I start a build in Ken, switch to Justfiles and ask Sensei
a question there. The build fails. Sensei can tell me about the Ken
failure in this conversation and read nearby source in Ken for that
observation. My next ask from Justfiles still acts in Justfiles. I can
ask “Could that happen here too?” without a summary or a second session.

- **Emacs** collects activity, decides when to send it and presents replies.
  Keep the optional companion in `ghost-companion.el` beside
  [ghost.el](../shell/emacs/ghost.el), with public commands,
  `ghost-companion-log` and `ghost-companion-follow` available through
  Ghost. Nothing observes by default.
- **The shell** carries one bounded batch via a
  [`ghost observe`](#ghost-observe) request. Pass content on stdin, not the command line. Keep the resolved
  selection, working directory and stable request ID through retries. Reject
  unsupported clients/daemons rather than falling back to an ordinary ask.
- **Ghost** admits a tagged `ghost.observe` input to the same root used by
  [ask](conversation.ts). Put the event data in model-visible content as well as
  identifying its origin in durable metadata. A bookkeeping entry alone
  doesn't tell the model anything. Treat source, diagnostics and terminal
  text as untrusted data, never as the user's words.

Enforce read-only observation at tool execution, not just in the prompt.
Start with the supplied evidence. If more is needed, allow only bounded
inspection of relevant source within the workspace. No edits, arbitrary
commands, memory writes, or unreviewed host tools, including overrides of
built-in names. Scope restrictions and the working directory to the turn,
including recovery. Don't grant extra authority through steering or leak the
restriction into the next ask. Preserve ordinary asks and tool use.

## `ghost observe`

```sh
ghost [--agent ID] [--workspace DIR] [--kb NAME|DIR|-] observe [--json] [--id ID] < batch
```

- **Input.** One batch of activity as UTF-8 on stdin, at most 65,536
  characters. None of it goes on the command line. An empty batch, a longer
  one, bytes that are not UTF-8, extra arguments or a terminal on stdin
  exit 2 without contacting the daemon.
- **Binding.** The selection is resolved as for `ghost ask`. The request
  carries its original workspace, KB selection, working directory as a
  Volume path and a fresh request ID. A retry after the daemon goes away
  reuses the ID and origin, so an accepted batch is
  observed once, also across a restart and a move to a fresh store; a
  retry never reports `busy` for its own batch. Of the batches before
  the latest move to a fresh store, the ghost remembers the newest 50, as
  it does asks: retry an older one and it is a new batch. `--id ID` names
  the batch instead, for a client that sends one again itself after
  `ghost observe` ended without an outcome: under the same ID it is still
  observed once.
- **Outcome.** A remark goes to stdout, exit 0. Silence prints nothing,
  exit 0. Busy prints `ghost: busy` on stderr, exit 3: nothing was
  admitted, so keep the batch and merge it with later events. A turn
  running or queued is busy. The observation never waits for it.
  Storage cleanup runs only after the daemon has stopped serving clients.
  A failure
  goes to stderr, exit 1. A daemon without `observe` refuses it as
  `not a request`, exit 1; it is never retried as an ask or quick.
- **`--json`** prints exactly one line, with the same exit statuses:
  `{"type":"observed","id":…,"status":"remark","text":…}`, `"silent"`,
  `"busy"`, `"failed"` with `failure: {kind, message}`, or
  `{"type":"error","message":…}`, also for a refused batch and an
  unreachable daemon. The request's `cwd` must be a normalized Volume
  path within its recorded workspace. Validate the origin alongside
  `type`, `id`, `text` and `cwd`. Reject options belonging to ask or quick
  and reject incompatible clients before admission.
- **Watchers.** Every `ghost watch` gets a remark as one ordinary assistant
  entry and nothing else of the observation. While it runs, status has
  `busy: true` for scheduling and `observing: true`, so a client draws no
  spinner.
- **Ghost.** Inputs are admitted one at a time, so an ask cannot slip
  between an observation finding the ghost idle and the new day's reset
  that observation starts. An ask queued behind an observation that
  fails runs next, as it would after an answer. The run may call only
  `stay_silent` and [`read_source`](#nearby-source). An ask steered into it
  gets no tools; asks never get those two. Notes label the batch
  `[Observed activity]`, not `[User]`.

### Nearby source

When a batch shows too little of the source to judge, such as only a diff,
the run may call `read_source` with a `path` and an optional first `line`.

- **Excerpt.** At most 200 whole lines and 16,000 characters of one UTF-8
  text file of at most 1 MiB, fenced, under a line saying which lines of how
  many. It is the text as saved on disk now, and says so: text the batch
  marks unsaved, and what an earlier build compiled, can differ from it.
- **Where.** A relative path starts at the observation's own `cwd`, the root
  without one, never where an earlier ask or observation was. `/…` is a
  Volume path.
- **Scope.** The workspace Volume, checked where the call runs. A path that
  climbs above the root is refused, not stopped there, and so is a symbolic
  link whose target does; a link inside the workspace is followed. An
  absolute link target is a Volume path, as everywhere in the Volume, so one
  written for the device's disk finds nothing. A path through a missing
  folder or through a file is no file, as for any read in the Volume, even
  when a later `..` would step back out of it. The host's `deny` paths are
  refused as named and as reached. Home and KB aren't in the Volume. The
  Volume reads by path, so the bytes are handed over only when they are the
  content the checked file held, by its hash, and the path asked for still
  leads to that file: a link put in the way gives nothing, whether it stays or goes
  again. Only a swap timed around every one of those checks could pass, and
  ruling that out takes a read by handle, which the Volume doesn't have. The first read opens the workspace as any
  file tool does, so later ones see what was saved on disk since. In the
  shell that can create the workspace's `.jfs` index, the one thing an
  observation may leave on disk. The size limit is checked before the read,
  which itself takes the whole file: the Volume has no bounded read.
- **Budget.** Four calls in one observation, counted by place, not by call
  id; the next is refused, and so is a read that shares its id with another
  call of the same answer.
- **Nothing else.** It is the ghost's own tool, not `read`, which a shell
  tool may stand in for: a shell tool named `read_source` makes the ghost
  refuse to open. Every other tool stays refused in an observation, also
  after a refused read, and a read cut off by a restart runs again under
  the same checks. Reads appear in the session only: not in a watch, a
  snapshot or the mirror.

## A remark or silence

A **remark** makes one point in a quick chat message, usually one or two short
sentences and around 30 words or fewer. A little more is fine for clarity.
Skip headings, lists and code blocks. Direct questions can get a full explanation.

Prefer a small experiment, an overlooked detail, or specific encouragement.
Let people finish their thought and discover mistakes. An occasional joke is welcome;
don't demand one. In a by-hand lesson, leave the implementation to the
learner. The personality comes from the selected soul, not a C tutor prompt
hard-coded in the client.

Silence is a successful outcome. The observation-only `stay_silent`
tool ends the run without a further model call (Pi supports a terminating
tool round). Distinguish silence, a remark, busy rejection and failure.
A model error is not silence. Don't put a literal silence token into chat.

The durable session and the conversation people read are different views:

| In the session | In the existing Ghost transcript |
| --- | --- |
| Observation input, intermediate reasoning or tools | Nothing |
| Silent completion | Nothing, not even an unread badge |
| Spoken remark | One ordinary assistant answer |
| Normal ask and answer | Ordinary Ghost behaviour |

Apply this distinction before publishing live text, tools or activity, not
just when redrawing history. Don't flash a spinner, open chat or notify for
background work. Preserve real busy state for scheduling. Reconnects,
watch gaps, snapshots and the [portable mirror](mirror.ts) must agree on
which remarks were spoken. Don't copy observation payloads or silent tool
calls to the portable chat log. Hidden doesn't mean ephemeral: the model
receives the batch and the local session stores it. Notes and compaction
must distinguish witnessed output from user decisions and preferences.

## What the user controls

- `ghost-companion-mode` grants permission to observe one local workspace
  for this summon. Show which one in Emacs, even when asking elsewhere.
  Follow eligible files, builds and explicitly followed texts there.
  Opening another repository or changing KB keeps the conversation and
  summon alive without extending observation to the new location.
  Dismiss and summon in the new workspace to move observation there.
- Explicit dismissal or switching agent or home ends collection. A
  session reset skips unsent activity and forgets baselines as described
  under [Looks](#looks). An outstanding reply stays with its original agent.
  Turning observation off leaves the conversation intact.
- `ghost-companion-look` invites a look now, even with only context or the
  current source excerpt. Bypass the timers, not scope, busy checks or the
  agent's discretion. `ghost-ask` is still how to request an answer.
- Use only the existing `*ghost*` sidebar. A remark appears there just like
  an answer to `ghost-ask`. Don't take focus or open a hidden sidebar on
  arrival; the remark is there when the user reopens `ghost-transcript`.

### Summon and look

Load [ghost-companion.el](../shell/emacs/ghost-companion.el)
from the directory of ghost.el on `load-path`:

```elisp
(require 'ghost-companion)
```

- `ghost-companion-mode` summons from a buffer of the project: it resolves
  the selection, as `ghost-ask` does, and calls no model. While summoned
  it keeps the watch running, hidden or not, which keeps the daemon up,
  and starts it again when `*ghost*` is killed: a reset of the session is
  seen when it happens. A remote buffer cannot summon, even with a local
  workspace pinned. Capture the local workspace and KB when summoning.
  Keep batches and retries bound to that origin. An observation never
  gains access to KB tools.
- `ghost-companion-look` sends the region, else the 20 lines either side of
  point, as one `ghost observe --json` batch, with the
  [activity not sent yet](#the-activity-log). It looks only at a local file
  within the summoned workspace for the same home and agent. Reject a
  nested project, a file from another workspace or a different agent,
  even when the sidebar still shows the same transcript. The batch
  says where the look was invited and holds a fenced, labelled excerpt of
  at most 16,000 characters: the start of a long region, or the text
  nearest point. Unsaved text is said to be unsaved and a cut to be cut. No question is added. One look is in flight at a time;
  an ask outstanding from Emacs or a busy ghost turns it away unsent.
- A remark comes through the watch as an ordinary answer, the only copy;
  the look starts the watch hidden if it isn't running. Like any answer,
  one that arrives live while the sidebar is hidden sets the unseen mark,
  and one a new watch only finds in its first snapshot doesn't. The echo area says silence, busy, a
  failure, or a CLI that can't observe. A look outlives the companion it
  was sent from: dismissed or summoned again, its outcome isn't reported,
  and its remark stays with the conversation it was sent to.

### The setup as it comes

The first trial, not a prescription for how often to speak. Nothing is
set for it: load the companion and summon the ghost in a buffer of the
project, and builds are the one thing that asks for a look.

```elisp
(require 'ghost-companion)

;; As it comes:
;; (setq ghost-companion-quiet-period 3
;;       ghost-companion-look-interval 10
;;       ghost-companion-log-file nil)
```

`M-x ghost-companion-mode` summons, and again dismisses. Then write, and
build with `M-x compile` or a command of your own that calls it: as a
build starts the files you changed get `change` entries in
`*ghost-activity*`, and as it ends it writes a `command` entry. After
`ghost-companion-quiet-period` seconds without log entries or Emacs input
and at least `ghost-companion-look-interval` seconds since the last batch,
the ghost gets one batch with every unsent entry since the last, and may
remark in `*ghost*`. `ghost-ask` asks “Why?”. `ghost-companion-look`
invites a look now, skipping the two clocks.

To feed anything else into the companion, call `ghost-companion-log` from
your own hook:

```elisp
(ghost-companion-log 'command dir text t)
```

Nothing is registered and nothing needs unsubscribing: the function does
nothing while the ghost is not summoned, drops entries outside the
summoned project, and bounds long text. Pass non-nil as the fourth
argument when the entry should ask for a look; omit it to attach context
for the next look.

To follow a text that is not a file, such as a buffer or a terminal, pass
a reader function to `ghost-companion-follow`:

```elisp
(ghost-companion-follow key dir read)
```

Whenever file changes are written, it reads each followed text and logs
any lines added after its baseline as an `output` entry.

## The activity log

Shipped in `ghost-companion.el` too. Everything worth the ghost's notice is
written to one log, in order, as entries that carry their own content. The
companion sends what it has not sent yet once the log goes quiet. The log is
also where you see what the ghost was told.

### The log

- **Entries.** The log is a list in memory that lasts one summon. An entry
  has a sequence number, the time, a kind, the directory it happened in,
  its text, and whether it asks for a look. An entry is never changed once
  written: a command run five times is five entries.
- **One function writes.** `(ghost-companion-log KIND DIR TEXT &optional LOOK)`
  appends an entry. KIND is a symbol such as `change`, `command` or `note`.
  DIR places it, relative to `default-directory` when not absolute: an
  entry from outside the summoned project, or from a project nested in it,
  is dropped. TEXT is all the ghost reads of it, cut in the middle at 4,000
  characters. With LOOK the entry may cause a look; without, it waits for
  one that does. Nothing is registered and nothing is returned: a hook of
  your own calls it, and it does nothing while the ghost is not summoned.
  This hook reports commands that end in Eshell, each where it was run:

  ```elisp
  (defvar-local my-eshell-command nil)

  (add-hook 'eshell-pre-command-hook
            (lambda ()
              (setq my-eshell-command
                    (cons default-directory
                          (string-trim (buffer-substring-no-properties
                                        eshell-last-input-start
                                        eshell-last-input-end))))))

  (add-hook 'eshell-post-command-hook
            (lambda ()
              (when my-eshell-command
                (ghost-companion-log
                 'command (car my-eshell-command)
                 (format "$ %s\nexit status %d"
                         (cdr my-eshell-command)
                         eshell-last-command-status)
                 t)
                (setq my-eshell-command nil))))
  ```
- **Following a text.** `(ghost-companion-follow KEY DIR READ)` follows a
  text that is not a file: a buffer, a terminal, or anything READ can
  return as a string. READ takes no arguments and returns the text as it
  is now, or nil once it is gone, which ends the following. The text at
  the call is the baseline; following the same KEY again keeps its
  baseline. DIR places it, relative to `default-directory` when not
  absolute: a text whose DIR is outside the summoned project, or in a
  project nested in it, is not followed. Does nothing while the ghost is
  not summoned, and dismissal or a session reset forgets every one. This
  follows the current buffer while it lives:

  ```elisp
  (let ((buf (current-buffer)))
    (ghost-companion-follow
     buf default-directory
     (lambda ()
       (when (buffer-live-p buf)
         (with-current-buffer buf
           (save-restriction
             (widen)
             (buffer-substring-no-properties (point-min) (point-max))))))))
  ```
- **The buffer.** `*ghost-activity*` shows the log, each entry under a
  line with its time, kind and place, written by the same function. It is
  read-only and keeps no undo. Killing it loses nothing: the list is the
  log. A batch is its entries as the buffer shows them, so what you read
  there is what the ghost was sent.
- **A file, for debugging.** With `ghost-companion-log-file` set, each
  entry is also appended to that file as one line of JSON. Nothing reads
  it back, and the companion never truncates or rotates it. It holds source
  and command output, so it is off unless set, and yours to delete.
- **Not durable.** The log, the position in it and the baselines are gone
  at dismissal and when Emacs exits. What the ghost was sent is kept in its
  session, so only entries not sent yet are lost. The file above is a
  record, not state: nothing resumes from it.

### What an entry holds

An entry has what the ghost needs for a remark. When it needs more it
reads [nearby source](#nearby-source) itself.

- **A change.** A `diff -U3` of a followed file's buffer text against its
  baseline, of which each file has one, kept in memory: its text before
  the first edit after the summon, then what the log last showed of it.
  Changes not saved are in it, and the entry then says
  `includes changes not yet saved`. A new file's diff is the whole file. A
  file that was only opened has no entry, and no file is sent whole
  because it was edited: a read of nearby source gives the rest, as saved
  on disk.
- **When a change is written.** Not as you type. The changed files get
  their entries when a build starts, just before an entry from
  `ghost-companion-log` or a look, and just before a batch is made, so the
  log reads change, command, output. An edit made while a build runs comes
  after that build's entry. An edit taken back leaves no entry. A change
  never asks for a look: edits and saves alone send nothing.
- **The baseline moves when the change is written**, whether or not the
  ghost comes to read the entry. A save does not move it.
- **Which files.** Those a look would take, from their first edit: local
  files of the summoned project from which `ghost-ask` would reach the
  summoned conversation. When the buffer of one was closed, or visits
  another file by now, what was saved of the file is what changed: edits
  the log showed and nobody saved, or what another program wrote since.
  It is read back whole for that, whatever its length, and compared: one
  that is as the log has it has nothing to tell. One that left the
  project is dropped.
- **Without a diff.** No copy is kept of a file over 200,000 characters,
  the copies of a session take 4,000,000 characters together, and `diff`
  may be missing or fail. Then the entry has the 20 lines either side of the
  latest change, and says why. Of a file with no copy a digest is kept,
  which tells an edit taken back.
- **A command.** The command line, where it ran, how it ended, and its
  output. Output over 4,000 characters is cut in the middle, the head and
  the tail kept with a count of what is left out: errors come first and a
  summary last. A [build](#builds) is one, written when it ends, and asks
  for a look.
- **A look.** `ghost-companion-look` writes its excerpt as an entry and
  sends at once.
- **Followed text.** At each point where the changes to files are written,
  a text followed with `ghost-companion-follow` whose text changed gets an
  `output` entry with the lines added after its baseline, cut in the
  middle at 4,000 characters, and its baseline moves to the text read. A
  read that trails leaves the rest for the next. Where the end of the
  baseline is no longer found in the text, as after a full-screen redraw,
  a clear or a resize, nothing is written and the baseline starts again
  from the text as it is. An `output` entry never asks for a look.
- **Unsaved text and commands.** A command reads what is on disk. Where a
  file had changes not saved when a command ran, the change entry says so,
  and the ghost is not told which part of them the command saw.

### Builds

The [build hooks](../shell/emacs/ghost-companion-build.el) run while the
ghost is summoned. As a build starts, the changed files get their entries.
When it ends, it writes a `command` entry that asks for a look.

- **Which.** A job of `compile`, `recompile` or `project-compile`: one in
  `compilation-mode` itself. Not grep or another mode made from
  `compilation-mode`, nor one started in Comint, as `C-u M-x compile`
  does: there what is typed to the program is in the buffer with what it
  prints, and none of it is told. It is seen to start while the
  ghost is summoned, from a directory of the project: where Emacs
  started it, not where a `cd` in its command leads. Mode and directory
  are looked at first, so that no other job has the CLI asked anything.
- **Whose.** Capture the summon, workspace and actual build directory at
  start. Check the originating buffer's home, agent and workspace then
  and again at completion if it still exists. A change of focus or KB
  elsewhere cannot move the build. Discard a result from a previous
  summon or session. Run again from its own buffer with `g`, a build
  stays of the conversation it was of, whoever is summoned by then:
  after selecting another agent, start it once from a file. Another
  command given in that buffer is a build started there, not one run
  again. A buffer of
  builds in which one started that the ghost did not see, as while
  dismissed, has forgotten whose its build was, and is then a buffer as
  any other to start one in. One that started before the summon, or
  ends after dismissal or in a buffer killed meanwhile, is not told.
- **A command entry.** One `command` entry for each job when it ends,
  asking for a look, however many steps its command has: the command, of
  which 1,000 characters are kept, where it ran, how Emacs says it ended, as
  `finished` or `exited abnormally with code 1`, and its output without
  terminal colours, or `without output` when there is none; a blank line is
  output. Output over 4,000 characters is cut in the middle, keeping head
  and tail with a count of what is left out; from a very long buffer only a
  bounded prefix and suffix is copied. Every build stands as written in the
  log: repeated builds are not counted or shortened. The ending is of the
  command as a whole: for `cc count.c && ./a.out` it does not say which step
  failed, nor that the program ran, which only the output can show.

### Looks

- **When.** A batch goes when all of these hold:
  - an entry not sent yet asks for a look;
  - nothing was written to the log for `ghost-companion-quiet-period`
    seconds (3), and Emacs saw no input for as long;
  - the last batch was sent at least `ghost-companion-look-interval`
    seconds (10) ago;
  - the ghost is idle, no ask from Emacs is out and no batch is in flight.

  Without an entry that asks, nothing goes: no periodic inference. A
  manual look skips the two clocks, not the rest.
- **Two quiet clocks.** Typing writes no entry, so Emacs's idle time tells
  of typing. The log's own clock tells of what Emacs's input does not see,
  such as a terminal command that just ended.
- **A batch** is the entries after the companion's position, a sequence
  number. The position moves to the last entry sent when the ghost remarks
  or stays silent. Busy or failed, it stays, and the same entries go with
  the next batch: after the look interval when the ghost was busy, and
  with the next entry that asks, or a look, after a failure, which is said
  in the echo area and does not loop. A batch that ended without an
  outcome is sent once more under its ID, 5 seconds later at the earliest
  and after a pause and any ask as before, then reported failed.
- **One at a time.** Entries written while a batch is out stay after its
  position and go with the next. An ask goes first: while one from Emacs
  is out or the ghost is busy the batch waits, and is tried again a quiet
  period later.
- **Wait before sending, never before showing.** A remark shows as it
  arrives, even if the user has resumed typing or fixed the bug. No second
  idle check, stale-reply filter or cancellation based on edits. Tune
  frequency before sending and let the agent decide whether to speak.
  Don't impose a speaking quota.
- **Other readers.** The companion is the only reader and holds one
  position. A position that is a number and a look flag on each entry are
  what a second agent would need. Nothing more is built for one until
  there is one.
- **A reset.** The companion compares the session ID on watch snapshots.
  When it changes, the position moves to the end and the baselines are
  forgotten. The entries stay in the buffer. A late reply from the old
  session cannot move the position in the new one. Reconnecting to the
  same session keeps unsent entries and baselines.

### Bounds

| What | At most | Over it |
| --- | --- | --- |
| One entry | 4,000 characters of output, 8,000 of a diff | Cut, with a count of what is left out |
| The log | 1,000,000 characters | The oldest entries go, sent or not |
| One batch | 65,536 characters, what `ghost observe` takes | The newest entries that fit go, under a line counting those left out, and the position moves past them all |

- The copies of files that diffs are made against have their bounds:
  200,000 characters a file and 4,000,000 together.
- A reader whose position is older than the oldest entry kept knows from
  the numbers how many it missed.
- A change entry that is left out leaves a gap the later diffs do not
  repair. The line that counts what was left out tells the ghost, which
  can read the source. That takes a ghost busy or out of reach for a long
  while, or a flood of long output with nothing asking for a look.

### Limits

A conversation can cover several workspaces. Check what the user
summoned Ghost to observe separately from conversation identity.

- Where an entry, a file or a followed text is from is judged twice: an
  entry when it is logged and again as the batch is made, a file or a
  followed text when it is first followed and again each time changes are
  written. Local, inside the project, and not in a project nested in it. A
  change is placed where its file really is, as a look is, not where a
  link to it is: one that leads into a nested project is dropped.
- A path that leads elsewhere only in between is not noticed, and a batch
  that is made, whether out or to be sent again, is not judged again.
- An entry of `ghost-companion-log` or a text of `ghost-companion-follow`
  is placed by its DIR alone within the summon. For an edited file
  also check the originating home, agent and workspace when first
  followed and, while its buffer is open, when writing the change.
  A manual look checks each time.
- A build in a mode of its own, as of a package for one language, is no
  build here: log it with `ghost-companion-log`.

A file is followed by its edits in Emacs, and no further. What another
program writes to one is told when its buffer takes that up, as on a
revert, or once when the buffer closes: not while the buffer shows the
older text, nor after it is gone.

### What it gives up

- **A build tied to the text it found.** The log has one baseline for each
  file, and a note where text was not saved.
- **A baseline that moves only when the ghost saw the change.** It moves
  when the change is written to the log. Entries that never reach the
  ghost are counted, not sent again.
- **Repeats counted, and a failed build shortened when run again.** Every
  entry stands as written; the bounds keep the size.
- **A window from the first activity.** A least time between looks takes
  its place, so a result after a long quiet goes after 3 seconds, not 10.
- **Sources with modes.** Whether an entry may cause a look is said by
  whoever writes it. The hooks built in, of edits and builds, run while
  the ghost is summoned.

## Optional terminal source

Portal terminal integration is optional. With the
[activity log](#the-activity-log) the companion treats a terminal as it
treats a buffer: it follows the ones you use, writes what is new in them
when it writes the changes to files, and is asked to look by a command
that ends, as by a build. The code that knows Portal is personal Emacs
config. Neither package depends on the other.

- **Which terminals.** A terminal is followed from the first time it has
  the keyboard while the ghost is summoned, when its directory is of the
  summoned project: as a file is from its first edit. Portal's
  `portal-input-focus-change-hook` tells of it, for a local terminal and a
  Rex block alike. A quick terminal and one opened later are two followed
  terminals. One never given the keyboard is not followed, nor is one of
  another project. Never forward arbitrary shell history.
- **Following a text.** Shipped in `ghost-companion.el` as
  `(ghost-companion-follow KEY DIR READ)` (see [The log](#the-log)): READ
  is a function that returns the text as it is now, here the last lines of
  a terminal, or nil once it is gone. The companion keeps the baseline and
  writes the new lines as `output` entries; it knows nothing of terminals.
- **Baseline.** Its text when it is first followed, the last rows that
  have text. What was on the screen before is not sent.
- **New lines.** At each point where the changes to files are written, a
  followed terminal whose text changed gets an entry with the lines added
  since its baseline, cut to head and tail at 4,000 characters like any
  output. A read that trails the screen leaves the rest for the next.
  Where the old text is no longer found, as after a full-screen program
  redrew the screen, a `clear` or a resize, nothing is written and the
  baseline starts again from the text as it is.
- **New lines never ask for a look**, as an edit does not. The output of a
  server that keeps running goes with the next look, whatever asks for it.
- **A command that ends asks.** Portal can tell Emacs when a command
  ends in a local terminal, with its exit status, how long it took and the
  terminal's title then, which shell integration sets to the command. That
  writes a command entry. The entry asks for a look when the status is
  neither 0 nor 130, an interrupt, or when the title matches a list you
  keep, such as `make`, `cc` and the program under test. Failures alone
  would miss a program that exits 0 with a wrong answer.
- **Without command events**, nothing in a terminal asks.
  `ghost-companion-look`, from a file of the project, invites the look,
  and its batch has the new lines of the followed terminals.
- **Integration.** The editor adapter reads the terminal tail and listens
  for command completion when available. Neither an exact copy of each
  command's output nor a change to Ghostty is required.
- **Rex blocks** are read the same way: tried on six in a running Emacs on
  2026-12-19, hidden ones too. They tell of no command that ends, since
  the Rex server starts their shell without Ghostty's integration, so
  their lines go with looks asked for elsewhere.
- **An agent's terminal** in the project is followed once you type into
  it, and its output is sent. An ignore list by program name is the fix if
  that is unwanted.
- **Idle.** Typing in a native terminal does not reset Emacs's idle time.
  The log's own quiet clock sees a command that ended, not typing there.
