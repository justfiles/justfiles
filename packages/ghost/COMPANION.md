# Ghost companion

**Proposal, partly shipped:** [`ghost observe`](#ghost-observe) and the
observation it makes, with its [reads of nearby source](#nearby-source), and in Emacs [summoning and a manual look](#summon-and-look),
[sources, net diffs and batches](#sources-and-batches) and [builds](#builds),
with [the setup as it comes](#the-setup-as-it-comes). Still proposed are the
[activity log](#the-activity-log), which is to replace sources and batches,
and the [terminal source](#optional-terminal-source). Summon the selected Ghost to watch a project in
Emacs. It can notice something worth saying without being asked. It never
takes the keyboard. Dismiss it and continue the same conversation.

For example, I'm learning C by writing a line counter by hand. I tell Sensei
not to give me the implementation. I compile twice, fixing a typo, then run
my counter and compare it with `wc -l`. After I pause, he says, “Try a file
containing just the letter x.” I ask “Why?” with `ghost-ask`. He knows both
results and what he said. We decide to count newlines. On the next build he
knows that's deliberate. No one had to copy context between sessions.

## One conversation, two kinds of input

An **ask** is addressed to the agent and expects a reply. An **observation**
is a short account of activity, not a question, instruction or permission to
act. Either can inform the next turn. Use the [same selection](DESIGN.md)
(home, agent, workspace and KB), root conversation, soul, model, memory and
normal session lifetime. No fork, second agent, `ghost quick` or synthetic
user dialogue.

- **Emacs** collects activity, decides when to send it and presents replies.
  Keep the optional companion in `ghost-companion.el` beside
  [ghost.el](../shell/emacs/ghost.el), with public commands and source
  registration available through Ghost. Nothing observes by default.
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
  carries the working directory as a Volume path and a fresh request ID.
  A retry after the daemon goes away reuses both, so an accepted batch is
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
  path, and it carries nothing but `type`, `id`, `text` and `cwd`: an
  ask's or quick's option makes it `not a request`.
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

- `ghost-companion-mode` summons or dismisses the companion. Anchor it to
  the selected conversation and local project. Follow eligible source files
  within it, never unrelated buffers. Stop collecting on dismissal or
  selection change. Clear unsent activity and baselines on session reset.
  An outstanding reply always belongs to its original conversation.
- `ghost-companion-look` invites a look now, even with only context or the
  current source excerpt. Bypass the timers, not scope, busy checks or the
  agent's discretion. `ghost-ask` is still how to request an answer.
- Use only the existing `*ghost*` sidebar. A remark appears there just like
  an answer to `ghost-ask`. Don't take focus or open a hidden sidebar on
  arrival; the remark is there when the user reopens `ghost-transcript`.

### Summon and look

Shipped in [ghost-companion.el](../shell/emacs/ghost-companion.el). Load it
from the directory of ghost.el on `load-path`:

```elisp
(require 'ghost-companion)
```

- `ghost-companion-mode` summons from a buffer of the project: it resolves
  the selection, as `ghost-ask` does, and calls no model. While summoned
  it keeps the watch running, hidden or not, which keeps the daemon up,
  and starts it again when `*ghost*` is killed: a reset of the session is
  seen when it happens. A remote buffer
  can't summon, even with a local workspace pinned. Switching agent, workspace or KB dismisses the companion,
  as does a command that follows another project.
- `ghost-companion-look` sends the region, else the 20 lines either side of
  point, as one `ghost observe --json` batch, with the
  [activity not sent yet](#sources-and-batches). It looks only at a local file
  of the summoned project from which `ghost-ask` would reach the summoned
  conversation: not a file of a nested project, nor one after another
  agent or KB was set. The batch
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

### Sources and batches

The [activity log](#the-activity-log) is proposed to replace this section.

Shipped in ghost-companion.el too. As it comes, edits are context and a
[build](#builds) that ends may cause a batch: an edit or a save alone
sends nothing.

- **Sources.** `ghost-companion-sources` lists `(NAME . MODE)`: `observe`
  may cause a batch, `context` starts its window and adds to it, and a
  source left out is not started. Built in are `buffer-edit` and
  `file-saved`, neither of which says anything itself, and
  `compilation-finished`. A source added to the list
  starts at the next summon. One taken off it is unsubscribed then, or at
  its next event when the list was changed in place; listed again, it
  starts at the next summon.
- **A source of your own.** `(ghost-companion-register-source NAME STARTER)`
  starts nothing. At summon STARTER is called with `emit` and returns a
  function that unsubscribes, called once. `(emit ORIGIN)` or
  `(emit ORIGIN TEXT)` reports an event: ORIGIN is the file or directory
  where it happened, and TEXT what the ghost should read of it, of which
  the first 4,000 characters are kept. An event from outside the project,
  from a project nested in it, where `ghost-ask` reaches another
  conversation, or after dismissal or another summon, is dropped; where
  each is from is looked at again as the batch is made. This
  one reports the commands that end in Eshell, each where it was run:

  ```elisp
  (defvar-local my-eshell-command nil)

  (defun my-eshell-source (emit)
    (let ((keep (lambda ()
                  (setq my-eshell-command
                        (cons default-directory
                              (string-trim (buffer-substring-no-properties
                                            eshell-last-input-start
                                            eshell-last-input-end))))))
          (report (lambda ()
                    (when my-eshell-command
                      (funcall emit (car my-eshell-command)
                               (format "$ %s\nexit status %d"
                                       (cdr my-eshell-command)
                                       eshell-last-command-status))
                      (setq my-eshell-command nil)))))
      (add-hook 'eshell-pre-command-hook keep)
      (add-hook 'eshell-post-command-hook report)
      (lambda ()
        (remove-hook 'eshell-pre-command-hook keep)
        (remove-hook 'eshell-post-command-hook report))))

  (ghost-companion-register-source 'eshell-command #'my-eshell-source)
  (setf (alist-get 'eshell-command ghost-companion-sources) 'observe)
  ```
- **Changes.** Every batch, a look's too, has the net change to each file
  edited, whichever source caused it: a `diff -U3` of the buffer's text
  from its baseline, said to be unsaved when it is. The baseline is the
  text before the first edit after summon, kept in memory, so the first
  diff is “since summon” and later ones “since the last observation”.
  It moves to the text that was sent when the ghost remarks or stays
  silent, and not when the ghost is busy or fails, nor at a save, nor
  past edits made while the ghost looked. An edit taken back leaves
  nothing to say. No copy is kept of a file over 200,000 characters, and
  `diff` may be missing: then the batch has the 20 lines either side of
  the latest change, and says why. Followed are the files a look would
  take. When the buffer of one was closed, or visits another file by
  now, what was saved of the file is what changed, edits the ghost saw
  and nobody saved among it; one too long to read back is only named,
  with a batch that has more to say, and one that left the project is
  dropped. The copies of a session take
  4,000,000 characters together: a file beyond that has none.
- **When.** A batch goes once a source listed as `observe` reported,
  `ghost-companion-observation-window` seconds (10) passed since the first
  pending activity, and Emacs saw no input for
  `ghost-companion-quiet-period` seconds (3). The two run side by side:
  activity at 0 s, a result at 7 s and typing until 9 s go at 12 s. While
  an ask from Emacs is out or the ghost is busy the batch waits, and is
  tried again a quiet period later. With nothing to say, nothing is sent.
- **One at a time.** Activity while a batch is out is of the next, whose
  window started with it. A batch the ghost turned away as busy is kept,
  ahead of what came since, and its window starts again. One that ended
  without an outcome is sent once more under its ID, 5 seconds later at
  the earliest and after a pause and any ask as before, then said to
  have failed and dropped. A failure is said in the echo area, and
  drops the events of the batch; its changes come again with the next.
- **Bounds.** At most 20 pending events and 16,000 characters of them;
  the oldest go first, and the batch says how many. The same event again
  in a row is counted, not repeated, but for a [build](#builds). Changes take 16,000 characters: a
  file whose diff or excerpt does not fit in what is left waits whole
  for the next batch, and only one longer than that on its own is cut,
  with a count of what is left out. A cut is at the end of a line, or
  in a line too long to drop. A batch still over the 65,536 characters
  `ghost observe` takes is cut there, and its changes come again with
  the next. Every omission is marked.
- **A reset.** Companion compares the session ID on watch snapshots.
  A changed ID drops pending activity and file baselines. A late reply
  from the old session cannot advance a baseline in the new one.
  Reconnecting to the same session preserves unsent edits.
- **Limits.** Three promises hold this far, and no further:
  - *Nothing goes to another conversation.* Where an event, a cause for
    a batch or a file is from is judged when it is reported and again as
    the batch is made: local, inside the project, and not in a project
    nested in it. A path that leads elsewhere only in between is not
    noticed, and a batch that is made, whether held, out or to be sent
    again, is not judged again. An event of a source of your own is
    placed by its ORIGIN alone: an agent or KB set for the buffer that
    reports it is not looked at. For an edited file it is, when the
    file is first followed and, while its buffer is open, as the batch
    is made; a look checks it each time.
  - *The ghost is not said to have seen what it did not.* A baseline
    moves only when the ghost remarked on, or stayed silent to, a batch
    with the file's change in it. The one change that counts as seen in
    part is one longer than any batch holds, which the batch says. Of a
    file with no copy kept the ghost gets excerpts, not the net change,
    and a digest tells an edit taken back.
  - *A [build](#builds) is not said to be of a text it was not.* What it
    found is known as far as Emacs saw: a file another program wrote, or
    one never changed in Emacs since the summon, also one saved then
    with changes made before it, is taken as it was. Of the builds before
    the last of a batch, a text that is neither the baseline nor shown is
    only said to be another. A build in a mode of its own, as of a
    package for one language, is no build here: tell it with a source of
    your own.

### Builds

The [activity log](#the-activity-log) is proposed to keep which builds are
told and whose they are, and to replace what a build found, how it shows in
a batch and the shortening of one run again.

The [build hooks](../shell/emacs/ghost-companion-build.el) supply
`compilation-finished`, the default source that triggers an observation.

- **Which.** A job of `compile`, `recompile` or `project-compile`: one in
  `compilation-mode` itself. Not grep or another mode made from
  `compilation-mode`, nor one started in Comint, as `C-u M-x compile`
  does: there what is typed to the program is in the buffer with what it
  prints, and none of it is told. It is seen to start while the
  ghost is summoned, from a directory of the project: where Emacs
  started it, not where a `cd` in its command leads. Mode and directory
  are looked at first, so that no other job has the CLI asked anything.
- **Whose.** A build is of the conversation `ghost-ask` reaches from the
  buffer it was started in, with all that is set there, agent, KB or
  home: such a build may be of that one file, which the summoned ghost
  does not follow. That is asked as the build starts, and again as it
  ends while that buffer is there, and only a build of the summoned
  conversation is told. Run again from its own buffer with `g`, a build
  stays of the conversation it was of, whoever is summoned by then:
  after selecting another agent, start it once from a file. Another
  command given in that buffer is a build started there, not one run
  again. A buffer of
  builds in which one started that the ghost did not see, as while
  dismissed, has forgotten whose its build was, and is then a buffer as
  any other to start one in. One that started before the summon, or
  ends after dismissal or in a buffer killed meanwhile, is not told.
- **An event.** One for each job when it ends, however many steps its
  command has: the command, of which 1,000 characters are kept, how Emacs
  says it ended, as `finished` or `exited abnormally with code 1`, and its
  output without terminal colours, or `without output` when there is
  none; a blank line is output. Like any event it
  is kept to 4,000 characters, the first ones, with the cut marked and
  all that is left out counted; of long output no more than that is
  copied. The
  ending is of the command as a whole: for `cc count.c && ./a.out` it does
  not say which step failed, nor that the program ran, which only the
  output can show.
- **What it found.** As a build starts, a digest is taken of each followed
  file as it is saved then: of its buffer, or of the file when the buffer
  has changes not saved. A build is thus tied to what was on disk at its
  start, not to edits made as it ran, and builds that overlap each have
  their own. A file first changed after the start was saved as its
  baseline then, if it was last written before.
- **In a batch.** The changes are read as what the builds above them
  found. Where the last build of a batch found a file otherwise than it is
  now, as after an edit while it ran or with changes not saved, the file
  has two diffs: `As it was saved when the last compilation above
  started`, then `As it is now, against that`. The two share the room
  one diff has: each half, and what the other leaves of its half. So has
  a file that is as the ghost last saw it, when that build found it
  otherwise. For that the text is kept
  too, one copy for each file, of the build that started last, within the
  4,000,000 characters of all copies. Any build that found a file
  otherwise than the batch shows it says so beneath its event, of the
  files still followed as the batch is made: saved `as
  before the changes below`, `another text`, or `not known`, as for a
  file too long to read back, one whose baseline was not saved, or after
  a reset. At most 5 files are named for one build, and the rest counted.
- **Run again.** A failed build that the same command in the same place
  follows in the batch, started later than it, has its output cut to the
  first 400 characters and is marked with how it ended and `run again
  below`; it stays in its place, with its command and what it found. A
  failure not run again and every build that finished stay whole, odd
  output and all. The cut counts all of the output that is left out,
  also what the event had left out already. Every build is told on its
  own, also one that ends as the last did: two results alike may be of
  files that differ where Emacs did not see, so none is counted with
  another, and each is one of the 20 pending events. A build run again
  unchanged after the ghost saw the changes has its result and no diff.

### The setup as it comes

The first trial, not a prescription for how often to speak. Nothing is
set for it: load the companion and summon the ghost in a buffer of the
project, and builds are the one thing that calls it.

```elisp
(require 'ghost-companion)

;; As it comes:
;; (setq ghost-companion-sources
;;       '((buffer-edit          . context)
;;         (compilation-finished . observe))
;;       ghost-companion-observation-window 10
;;       ghost-companion-quiet-period 3)
```

`M-x ghost-companion-mode` summons, and again dismisses. Then write, and
build with `M-x compile` or a command of your own that calls it: after
the window and a pause the ghost gets one batch with every build since
the last, and may remark in `*ghost*`. `ghost-ask` asks “Why?”.
`ghost-companion-look` invites a look without a build. Saves are off;
list `(file-saved . observe)` to have them call the ghost too.

A **source** reports **events**. **Activity** is the pending sequence of
events. One setting selects sources: omitted means off, `context` enriches a
batch but can't cause a call alone, `observe` makes it eligible, not immediate.
Built-ins and extensions use the same proposed interface:

```elisp
(ghost-companion-register-source 'terminal-command #'my-terminal-source)
```

Registration alone starts nothing. On activation, call the starter with an
`emit` callback. It subscribes and returns an unsubscribe function. An event
identifies its project of origin and carries bounded data, e.g. command,
directory, status and output. Bind the source identity and selection to the
callback. On disable or dismissal unsubscribe once and ignore late callbacks.
The source needn't know about timers, inference or rendering.

## The activity log

**Proposed, not built.** One log is to take the place of
[sources and batches](#sources-and-batches) and of the tie between a
[build](#builds) and the text it found. Until it is built, those sections
say what runs. `ghost observe`, the remark, summoning and the manual look
stay as they are.

Everything worth the ghost's notice is written to one log, in order, as
entries that carry their own content. The companion sends what it has not
sent yet once the log goes quiet. The log is also where you see what the
ghost was told.

### The log

- **Entries.** The log is a list in memory that lasts one summon. An entry
  has a sequence number, the time, a kind, the directory it happened in,
  its text, and whether it asks for a look. An entry is never changed once
  written: a command run five times is five entries.
- **One function writes.** `(ghost-companion-log KIND DIR TEXT &optional LOOK)`
  appends an entry. KIND is a symbol such as `change`, `command` or `look`.
  DIR places it: an entry from outside the summoned project, or from a
  project nested in it, is dropped, as an event is now. TEXT is all the
  ghost reads of it. With LOOK the entry may cause a look; without, it
  waits for one that does. Nothing is registered and nothing is returned:
  a hook of your own calls it, and it does nothing while the ghost is not
  summoned.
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

- **A change.** A `diff -U3` of a followed file's buffer text against what
  the log last showed of that file: at first, its text before the first
  edit after the summon. Changes not saved are in it, and the entry then
  says `includes changes not yet saved`. A new file's diff is the whole
  file. A file that was only opened has no entry, and no file is sent
  whole because it was edited: a read of nearby source gives the rest, as
  saved on disk.
- **When a change is written.** Not as you type. The changed files get
  their entries when a build starts, just before a command entry from
  another writer, and just before a batch is made, so the log reads
  change, command, output. An edit taken back leaves no entry.
- **A command.** The command line, where it ran, how it ended, how long it
  took when that is known, and its output. Output over 4,000 characters is
  cut in the middle, the head and the tail kept with a count of what is
  left out: errors come first and a summary last. A [build](#builds) is
  one, written when it ends, and asks for a look.
- **A look.** `ghost-companion-look` writes its excerpt as an entry and
  sends at once.
- **Unsaved text and commands.** A command reads what is on disk. Where a
  file had changes not saved when a command ran, the change entry says so,
  and the ghost is not told which part of them the command saw.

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
  the next batch. One that ended without an outcome is sent once more
  under its ID, as now.
- **Other readers.** The companion is the only reader and holds one
  position. A position that is a number and a look flag on each entry are
  what a second agent would need. Nothing more is built for one until
  there is one.
- **A reset.** As now: when the ghost's session changes, the position
  moves to the end and the baselines are forgotten. The entries stay in
  the buffer.

### Bounds

| What | At most | Over it |
| --- | --- | --- |
| One entry | 4,000 characters of output, 8,000 of a diff | Cut, with a count of what is left out |
| The log | 1,000,000 characters | The oldest entries go, sent or not |
| One batch | 65,536 characters, what `ghost observe` takes | The newest entries that fit go, under a line counting those left out, and the position moves past them all |

- The copies of files that diffs are made against keep their bounds:
  200,000 characters a file and 4,000,000 together.
- A reader whose position is older than the oldest entry kept knows from
  the numbers how many it missed.
- A change entry that is left out leaves a gap the later diffs do not
  repair. The line that counts what was left out tells the ghost, which
  can read the source. That takes a ghost busy or out of reach for a long
  while, or a flood of long output with nothing asking for a look.

### What it gives up

- **A build tied to the text it found.** Now a build is told with the
  files as saved when it started. The log has one baseline for each file
  and a note where text was not saved.
- **A baseline that moves only when the ghost saw the change.** It moves
  when the change is written to the log. Entries that never reach the
  ghost are counted, not sent again.
- **Repeats counted, and a failed build shortened when run again.** Every
  entry stands as written; the bounds keep the size.
- **The window from the first activity.** A least time between looks takes
  its place, so a result after a long quiet goes after 3 seconds, not 10.
- **Sources with modes.** `ghost-companion-sources` and
  `ghost-companion-register-source` go. Whether an entry may cause a look
  is said by whoever writes it. The hooks built in, of edits and builds,
  run while the ghost is summoned.

## When to send

As shipped. The [activity log](#the-activity-log) is proposed to replace the
window with a least time between looks.

Start the window at the first pending activity. Keep collecting until an
eligible event exists, the window has elapsed **and** the user has paused.
The clocks overlap: activity at 0 s, a build at 7 s and typing until 9 s
permit delivery at 12 s, not 10 or 22. Human interaction restarts only the
quiet clock. Compiler output isn't typing. Continuous typing can postpone
delivery indefinitely. Bound pending data even then. No periodic inference.

Keep at most one observation in flight. Explicit questions go before unsent
batches. Use idle-only admission (Pi's `whenBusy: "reject"`) so a race can't
queue stale observations. Retain rejected activity and merge it with later
events. Reconcile ambiguous transport failures by request ID; never replay
an accepted batch as a fresh question.

**Wait before sending, never before showing.** New activity during inference
starts the next batch. Show a remark as it arrives, even if the user has
resumed typing or fixed the bug. No second idle check, stale-reply filter
or cancellation based on edits. Tune frequency before sending and let the
agent decide whether to speak. Don't impose a speaking quota.

## What to send

As shipped. The [activity log](#the-activity-log) is proposed to give up the
tie between a build and the revision it found, and the collapsing of
repeats.

- **Edits and saves.** Coalesce edits into a net diff per file, not a
  keystroke log. `file-saved` is built in but off for the trial. A save
  doesn't advance the baseline. Disabling edit events doesn't remove build
  diffs. Take a local snapshot at summon. Label the first diff “since
  summon”; without a baseline give a bounded, labelled excerpt. No Git
  dependency or routine whole-file upload.
- **Compilation.** Shipped as [builds](#builds). Use Emacs compilation start and finish hooks for relevant
  project builds. Capture saved source at start, not later buffer contents.
  Include command, outcome and bounded diagnostics or program output,
  including successful runs. A combined compile-and-run is one result.
  Don't infer that the program ran after a failed build.
- **Experiments.** Collapse transient failures, but keep repeated problems
  and distinct inputs and results in order, tied to the right revisions.
  An unchanged rerun needs its result, not another diff. Never attribute
  an old binary's output to newer edits. Mark omissions and truncation.

Advance each baseline only to the revision successfully conveyed, including
on silence. Don't advance on rejection or failure, or past edits made during
inference. Keep file snapshots local, bounded and scoped to the session.

## Optional terminal source

Still proposed, for Portal terminals. With the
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
- **Following a text.** `(ghost-companion-follow KEY DIR READ)` follows a
  text that is not a file: READ is a function that returns the text as it
  is now, here the last rows of a terminal, or nil once it is gone. The
  companion keeps the baseline and writes the new lines; it knows nothing
  of terminals.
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
- **A command that ends asks.** Portal is to tell Emacs when a command
  ends in a local terminal, with its exit status, how long it took and the
  terminal's title then, which shell integration sets to the command. That
  writes a command entry. The entry asks for a look when the status is
  neither 0 nor 130, an interrupt, or when the title matches a list you
  keep, such as `make`, `cc` and the program under test. Failures alone
  would miss a program that exits 0 with a wrong answer.
- **Until Portal tells of that**, nothing in a terminal asks.
  `ghost-companion-look`, from a file of the project, invites the look,
  and its batch has the new lines of the followed terminals.
- **What Portal has to add.** A public read of a terminal's last rows,
  which exists only as internals, and the report of a command that ended,
  which Ghostty makes and Portal does not pass on. No change to Ghostty:
  Portal's spike of 2026-12-14 found that a command's exact output can
  only be read inside Ghostty, and that is not planned.
- **Rex blocks** are read the same way: tried on six in a running Emacs on
  2026-12-19, hidden ones too. They tell of no command that ends, since
  the Rex server starts their shell without Ghostty's integration, so
  their lines go with looks asked for elsewhere.
- **An agent's terminal** in the project is followed once you type into
  it, and its output is sent. An ignore list by program name is the fix if
  that is unwanted.
- **Idle.** Typing in a native terminal does not reset Emacs's idle time.
  The log's own quiet clock sees a command that ended, not typing there.
