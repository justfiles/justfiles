;;; ghost-companion.el --- Summon the ghost to look at a project -*- lexical-binding: t; -*-

;; Package-Requires: ((emacs "29.1"))
;; Keywords: tools

;;; Commentary:

;; An optional companion to ghost.el, in the conversation `*ghost*' shows.
;; Load it beside ghost.el, from the same directory on `load-path':
;;
;;   (require 'ghost-companion)
;;
;;   `ghost-companion-mode'  summon the companion of the selected home and
;;                           agent, across Emacs; again to dismiss it.
;;                           Summoning calls no model, and keeps a watch
;;                           of the conversation running.
;;   `ghost-companion-look'  invite it to look now at the region, else at
;;                           the lines around point, unsaved text and all,
;;                           with the activity log entries not sent yet.
;;   `ghost-companion-log'   append an entry to the activity log in memory
;;                           for the current summon, shown in
;;                           `*ghost-activity*' and optionally appended as
;;                           JSON lines to `ghost-companion-log-file'.
;;   `ghost-companion-follow' follow a text that is not a file through a
;;                           reader function, writing its new lines as
;;                           `output' entries when file changes are written.
;;
;; The activity log is a list of immutable entries kept in memory for one
;; summon and shown in `*ghost-activity*' (read-only, no undo; killing it
;; loses nothing, as it is made again from the list).  Entries over 4,000
;; characters are cut in the middle, and the log keeps at most 1,000,000
;; characters, dropping the oldest entries from both list and buffer.
;; With `ghost-companion-log-file' set, each entry is also appended there
;; as one line of JSON; the file is off by default and never read back,
;; truncated or rotated.
;;
;; While summoned, finished builds (`compile', `recompile',
;; `project-compile') write `command' entries that ask for a look, with
;; their command, how they ended and their output cut in the middle.
;; The changes to edited files are `change' entries, each a diff against
;; what the log last showed of the file, and texts followed with
;; `ghost-companion-follow' get `output' entries with the lines added
;; after their baselines.  Both are written when a build starts, just
;; before another entry and just before a batch is made, never as you
;; type, so the log reads change, command, output.
;;
;; Each entry has the origin of its source, captured as it is written: the
;; real local project root of its directory, a nested project's own, or
;; the directory of a loose file, and the KB `ghost context' resolves
;; there.  A pin for asks plays no part, and remote sources are skipped.
;; Edits, builds and followed texts are followed in any workspace of the
;; summoned home and agent; switching buffers, projects or KB keeps the
;; log, what waits to be sent and the baselines, and sends nothing.
;;
;; Automatic looks send the unsent log entries of one origin once one of
;; them asks for a look, nothing was written to the log and Emacs saw no
;; input for `ghost-companion-quiet-period' seconds, at least
;; `ghost-companion-look-interval' seconds have passed since the last
;; batch, and the ghost is idle with no ask out and no batch in flight.
;; The oldest request goes first, with its origin's workspace and KB;
;; entries of other origins wait for their own.  `ghost-companion-look'
;; writes its excerpt as a `look' entry and sends at once with what waits
;; at its file's origin, skipping the two clocks only.
;;
;; A look is a `ghost observe' batch: activity, not a question.  The ghost
;; may make a remark, which `*ghost*' shows as an ordinary answer when it
;; arrives, without opening or selecting it, or stay silent.  Ask it
;; "Why?" with `ghost-ask' as after any answer.  A switch of agent or home
;; dismisses the companion, and a reset of the session skips what was not
;; sent yet; a look already sent stays with the conversation it was sent
;; to.  See packages/ghost/COMPANION.md.
;;
;; To report activity from a hook of your own, call `ghost-companion-log'.
;; Nothing is registered, and it does nothing while not summoned.  This
;; hook reports each command that ends in Eshell, with its exit status:
;;
;;   (defvar-local my-eshell-command nil)
;;
;;   (add-hook 'eshell-pre-command-hook
;;             (lambda ()
;;               (setq my-eshell-command
;;                     (cons default-directory
;;                           (string-trim (buffer-substring-no-properties
;;                                         eshell-last-input-start
;;                                         eshell-last-input-end))))))
;;
;;   (add-hook 'eshell-post-command-hook
;;             (lambda ()
;;               (when my-eshell-command
;;                 (ghost-companion-log
;;                  'command (car my-eshell-command)
;;                  (format "$ %s\nexit status %d"
;;                          (cdr my-eshell-command)
;;                          eshell-last-command-status)
;;                  t)
;;                 (setq my-eshell-command nil))))
;;
;; To follow a text that is not a file -- an ordinary buffer, or a
;; terminal read through a function -- call `ghost-companion-follow'.
;; This follows the current buffer while it lives, with its text now as
;; the baseline:
;;
;;   (let ((buf (current-buffer)))
;;     (ghost-companion-follow
;;      buf default-directory
;;      (lambda ()
;;        (when (buffer-live-p buf)
;;          (with-current-buffer buf
;;            (save-restriction
;;              (widen)
;;              (buffer-substring-no-properties (point-min) (point-max))))))))

;;; Code:

(require 'cl-lib)
(require 'ghost)
(require 'ghost-companion-build)

(defcustom ghost-companion-quiet-period 3
  "Seconds without log entries or input in Emacs before a batch may be sent."
  :type 'number
  :group 'ghost)

(defcustom ghost-companion-look-interval 10
  "Least seconds between batches sent to the ghost."
  :type 'number
  :group 'ghost)

(defcustom ghost-companion-log-file nil
  "File to append each activity log entry to as one line of JSON, or nil.
Off by default, as entries hold source and command output.  A relative
name is resolved against the workspace the companion was summoned from.
The companion
never reads it back, truncates it or rotates it."
  :type '(choice (const :tag "Off" nil) file)
  :group 'ghost)

(defconst ghost-companion--activity-buffer "*ghost-activity*"
  "Name of the buffer that shows the companion's activity log.")

(defconst ghost-companion--entry-limit 4000
  "Characters of a log entry's text kept at most; longer text is cut.")

(defconst ghost-companion--log-limit 1000000
  "Characters the activity log holds at most; the oldest entries go.")

(defconst ghost-companion--around 20
  "Lines before and after point a look takes without a region.")

(defconst ghost-companion--limit 16000
  "Characters the excerpt of a look holds at most.
What is over is omitted, and said to be.")

(defconst ghost-companion--diff-limit 8000
  "Characters of a `change' entry's diff or excerpt kept at most.")

(defconst ghost-companion--batch-limit 65536
  "Characters `ghost observe' takes, counted as JavaScript counts them.")

(defconst ghost-companion--baseline-limit 200000
  "Characters of a file a baseline holds at most; a longer file has none.")

(defconst ghost-companion--baselines-limit 4000000
  "Characters the baselines of a session hold together at most.")

(defconst ghost-companion--retry-delay 5
  "Seconds before a batch that may or may not have arrived is sent again.")

(defvar ghost-companion--summon nil
  "Identity of the current summon, nil while dismissed.
Unchanged across a session reset; replaced on a new summon.")

(cl-defstruct (ghost-session (:copier nil))
  "What the companion collected in one session of the conversation.
SELECTION is the conversation's, as summoned.  FLOOR is the last
sequence number of a session before it: nothing up to it is sent.  The
tables are keyed by an origin's key: POSITIONS holds the last sequence
number delivered at each origin, FAILED the last one a failed batch
covered, ASKS the newest entry that asks for a look, and LOST the
sequence numbers of entries the log dropped before they were sent.
ORIGINS keeps what `ghost context' said of each workspace."
  selection id (files (make-hash-table :test #'equal))
  (followed (make-hash-table :test #'equal)) (follow-seq 0)
  log log-tail (seq 0) (floor 0) (log-size 0)
  (positions (make-hash-table :test #'equal))
  (failed (make-hash-table :test #'equal))
  (asks (make-hash-table :test #'equal))
  (lost (make-hash-table :test #'equal))
  (origins (make-hash-table :test #'equal))
  last-written last-sent)

(cl-defstruct (ghost-log-entry (:copier nil))
  "An immutable entry of the companion's activity log.
SEQ is its sequence number, TIME when it was written (seconds since the
epoch), KIND a symbol such as `change', `command' or `look', DIR its
directory, ORIGIN the selection of its source, PLACE how the ghost names
DIR in ORIGIN's workspace, TEXT what the ghost reads of it, and LOOK
non-nil when it asks for a look."
  seq time kind dir origin place text look)

(defvar ghost-companion--session nil)

(defun ghost-companion--selection ()
  (and ghost-companion--session (ghost-session-selection ghost-companion--session)))

(defvar ghost-companion--timer nil
  "The timer that sends unsent activity when it may go, or nil.")

(defvar ghost-companion--process nil
  "The `ghost observe' process of the batch in flight, or nil.")

(defvar ghost-companion--again nil
  "A batch to send again as (BATCH . TIME), not before TIME, or nil.
It ended without an outcome, so it may or may not have arrived.")

(defvar ghost-companion--writing-changes nil
  "Non-nil while `ghost-companion--write-changes' is running.")

(cl-defstruct (ghost-companion--follow (:constructor ghost-companion--follow-create)
                                       (:copier nil))
  "A followed text that is not a file.
DIR is its directory, ORIGIN the selection of DIR when it was followed,
READ a function returning its text as it is now or nil once it is gone,
TEXT its baseline, and ORDER when it was first followed."
  dir origin read text order)

(cl-defstruct (ghost-companion--file (:constructor ghost-companion--file-create)
                                     (:copier nil))
  "A followed file.
TEXT is its baseline: its text before the first change, then what the
log last showed of it; nil when there is no room for a copy, and DIGEST
tells it then, to know an edit taken back.  CHANGED is non-nil when it
may no longer be as the baseline, and AT is where it last changed, kept
for an excerpt.  BUFFER is where it was last seen: when that no longer
visits it, what the log showed of it may never have been saved.  ORIGIN
is the selection of its source at its first change: the baseline is of
that origin alone."
  text changed at buffer digest origin)

;;;###autoload
(define-minor-mode ghost-companion-mode
  "Summon the ghost of the conversation `*ghost*' shows, or dismiss it.
It follows activity across Emacs, in any local workspace, for that home
and agent; switching to another agent or home dismisses it, and another
workspace or KB does not.  Summoning calls no model:
`ghost-companion-look' invites a look, and finished builds or hooks
calling `ghost-companion-log' with a look flag send activity once quiet."
  :global t
  :group 'ghost
  :lighter " Companion"
  (ghost-companion--end)
  (when ghost-companion-mode
    (condition-case err
        (progn
          ;; A pinned workspace would otherwise let a remote buffer through.
          (when (file-remote-p default-directory)
            (user-error "Summon the ghost from a local buffer"))
          (ghost--select)
          (ghost-companion--begin)
          (message "Ghost companion: %s, across Emacs" (alist-get 'agent ghost--selection)))
      (error (setq ghost-companion-mode nil)
             (ghost-companion--end)
             (signal (car err) (cdr err))))))

(defun ghost-companion--begin ()
  "Follow activity for the conversation of `ghost--selection', and watch builds.
The watch runs for as long, hidden or not: it tells of a reset of the
session when it happens, before a batch of what came before it goes."
  (setq ghost-companion--summon (list t))
  (ghost-companion--forget t)
  (add-hook 'ghost-selection-change-hook #'ghost-companion--selection-changed)
  (add-hook 'ghost-snapshot-functions #'ghost-companion--snapshot)
  (add-hook 'ghost-keep-watch-functions #'ghost-companion--summoned-p)
  (add-hook 'before-change-functions #'ghost-companion--before-change)
  (ghost-companion--watch)
  (ghost-companion--start-builds))

(defun ghost-companion--end ()
  "Stop watching builds, and drop what the companion collected.
A batch in flight stays with the conversation it was sent to."
  (remove-hook 'ghost-selection-change-hook #'ghost-companion--selection-changed)
  (remove-hook 'ghost-snapshot-functions #'ghost-companion--snapshot)
  (remove-hook 'ghost-keep-watch-functions #'ghost-companion--summoned-p)
  (remove-hook 'before-change-functions #'ghost-companion--before-change)
  (ghost-companion--stop-builds)
  (setq ghost-companion--summon nil
        ghost-companion--process nil)
  (ghost-companion--forget nil))

(defun ghost-companion--forget (again &optional keep-log)
  "Drop what was collected, and with AGAIN start anew for `ghost--selection'.
With KEEP-LOG, as at a reset of the session, the log stays and nothing
in it is sent; the baselines go either way.  Outcomes of batches sent
before are not taken: they were of the session dropped."
  (let ((old ghost-companion--session))
    (when ghost-companion--timer (cancel-timer ghost-companion--timer))
    (setq ghost-companion--timer nil ghost-companion--again nil
          ghost-companion--session
          (when again
            (if (and keep-log old)
                (make-ghost-session :selection (ghost-session-selection old)
                                    :id ghost--session-id
                                    :log (ghost-session-log old)
                                    :log-tail (ghost-session-log-tail old)
                                    :seq (ghost-session-seq old)
                                    :floor (ghost-session-seq old)
                                    :log-size (ghost-session-log-size old)
                                    :last-sent (ghost-session-last-sent old))
              (make-ghost-session :selection ghost--selection :id ghost--session-id))))
    (when old
      (clrhash (ghost-session-files old))
      (clrhash (ghost-session-followed old))
      (setf (ghost-session-log old) nil
            (ghost-session-log-tail old) nil
            (ghost-session-log-size old) 0))
    (unless keep-log
      (when-let* ((buffer (get-buffer ghost-companion--activity-buffer)))
        (with-current-buffer buffer
          (save-restriction
            (widen)
            (let ((inhibit-read-only t))
              (erase-buffer))))))))

(defun ghost-companion--summoned-p ()
  "Non-nil while the companion is summoned."
  ghost-companion--session)

(defun ghost-companion--watch ()
  "Start the watch unless it runs, and again when `*ghost*' is killed.
Killing the buffer ends its watch."
  (ghost--ensure-watch)
  (with-current-buffer (ghost--buffer)
    (add-hook 'kill-buffer-hook #'ghost-companion--transcript-killed nil t)))

(defun ghost-companion--transcript-killed ()
  "Start the watch again once `*ghost*' is gone, while still summoned."
  (when-let* ((session ghost-companion--session))
    (run-at-time 0 nil
                 (lambda ()
                   (when (eq session ghost-companion--session)
                     (with-demoted-errors "ghost: %S" (ghost-companion--watch)))))))

(defun ghost-companion--selection-changed ()
  "Dismiss the companion when `*ghost*' shows another conversation than its own.
Another workspace or KB alone is not one."
  (unless (ghost--same-conversation-p (ghost-companion--selection))
    (ghost-companion-mode -1)
    (message "Ghost companion dismissed: Ghost switched to %s"
             (ghost--selection-label))))

(defun ghost-companion--snapshot (_transcript)
  (when-let* ((session ghost-companion--session)
	      (id ghost--session-id))
    (if (and (ghost-session-id session) (not (equal id (ghost-session-id session))))
	(ghost-companion--forget t t)
      (setf (ghost-session-id session) id))))

;;;; Activity log

(define-derived-mode ghost-activity-mode special-mode "Ghost-Activity"
  "Major mode for `*ghost-activity*', the companion's activity log.
Each entry appears under a header line with its time, kind and place.
The buffer is read-only and keeps no undo.  Killing it loses nothing:
the log is kept in memory for the summon and the buffer is made again
from that list."
  (buffer-disable-undo))

(defun ghost-companion--format-entry (entry)
  "ENTRY as it shows in `*ghost-activity*' and in a batch.
The header names its workspace, so that the same file name in two
repositories tells which."
  (format "[%s] %s %s in %s\n%s\n"
          (format-time-string "%H:%M:%S" (ghost-log-entry-time entry))
          (ghost-log-entry-kind entry)
          (ghost-log-entry-place entry)
          (abbreviate-file-name
           (directory-file-name (alist-get 'root (ghost-log-entry-origin entry))))
          (string-trim-right (ghost-log-entry-text entry) "\n")))

(defun ghost-companion--insert-entry (entry)
  "Insert ENTRY at the end of `*ghost-activity*'."
  (goto-char (point-max))
  (unless (bobp) (insert "\n"))
  (let ((start (point))
        (rendered (ghost-companion--format-entry entry)))
    (insert rendered)
    (put-text-property start (1+ start) 'ghost-activity-seq (ghost-log-entry-seq entry))
    (save-excursion
      (goto-char start)
      (add-face-text-property start (line-end-position) 'ghost-time))))

(defun ghost-companion--activity-buffer ()
  "Return `*ghost-activity*', making it from the log in memory when absent."
  (or (get-buffer ghost-companion--activity-buffer)
      (with-current-buffer (get-buffer-create ghost-companion--activity-buffer)
        (ghost-activity-mode)
        (when-let* ((session ghost-companion--session))
          (let ((inhibit-read-only t))
            (dolist (entry (ghost-session-log session))
              (ghost-companion--insert-entry entry)))
          (goto-char (point-max)))
        (current-buffer))))

(defun ghost-companion--update-buffer (session entry trimmed)
  "Show ENTRY in `*ghost-activity*' for SESSION; trim oldest when TRIMMED."
  (if-let* ((buffer (get-buffer ghost-companion--activity-buffer)))
      (with-current-buffer buffer
        (let ((inhibit-read-only t))
          (save-restriction
            (widen)
            (let ((at-end (eobp))
                  (followers (seq-filter (lambda (window) (= (window-point window) (point-max)))
                                         (get-buffer-window-list buffer nil t))))
              (save-excursion
                (ghost-companion--insert-entry entry)
                (when trimmed
                  (when-let* ((first (car (ghost-session-log session)))
                              (pos (text-property-any (point-min) (point-max)
                                                      'ghost-activity-seq
                                                      (ghost-log-entry-seq first))))
                    (delete-region (point-min) pos))))
              (when at-end (goto-char (point-max)))
              (dolist (window followers)
                (set-window-point window (point-max)))))))
    (ghost-companion--activity-buffer)))

(defun ghost-companion--write-log-file (entry root)
  "Append ENTRY as one line of JSON to `ghost-companion-log-file', when set.
A relative file name is resolved against ROOT."
  (when (and (stringp ghost-companion-log-file)
             (not (string-empty-p ghost-companion-log-file)))
    (with-demoted-errors "ghost: %S"
      (let* ((file (expand-file-name ghost-companion-log-file root))
             (dir (file-name-directory file))
             (coding-system-for-write 'utf-8-unix)
             (line (json-serialize
                    `((seq . ,(ghost-log-entry-seq entry))
                      (time . ,(format-time-string "%FT%TZ" (ghost-log-entry-time entry) t))
                      (kind . ,(symbol-name (ghost-log-entry-kind entry)))
                      (workspace . ,(alist-get 'root (ghost-log-entry-origin entry)))
                      (dir . ,(ghost-log-entry-dir entry))
                      (text . ,(ghost-log-entry-text entry))
                      (look . ,(if (ghost-log-entry-look entry) t :false))))))
        (when (and dir (not (file-directory-p dir)))
          (make-directory dir t))
        (with-file-modes #o600
          (write-region (concat line "\n") nil file 'append 'silent))))))

(defun ghost-companion--cut-middle (text limit)
  "TEXT, or its head and tail within LIMIT characters with what is left out.
The cuts prefer line boundaries unless that drops most of either half."
  (let ((len (length text)))
    (if (<= len limit)
        text
      (let* ((head-limit (/ limit 2))
             (tail-limit (- limit head-limit))
             (head-nl (cl-position ?\n text :end head-limit :from-end t))
             (head-lines (and head-nl (> head-nl (/ head-limit 2))))
             (head-end (if head-lines (1+ head-nl) head-limit))
             (tail-min (- len tail-limit))
             (tail-nl (cl-position ?\n text :start tail-min))
             (tail-lines (and tail-nl (< (- tail-nl tail-min) (/ tail-limit 2))))
             (tail-start (if tail-lines (1+ tail-nl) tail-min))
             (omitted (- tail-start head-end)))
        (format "%s%s[Omitted: %d %s.]\n%s"
                (substring-no-properties text 0 head-end)
                (if head-lines "" "\n")
                omitted
                (if (= omitted 1) "character" "characters")
                (substring-no-properties text tail-start))))))

(defun ghost-companion--append (kind dir text &optional look changes no-schedule origin)
  "Append an already-bounded entry of KIND at DIR with TEXT to the activity log.
ORIGIN is the selection of its source, captured where it happened; by
default that of DIR now.  An entry without one, as from a remote source
or another conversation, is dropped.  With CHANGES, the changed files
get their entries first.  Schedules an automatic look unless NO-SCHEDULE
is non-nil.  Return the appended entry, or nil when dropped."
  (when-let* ((session ghost-companion--session)
              (expanded (and (stringp dir) (expand-file-name dir)))
              (origin (or origin (ghost-companion--origin expanded))))
    (when changes (ghost-companion--write-changes))
    (when (eq session ghost-companion--session)
      (let* ((root (alist-get 'root origin))
             (norm (directory-file-name expanded))
             (place (let ((ghost-root root)) (ghost--where norm)))
             (now (ghost-companion--now))
             (seq (cl-incf (ghost-session-seq session)))
             (entry (make-ghost-log-entry
                     :seq seq
                     :time now
                     :kind kind
                     :dir norm
                     :origin origin
                     :place place
                     :text (substring-no-properties text)
                     :look (and look t)))
             (len (length (ghost-companion--format-entry entry)))
             (cell (list entry))
             (trimmed nil))
        (if (ghost-session-log session)
            (progn
              (setcdr (ghost-session-log-tail session) cell)
              (cl-incf (ghost-session-log-size session) (1+ len)))
          (setf (ghost-session-log session) cell
                (ghost-session-log-size session) len))
        (setf (ghost-session-log-tail session) cell
              (ghost-session-last-written session) now)
        (when (ghost-log-entry-look entry)
          (puthash (ghost-companion--key origin) seq (ghost-session-asks session)))
        (while (and (cdr (ghost-session-log session))
                    (> (ghost-session-log-size session) ghost-companion--log-limit))
          (let* ((old (pop (ghost-session-log session)))
                 (old-len (length (ghost-companion--format-entry old)))
                 (old-seq (ghost-log-entry-seq old))
                 (key (ghost-companion--key (ghost-log-entry-origin old))))
            (cl-decf (ghost-session-log-size session) (1+ old-len))
            ;; Counted for its origin alone, to tell the ghost of the gap.
            (when (> old-seq (ghost-companion--sent session key))
              (push old-seq (gethash key (ghost-session-lost session))))
            (when (eql old-seq (gethash key (ghost-session-asks session)))
              (remhash key (ghost-session-asks session)))
            (setq trimmed t)))
        (ghost-companion--update-buffer session entry trimmed)
        (ghost-companion--write-log-file
         entry (alist-get 'root (ghost-session-selection session)))
        (unless no-schedule
          (ghost-companion--schedule))
        entry))))

(defun ghost-companion-log (kind dir text &optional look)
  "Append an entry of KIND at DIR with TEXT to the companion's activity log.
KIND is a symbol such as `change', `command' or `look'.  DIR is the
local directory where it happened, relative to `default-directory' when
not absolute: the entry belongs to its workspace and KB, however the
user moved since, and a hook that runs later must still pass the
directory where it happened.  An entry from a remote directory, or from
one where `ghost context' names another conversation, is dropped.  TEXT
is what the ghost reads of it; text over 4,000 characters is cut in the
middle, keeping head and tail with a count of what is left out.  With
non-nil LOOK, the entry asks for a look at its origin.  The files
changed since the log last showed them get their `change' entries just
before it.

The entry is never changed once written.  Entries are shown in
`*ghost-activity*' (bounded to 1,000,000 characters, dropping the oldest
from both list and buffer) and, when `ghost-companion-log-file' is set,
appended there as one line of JSON.  Does nothing while the ghost is not
summoned.  Returns nil."
  (when (and ghost-companion--session
             kind (symbolp kind)
             (stringp dir)
             (stringp text) (not (string-blank-p text)))
    (ghost-companion--append
     kind dir
     (ghost-companion--cut-middle text ghost-companion--entry-limit)
     look t))
  nil)

(defun ghost-companion-follow (key dir read)
  "Follow a text that is not a file, under KEY, in DIR, read through READ.
READ is a function of no arguments that returns the text as it is now,
or nil once it is gone, which ends the following.  DIR is the local
directory it belongs to, relative to `default-directory' when not
absolute, and resolved now: its output goes to the workspace and KB of
DIR at this call.  The text at this call is the baseline.  Following the
same KEY at the same origin again keeps its baseline; at another, the
baseline starts again from the text there.  A text whose DIR is remote,
or where `ghost context' names another conversation, is not followed.
Does nothing while the ghost is not summoned.  Dismissal and a session
reset forget every followed text.  Returns nil.

At each point where the changes to files are written, a followed text
that changed gets an `output' entry with the lines added after its
baseline, cut in the middle at 4,000 characters, and its baseline moves
to the text read.  When the end of the baseline is no longer found in
the text, as after a full-screen redraw, a clear or a resize, nothing is
written and the baseline starts again from the text as it is.  An
`output' entry never asks for a look."
  (when-let* ((session ghost-companion--session)
              ((and key (stringp dir) (functionp read)))
              (expanded (expand-file-name dir))
              (followed (ghost-session-followed session)))
    (let ((origin (ghost-companion--origin expanded))
          (existing (gethash key followed)))
      (cond
       ((not origin) (remhash key followed))
       ((and existing (ghost-companion--same-p origin (ghost-companion--follow-origin existing)))
        (setf (ghost-companion--follow-dir existing) (directory-file-name expanded)
              (ghost-companion--follow-read existing) read))
       (t
        ;; Never an old screen as new activity of another origin.
        (remhash key followed)
        (pcase (ghost-companion--read-text read)
          (`(ok . ,(and (pred stringp) text))
           (when (eq session ghost-companion--session)
             (puthash key
                      (ghost-companion--follow-create
                       :dir (directory-file-name expanded)
                       :origin origin
                       :read read
                       :text (substring-no-properties text)
                       :order (cl-incf (ghost-session-follow-seq session)))
                      followed))))))))
  nil)

;;;; Origins

(defun ghost-companion--key (origin)
  "What tells ORIGIN from another: its workspace and its KB."
  (list (alist-get 'root origin) (alist-get 'kb origin) (alist-get 'kbName origin)))

(defun ghost-companion--same-p (origin other)
  "Non-nil when ORIGIN and OTHER are the same workspace and KB."
  (and origin other (equal (ghost-companion--key origin) (ghost-companion--key other))))

(defun ghost-companion--same-root-p (origin other)
  "Non-nil when ORIGIN and OTHER are of the same workspace, whatever their KB.
What a source's path leads to tells whether it is still where it was: a
KB chosen since does not move it."
  (and origin other (equal (alist-get 'root origin) (alist-get 'root other))))

(defun ghost-companion--origin (place)
  "The origin of activity at PLACE, an absolute file or directory name, or nil.
A selection whose workspace is the real local project root of PLACE, a
nested project's own, or else the directory itself, as of a loose file;
a pin for asks plays no part.  Its KB is the one `ghost context' resolves
there for the summoned home and agent.  Nil while not summoned, for a
remote PLACE, one that is gone, or where the CLI fails or names another
conversation."
  (when-let* ((session ghost-companion--session)
              ((not (file-remote-p place)))
              (true (file-truename place))
              (dir (if (file-directory-p true)
                       (file-name-as-directory true)
                     (file-name-directory true)))
              ((file-directory-p dir))
              (root (file-name-as-directory
                     (file-truename
                      (let ((default-directory dir))
                        (or (when-let* ((project (ignore-errors (project-current nil))))
                              (project-root project))
                            dir))))))
    (ghost-companion--resolve session root)))

(defun ghost-companion--resolve (session root)
  "What `ghost context' says at ROOT for the home and agent of SESSION, or nil.
Asked once for as long as `ghost-kb' and the settings file are as they
were; nil when it fails, or names another conversation or root."
  (let* ((selection (ghost-session-selection session))
         (settings (expand-file-name "settings.json" (alist-get 'home selection)))
         (key (list root ghost-kb
                    (file-attribute-modification-time (file-attributes settings))))
         (cache (ghost-session-origins session))
         (hit (gethash key cache 'miss)))
    (if (not (eq hit 'miss))
        hit
      (puthash
       key
       (condition-case nil
           (let* ((default-directory root)
                  (process-environment
                   (let ((ghost-home (alist-get 'home selection))
                         (ghost-agent (alist-get 'agent selection))
                         (ghost-root root))
                     (ghost--environment)))
                  (_ (when-let* ((base (alist-get 'base selection)))
                       (setenv "GHOST_SHELL_DIR" base)))
                  (origin (ghost--parse (car (process-lines ghost-program "context")))))
             (and (equal (ghost--conversation origin) (ghost--conversation selection))
                  (stringp (alist-get 'root origin))
                  (equal (file-name-as-directory (alist-get 'root origin)) root)
                  origin))
         (error nil))
       cache))))

(defun ghost-companion--still-p (entries origin)
  "ENTRIES whose directory is still of ORIGIN's workspace; the others moved.
They keep the KB they were written with."
  (let ((cache (make-hash-table :test #'equal)))
    (seq-filter (lambda (entry)
                  (let* ((dir (ghost-log-entry-dir entry))
                         (hit (gethash dir cache 'miss)))
                    (if (eq hit 'miss)
                        (puthash dir (and (ghost-companion--same-root-p
                                           (ghost-companion--origin dir) origin)
                                          t)
                                 cache)
                      hit)))
                entries)))

(defun ghost-companion--js-length (text)
  "Length of TEXT as JavaScript counts it (UTF-16 code units)."
  (+ (length text) (cl-count-if (lambda (char) (> char #xFFFF)) text)))

(defun ghost-companion--sent (session key)
  "The last sequence number of SESSION's log delivered, or never to send, at KEY."
  (max (ghost-session-floor session) (gethash key (ghost-session-positions session) 0)))

(defun ghost-companion--settled (session key)
  "The last sequence number at KEY in SESSION that asks for no look any more."
  (max (ghost-companion--sent session key) (gethash key (ghost-session-failed session) 0)))

(defun ghost-companion--unsent (session origin)
  "Unsent entries of SESSION at ORIGIN whose directory is still of it.
Return (UNSENT UPTO DROPPED) when ORIGIN has entries not sent yet, else
nil.  UPTO is the last of them, and DROPPED counts those of ORIGIN the
log dropped before they were sent; entries of other origins between
them are not missed."
  (let* ((key (ghost-companion--key origin))
         (pos (ghost-companion--sent session key))
         (after (seq-filter (lambda (entry)
                              (and (> (ghost-log-entry-seq entry) pos)
                                   (equal (ghost-companion--key (ghost-log-entry-origin entry))
                                          key)))
                            (ghost-session-log session))))
    (when after
      (list (ghost-companion--still-p after origin)
            (ghost-log-entry-seq (car (last after)))
            (cl-count-if (lambda (seq) (> seq pos))
                         (gethash key (ghost-session-lost session)))))))

(defun ghost-companion--log-batch (unsent dropped room)
  "UNSENT log entries as text: the newest that fit in ROOM JS characters.
A line above them counts the entries left out, with the DROPPED older
ones the log no longer holds."
  (let* ((n (length unsent))
         (note (lambda (count)
                 (format "[Omitted: %d earlier %s.]\n\n"
                         count (if (= count 1) "entry" "entries"))))
         (rev (reverse unsent))
         (kept nil)
         (kept-len 0)
         (done nil))
    (while (and rev (not done))
      (let* ((item (ghost-companion--format-entry (car rev)))
             (len (+ (ghost-companion--js-length item) (if kept 1 0)))
             (omitted (+ dropped (- n (1+ (length kept))))))
        ;; At least the newest: `ghost-companion--fit' has the hard bound.
        (if (or (not kept)
                (<= (+ (if (> omitted 0) (length (funcall note omitted)) 0) kept-len len)
                    room))
            (progn (push item kept)
                   (cl-incf kept-len len)
                   (pop rev))
          (setq done t))))
    (let ((omitted (+ dropped (- n (length kept)))))
      (concat (when (> omitted 0) (funcall note omitted))
              (string-join kept "\n")))))

;;;; Files and their changes

(defun ghost-companion--local-file-p ()
  "Non-nil when the current buffer visits a local file."
  (let ((file (buffer-file-name)))
    (and file (not (file-remote-p file)))))

(defun ghost-companion--here-p ()
  "Non-nil when `ghost-ask' from this buffer would reach the summoned conversation.
Of its home and agent: an agent set here names another, and another
workspace or KB does not."
  (equal (ghost--conversation (ghost--resolve))
         (ghost--conversation (ghost-companion--selection))))

(defun ghost-companion--entry ()
  "The entry of the file this buffer visits, or nil when it is not followed.
The first call makes it, with the text of the buffer as its baseline and
the origin of the file now as its own:
`ghost-companion--before-change' calls this before the first change."
  (when-let* ((file buffer-file-name)
	      (files (ghost-session-files ghost-companion--session)))
    (let ((entry (or (gethash file files)
                     (puthash file
                              (if-let* (((ghost-companion--local-file-p))
                                        (origin (ghost-companion--origin file))
                                        ((ignore-errors (ghost-companion--here-p))))
                                  (let ((text (and (ghost-companion--room-p (buffer-size) nil)
                                                   (ghost-companion--text))))
                                    (ghost-companion--file-create
                                     :text text
                                     :digest (unless text (ghost-companion--digest))
                                     :buffer (current-buffer)
                                     :origin origin))
                                'other)
                              files))))
      (and (ghost-companion--file-p entry) entry))))

(defun ghost-companion--room-p (size entry)
  "Non-nil when there is room for a baseline of SIZE characters for ENTRY.
One file and all the copies together have their bounds."
  (and (<= size ghost-companion--baseline-limit)
       (let ((kept size))
         (maphash (lambda (_file other)
                    ;; The copy to replace does not count.
                    (when (and (ghost-companion--file-p other) (not (eq other entry)))
                      (cl-incf kept (length (ghost-companion--file-text other)))))
		  (ghost-session-files ghost-companion--session))
         (<= kept ghost-companion--baselines-limit))))

(defun ghost-companion--digest ()
  "A digest of the whole text of the current buffer."
  ;; The same for the same text, whatever the buffer is saved as.
  (let ((coding-system-for-write 'utf-8-emacs-unix))
    (save-restriction
      (widen)
      (secure-hash 'md5 (current-buffer)))))

(defun ghost-companion--text ()
  "The whole text of the current buffer."
  (save-restriction
    (widen)
    (buffer-substring-no-properties (point-min) (point-max))))

(defun ghost-companion--before-change (beg _end)
  "Note that the followed file of this buffer changes at BEG."
  ;; An error in a change hook empties the hook.
  (ignore-errors
    (when-let* ((entry (ghost-companion--entry)))
      (setf (ghost-companion--file-changed entry) t
            (ghost-companion--file-at entry) beg
            (ghost-companion--file-buffer entry) (current-buffer)))))

(defun ghost-companion--followed (file entry)
  "The origin of FILE now, while it is still of its ENTRY's workspace, else nil.
Nil for one that now leads elsewhere, as into another project or one
nested since, and one whose buffer `ghost-ask' now answers in another
conversation.  The KB is the one chosen now."
  (when-let* ((origin (ghost-companion--origin file))
              ((ghost-companion--same-root-p origin (ghost-companion--file-origin entry)))
              ((let ((buffer (get-file-buffer file)))
                 (or (not buffer)
                     (with-current-buffer buffer
                       (ignore-errors (ghost-companion--here-p)))))))
    origin))

(defun ghost-companion--write-changes ()
  "Write `change' entries for edited files and `output' entries for followed texts.
For each followed file in the order of its name, write a `change' entry
when it is not as its baseline, moving its baseline to the text written;
a file that resolves elsewhere now loses its baseline, to start again at
its next edit.  Then, for each followed text in the order it was
followed, write an `output' entry with the lines added after its
baseline."
  (unless ghost-companion--writing-changes
    (let ((ghost-companion--writing-changes t))
      (when-let* ((session ghost-companion--session))
        (ghost-companion--write-file-changes session)
        (ghost-companion--write-followed session)))))

(defun ghost-companion--write-file-changes (session)
  "Write a `change' entry for each followed file of SESSION that changed.
Each in the workspace of the file's baseline, with the KB chosen now; a
file that leads elsewhere now loses its baseline."
  (when-let* ((files (ghost-session-files session)))
    (let (followed)
      (maphash (lambda (file entry)
                 (when (ghost-companion--file-p entry)
                   (push (cons file entry) followed)))
               files)
      (pcase-dolist (`(,file . ,entry)
                     (sort followed (lambda (a b) (string< (car a) (car b)))))
        (when (eq session ghost-companion--session)
          (if-let* ((origin (ghost-companion--followed file entry)))
              (setf (ghost-companion--file-origin entry) origin)
            (remhash file files))
          (when (ghost-companion--file-p (gethash file files))
            ;; Closed or written elsewhere, maybe with edits the log showed
            ;; and nobody saved, or written by another program since:
            ;; compare what was saved.
            (when-let* ((buffer (ghost-companion--file-buffer entry))
                        ((not (and (buffer-live-p buffer)
                                   (equal (buffer-file-name buffer) file)))))
              (setf (ghost-companion--file-buffer entry) nil
                    (ghost-companion--file-changed entry) t))
            (let ((origin (ghost-companion--file-origin entry)))
              (when-let* (((ghost-companion--file-changed entry))
                          (text (let ((ghost-root (alist-get 'root origin)))
                                  (ghost-companion--visit
                                   file (lambda () (ghost-companion--change file entry))))))
                (ghost-companion--append
                 'change (file-name-directory (file-truename file)) text nil nil t
                 origin)))))))))

(defun ghost-companion--split-lines (text)
  "Lines of TEXT as a vector, ignoring one final newline."
  (if (string-empty-p text)
      []
    (vconcat (split-string (string-remove-suffix "\n" text) "\n"))))

(defun ghost-companion--added (old new)
  "Lines added after OLD in NEW, or nil when unchanged or OLD's end is gone.
Finds the longest suffix of OLD's lines that starts NEW in linear time,
letting OLD's last line match a line that extends it (as when a shell
prompt gains a command).  When OLD is empty, all of NEW is added.
Returns nil when nothing non-blank was added, or when OLD's end is not
found, as after a redraw, a clear or a resize."
  (unless (string= old new)
    (let* ((old-lines (ghost-companion--split-lines old))
           (new-lines (ghost-companion--split-lines new))
           (m (length old-lines))
           (n (length new-lines))
           (start nil))
      (cond
       ((= m 0) (setq start 0))
       ((> n 0)
        (let* ((limit (min m n))
               (pat-len (1- limit))
               (last (aref old-lines (1- m)))
               (first-non-empty 0)
               (pi (make-vector pat-len 0))
               (q 0))
          (while (and (< first-non-empty pat-len)
                      (string-empty-p (aref new-lines first-non-empty)))
            (cl-incf first-non-empty))
          ;; KMP prefix function over NEW[0 .. pat-len - 1].
          (let ((i 1)
                (len 0))
            (while (< i pat-len)
              (let ((line (aref new-lines i)))
                (while (and (> len 0) (not (string= (aref new-lines len) line)))
                  (setq len (aref pi (1- len))))
                (when (string= (aref new-lines len) line)
                  (cl-incf len))
                (aset pi i len))
              (cl-incf i)))
          ;; Match NEW[0 .. pat-len - 1] against OLD's suffix before LAST.
          (when (> pat-len 0)
            (let ((i (- m 1 pat-len))
                  (end (1- m)))
              (while (< i end)
                (let ((line (aref old-lines i)))
                  (while (and (> q 0)
                              (or (= q pat-len)
                                  (not (string= (aref new-lines q) line))))
                    (setq q (aref pi (1- q))))
                  (when (and (< q pat-len) (string= (aref new-lines q) line))
                    (cl-incf q)))
                (cl-incf i))))
          ;; Walk valid suffix lengths j = k - 1 from longest to 0.
          (let ((j q)
                (done nil))
            (while (not done)
              (let* ((k (1+ j))
                     (tail (aref new-lines j))
                     (exact (string= last tail))
                     ;; Extending the last line needs at least one whole line
                     ;; before it (or a 1-line baseline), so a resized screen
                     ;; starting with the prompt cannot leak pre-baseline lines.
                     (extended (and (not exact)
                                    (or (> k 1) (= m 1))
                                    (not (string-empty-p last))
                                    (string-prefix-p last tail))))
                (when (and (or exact extended)
                           (or (= k m)
                               (not (string-empty-p last))
                               (< first-non-empty j)))
                  (setq start (if exact k (1- k))
                        done t)))
              (unless done
                (if (> j 0)
                    (setq j (aref pi (1- j)))
                  (setq done t))))))))
      (when (and start (< start n))
        (let ((added (mapconcat #'identity (seq-subseq new-lines start) "\n")))
          (unless (string-blank-p added)
            added))))))

(defun ghost-companion--read-text (read)
  "Call READ, returning (ok . RESULT) or `error' when it signals."
  (condition-case err
      (cons 'ok (funcall read))
    (error
     (message "ghost: %S" err)
     'error)))

(defun ghost-companion--write-followed (session)
  "Write an `output' entry for each followed text of SESSION that grew.
In the order they were followed, each at the origin it was followed
at.  A reader returning nil ends the following, as does a directory that
resolves elsewhere now: never another origin's activity.  Where
the end of the baseline is no longer found in the text, nothing is
written and the baseline starts again from what was read."
  (when (eq session ghost-companion--session)
    (let ((table (ghost-session-followed session))
          items)
      (maphash (lambda (key item) (push (cons key item) items)) table)
      (pcase-dolist (`(,key . ,item)
                     (sort items (lambda (a b)
                                   (< (ghost-companion--follow-order (cdr a))
                                      (ghost-companion--follow-order (cdr b))))))
        (when (eq session ghost-companion--session)
          (let ((dir (ghost-companion--follow-dir item)))
            (if (not (ghost-companion--same-root-p (ghost-companion--origin dir)
                                                   (ghost-companion--follow-origin item)))
                (remhash key table)
              (pcase (ghost-companion--read-text (ghost-companion--follow-read item))
                ((guard (not (eq session ghost-companion--session))) nil)
                ('(ok . nil)
                 (remhash key table))
                (`(ok . ,(and (pred stringp) text))
                 (let* ((plain (substring-no-properties text))
                        (added (ghost-companion--added
                                (ghost-companion--follow-text item)
                                plain)))
                   (setf (ghost-companion--follow-text item) plain)
                   (when added
                     (ghost-companion--append
                      'output dir
                      (ghost-companion--cut-middle added ghost-companion--entry-limit)
                      nil nil t (ghost-companion--follow-origin item)))))))))))))

(defun ghost-companion--visit (file fn)
  "Call FN where the text of FILE is: its buffer, else a copy of the file.
The buffer may visit another file by now, or be gone: then what was
saved is what changed.  The copy is of the whole file, whatever its
length, for as long as the call: only its text tells whether it is as
its baseline.  FILE is one `ghost-companion--followed-p' looked at.
Return what FN does; nil for a file that is gone or cannot be read,
which is passed over."
  (let ((buffer (get-file-buffer file)))
    (cond
     (buffer (with-current-buffer buffer (funcall fn)))
     ((not (file-regular-p file)) nil)
     (t (with-temp-buffer
          (when (ignore-errors (insert-file-contents file))
            (set-buffer-modified-p nil)
            ;; For the path and the language of an excerpt.
            (let ((buffer-file-name file))
              (funcall fn))))))))

(defun ghost-companion--change (file entry)
  "The text of a `change' entry for FILE, of ENTRY and this buffer.
A diff from its baseline to its text, cut to
`ghost-companion--diff-limit' characters; else, without a copy of the
baseline or without `diff', the lines around the latest change.  It
says when the buffer has changes not yet saved.  The baseline moves to
the text told: a digest of it when there is no room for a copy.  Nil,
with nothing moved, when the text is as the baseline, as after an edit
taken back."
  (let* ((old (ghost-companion--file-text entry))
         (new (and (ghost-companion--room-p (buffer-size) entry)
                   (ghost-companion--text)))
         (digest (unless (and old new) (ghost-companion--digest)))
         (same (if old
                   (and new (string= old new))
                 (equal digest (ghost-companion--file-digest entry))))
         (diff (and old new (not same) (ghost-companion--diff old new)))
         (text
          (unless same
            (concat
             (ghost--where file)
             (when (buffer-modified-p) " (includes changes not yet saved)")
             (if diff
                 (concat ":\n\n"
                         (ghost-companion--block
                          (ghost-companion--cut diff ghost-companion--diff-limit)
                          "diff"))
               (format ".  No diff, as %s: the text around the latest change.\n\n%s"
                       (if (and old new) "`diff' did not run" "no copy of its text is kept")
                       (save-excursion
                         (save-restriction
                           (widen)
                           (goto-char (min (ghost-companion--file-at entry)
                                           (point-max)))
                           (ghost-companion--lines nil ghost-companion--diff-limit)))))))))
    (unless same
      (setf (ghost-companion--file-text entry) new
            (ghost-companion--file-digest entry) (and (not new) digest)))
    (setf (ghost-companion--file-changed entry) nil)
    text))

(defun ghost-companion--diff (old new)
  "The unified diff from the text OLD to NEW, without its header.
Nil when `diff' cannot make one."
  (let ((default-directory temporary-file-directory)
        (coding-system-for-read 'utf-8-emacs-unix)
        (coding-system-for-write 'utf-8-emacs-unix)
        (from (make-temp-file "ghost-old"))
        (to (make-temp-file "ghost-new")))
    (unwind-protect
        (with-temp-buffer
          (write-region old nil from nil 'silent)
          (write-region new nil to nil 'silent)
          ;; As text, whatever is in it.
          (when (eql 1 (ignore-errors (call-process "diff" nil t nil "-a" "-U3" from to)))
            (goto-char (point-min))
            ;; Two lines that name the temporary files.
            (forward-line 2)
            (when (looking-at-p "@@ ")
              (buffer-substring (point) (point-max)))))
      (delete-file from)
      (delete-file to))))

(defun ghost-companion--cut (text limit)
  "TEXT, or its first LIMIT characters, and what is left out.
The cut is at the end of a line, unless that drops most of them: then a
long line is cut itself, which may be all there is to a change."
  (if (<= (length text) limit)
      text
    (let* ((limit (min limit (length text)))
           (newline (cl-position ?\n text :end limit :from-end t))
           (lines (and newline (> newline (/ limit 2))))
           (end (if lines (1+ newline) limit)))
      (format "%s%s[Omitted: %d more characters.]"
              (substring text 0 end) (if lines "" "\n") (- (length text) end)))))

(defun ghost-companion--block (text &optional lang)
  "TEXT in a code fence that nothing in it closes, as LANG."
  (let ((fence (ghost--fence text)))
    (format "%s%s\n%s\n%s\n" fence (or lang "") (string-trim-right text "\n") fence)))

;;;; When to send

(defun ghost-companion--now ()
  "The time, in seconds."
  (float-time))

(defun ghost-companion--idle ()
  "Seconds since the user's last input in Emacs."
  (float-time (or (current-idle-time) 0)))

(defun ghost-companion--busy-p ()
  "Non-nil while an ask from Emacs is out or the ghost is busy."
  (or (> ghost--asks 0) (alist-get 'busy ghost--status)))

(defun ghost-companion--out-p ()
  "Non-nil while a batch is in flight, or waits to be sent again."
  (or (process-live-p ghost-companion--process) ghost-companion--again))

(defun ghost-companion--asking-p ()
  "Non-nil when an unsent log entry asks for a look, at any origin."
  (when-let* ((session ghost-companion--session))
    (catch 'asking
      (maphash (lambda (key seq)
                 (when (> seq (ghost-companion--settled session key))
                   (throw 'asking t)))
               (ghost-session-asks session))
      nil)))

(defun ghost-companion--oldest-ask (session)
  "The oldest entry of SESSION's log that asks for a look not taken yet."
  (seq-find (lambda (entry)
              (and (ghost-log-entry-look entry)
                   (> (ghost-log-entry-seq entry)
                      (ghost-companion--settled
                       session (ghost-companion--key (ghost-log-entry-origin entry))))))
            (ghost-session-log session)))

(defun ghost-companion--wait ()
  "Seconds until a batch may be sent; 0 when it may go now.
A retry waits for its retry time and a pause in Emacs.  A new batch
waits for both quiet clocks (nothing written to the log and no input in
Emacs for `ghost-companion-quiet-period' seconds) and for
`ghost-companion-look-interval' seconds since the last batch was sent.
An ask goes first: while the ghost is busy, look again a quiet period
later."
  (let ((now (ghost-companion--now))
        (session ghost-companion--session))
    (max 0
         (if ghost-companion--again
             (- (cdr ghost-companion--again) now)
           (max (if-let* ((written (and session (ghost-session-last-written session))))
                    (- (+ written ghost-companion-quiet-period) now)
                  0)
                (if-let* ((sent (and session (ghost-session-last-sent session))))
                    (- (+ sent ghost-companion-look-interval) now)
                  0)))
         (- ghost-companion-quiet-period (ghost-companion--idle))
         (if (ghost-companion--busy-p) (max 1 ghost-companion-quiet-period) 0))))

(defun ghost-companion--due-p ()
  "Non-nil when there is a batch to send, and none in flight."
  (and ghost-companion--session
       (or ghost-companion--again (ghost-companion--asking-p))
       (not (process-live-p ghost-companion--process))))

(defun ghost-companion--schedule ()
  "Set the timer for when a batch may be sent, if there is one to send.
Not while one is in flight: its end sets the timer for the next."
  (when ghost-companion--timer (cancel-timer ghost-companion--timer))
  (setq ghost-companion--timer
        (and (ghost-companion--due-p)
             (run-at-time (ghost-companion--wait) nil #'ghost-companion--tick))))

(defun ghost-companion--tick ()
  "Send the batch that may go now, else wait on."
  (setq ghost-companion--timer nil)
  (cond ((not (and (ghost-companion--due-p) (<= (ghost-companion--wait) 0)))
         (ghost-companion--schedule))
        (ghost-companion--again
         (let ((batch (car ghost-companion--again)))
           (setq ghost-companion--again nil)
           ;; Without the CLI it is dropped, and newer entries may still go.
           (unless (ghost-companion--observe batch)
             (ghost-companion--mark-failed batch)
             (ghost-companion--schedule))))
        (t (ghost-companion--flush))))

;;;; Sending

;;;###autoload
(defun ghost-companion-look ()
  "Invite the summoned ghost to look at the region, else around point.
The excerpt is written to the activity log as a `look' entry and sent
now, with the earlier entries not sent yet at the origin of this file,
its workspace and KB, as `*ghost-activity*' shows them: the ghost may
remark on it in `*ghost*', or stay silent.  Any local file of the
summoned home and agent will do."
  (interactive)
  (unless ghost-companion-mode
    (user-error "Summon the ghost first with `ghost-companion-mode'"))
  (unless (ghost-companion--local-file-p)
    (user-error "The ghost looks only at local files"))
  (let ((origin (ghost-companion--origin (buffer-file-name))))
    (unless origin
      (user-error "Ghost cannot say where %s belongs" (buffer-file-name)))
    ;; So that "Why?" can follow a remark.
    (unless (ghost-companion--here-p)
      (user-error "Ghost answers this buffer in another conversation; summon it here"))
    (when (ghost-companion--out-p)
      (user-error "The ghost is still looking"))
    (if (ghost-companion--busy-p)
        (ghost-companion--busy)
      (let* ((excerpt (let ((ghost-root (alist-get 'root origin)))
                        (ghost-companion--excerpt)))
             (file (file-truename (buffer-file-name)))
             (file-dir (file-name-directory file))
             (dir (ghost--local-dir file-dir)))
        (deactivate-mark)
        (unless ghost-companion--session
          (user-error "The ghost companion was dismissed; nothing was sent"))
        (unless (ghost-companion--append 'look file-dir excerpt t t t origin)
          (user-error "Ghost cannot say where %s belongs" file))
        (ghost-companion--flush origin dir file)))))

(defun ghost-companion--excerpt ()
  "Where the look was invited, and the region or the lines around point."
  (concat "The user invited a look in Emacs.  " (ghost-context) "\n\n"
          (when (buffer-modified-p)
            "The excerpt is the buffer's text, with changes not yet saved.\n\n")
          (ghost-companion--lines (use-region-p))))

(defun ghost-companion--lines (region &optional limit)
  "The region when REGION, else the lines around point, under their file.
At most LIMIT characters of them, `ghost-companion--limit' by default,
with a note of what is left out: the end of a region, or what lies
farthest from point."
  (let* ((limit (or limit ghost-companion--limit))
         (beg (if region
                  (region-beginning)
                (save-excursion (forward-line (- ghost-companion--around)) (point))))
         (end (if region
                  (region-end)
                (save-excursion (forward-line ghost-companion--around)
                                (line-end-position))))
         (cut (> (- end beg) limit)))
    (when cut
      (if region
          (setq end (save-excursion
                      (goto-char (+ beg limit))
                      (if (> (line-beginning-position) beg) (line-beginning-position) (point))))
        ;; Half before point and half after, at whole lines where that
        ;; keeps the line of point.
        (let ((from (max beg (- (point) (/ limit 2))))
              (to (min end (+ (point) (/ limit 2))))
              (bol (pos-bol))
              (eol (pos-eol)))
          (setq beg (save-excursion
                      (goto-char from)
                      (if (or (bolp) (> (pos-bol 2) bol)) from (pos-bol 2)))
                end (save-excursion
                      (goto-char to)
                      (if (or (eolp) (< (pos-eol 0) eol)) to (pos-eol 0)))))))
    (concat (cdr (ghost--region-context beg end))
            (when cut
              (if region
                  (format "\n[Omitted: the rest of the region, after line %d.]\n"
                          (line-number-at-pos (1- end) t))
                (format "\n[Omitted: what lies beyond these %d characters around point.]\n"
                        limit))))))

(defun ghost-companion--flush (&optional look dir file)
  "Send the unsent log entries of one origin as one batch.
With LOOK, a manual look's origin, send those of LOOK from DIR, about
FILE.  Otherwise the changed files get their entries first, and the
origin is that of the oldest entry that asks for a look, sent from that
entry's directory; an origin whose asking entries all changed identity
since is passed over until a new one asks."
  (unless ghost-companion--session
    (user-error "The ghost companion was dismissed; nothing was sent"))
  (when ghost-companion--timer (cancel-timer ghost-companion--timer))
  (setq ghost-companion--timer nil)
  (if look
      (ghost-companion--batch ghost-companion--session look dir file t)
    (ghost-companion--write-changes)
    (let ((session ghost-companion--session) (done nil) ask)
      (while (and (not done) (eq session ghost-companion--session)
                  (setq ask (ghost-companion--oldest-ask session)))
        (setq done (ghost-companion--batch
                    session (ghost-log-entry-origin ask)
                    (ghost--local-dir (file-name-as-directory (ghost-log-entry-dir ask)))
                    nil nil))))))

(defun ghost-companion--batch (session origin dir file look)
  "Send SESSION's unsent entries at ORIGIN from DIR, about FILE; non-nil if sent.
A manual LOOK goes whatever its entries; an automatic batch only while
one still of ORIGIN asks for a look, else its asks are taken as failed."
  (when-let* ((found (ghost-companion--unsent session origin)))
    (pcase-let* ((`(,unsent ,upto ,dropped) found)
                 (key (ghost-companion--key origin))
                 (after (ghost-companion--settled session key)))
      (cond
       ((and (not look)
             (not (cl-some (lambda (entry)
                             (and (> (ghost-log-entry-seq entry) after)
                                  (ghost-log-entry-look entry)))
                           unsent)))
        (puthash key (max (gethash key (ghost-session-failed session) 0) upto)
                 (ghost-session-failed session))
        nil)
       (unsent
        (ghost-companion--send
         (list :id (secure-hash 'md5 (format "%s %s %s" (current-time) (emacs-pid) (random)))
               :text (ghost-companion--fit
                      (ghost-companion--log-batch unsent dropped
                                                  ghost-companion--batch-limit))
               :dir (or dir (alist-get 'root origin))
               :file file
               :origin origin
               :session session
               :look (and look t)
               :upto upto
               :retried nil))
        t)))))

(defun ghost-companion--fit (text)
  "TEXT, or as much of it as `ghost observe' takes, and a note of the cut.
A character beyond the BMP counts twice there."
  (let ((wide (lambda (char) (> char #xFFFF))))
    (if (<= (+ (length text) (cl-count-if wide text)) ghost-companion--batch-limit)
        text
      (let* ((note "\n[Omitted: the rest, more than one observation holds.]\n")
             (room (- ghost-companion--batch-limit (length note)))
             (end 0))
        (while (>= (cl-decf room (if (funcall wide (aref text end)) 2 1)) 0)
          (cl-incf end))
        (concat (substring text 0 end) note)))))

(defun ghost-companion--send (batch)
  "Send BATCH, with a watch to bring the remark.
The remark is an ordinary answer: one the watch brings live while
`*ghost*' is hidden is marked unseen; one already written when a watch
it started connects is in its snapshot, unmarked, as any answer there."
  (if (condition-case err
          (progn (ghost--ensure-watch) t)
        (file-error (ghost-companion--unavailable err) nil))
      ;; Hooks ran since the batch was made, of `ghost-context', the mark
      ;; and a new `*ghost*'; one may have dismissed the companion or
      ;; switched the selection.
      (if (eq (plist-get batch :session) ghost-companion--session)
          (unless (ghost-companion--observe batch)
            (ghost-companion--mark-failed batch))
        (when (plist-get batch :look)
          (user-error "The ghost companion was dismissed; nothing was sent")))
    (ghost-companion--mark-failed batch)))

(defun ghost-companion--observe (batch)
  "Send BATCH with `ghost observe', under its ID, from its origin.
The workspace and KB of its origin, and its directory, go with it, also
when it is sent again: under that ID, the ghost still observes it once.
Return the process, or nil when the CLI could not run."
  (let* ((default-directory (plist-get batch :dir))
	 (process-environment (ghost--environment (plist-get batch :origin)))
         (proc (condition-case err
                   (make-process
                    :name "ghost-observe"
                    :command `(,ghost-program "observe" "--json"
                                              ;; A look is invited in Emacs, about its file.
                                              ,@(and (plist-get batch :look) '("--from=Emacs"))
                                              ,@(and (plist-get batch :file)
                                                     (list (concat "--file=" (plist-get batch :file))))
                                              "--id" ,(plist-get batch :id))
                    :connection-type 'pipe
                    :coding 'utf-8
                    :noquery t
                    :filter (lambda (proc chunk)
                              (ghost--lines proc chunk
                                            (lambda (line) (ghost-companion--line proc line))))
                    :sentinel #'ghost-companion--ended)
                 (file-error (ghost-companion--unavailable err) nil))))
    (when proc
      (process-put proc 'ghost-companion batch)
      (setq ghost-companion--process proc)
      (setf (ghost-session-last-sent (plist-get batch :session))
            (ghost-companion--now))
      (process-send-string proc (plist-get batch :text))
      (process-send-eof proc)
      ;; Keep a hidden watch for the remark until the ghost says it is
      ;; busy, which keeps it from then on.
      (ghost--arm-idle))
    proc))

(defun ghost-companion--unavailable (err)
  "Say the ghost CLI could not run, as ERR says."
  (message "ghost: cannot look: %s is unavailable (%s)"
           ghost-program (error-message-string err)))

(defun ghost-companion--line (proc line)
  "Keep the outcome in LINE of the observe PROC, or its last line on stderr."
  (if (string-prefix-p "{" line)
      (process-put proc 'ghost-reply (ghost--parse line))
    (process-put proc 'ghost-stderr (string-remove-prefix "ghost: " line))))

(defun ghost-companion--ended (proc _event)
  "Take the outcome of the batch PROC sent, unless it was forgotten since.
Then the activity that came meanwhile may go."
  (unless (process-live-p proc)
    (when (eq proc ghost-companion--process)
      (setq ghost-companion--process nil))
    (let ((batch (process-get proc 'ghost-companion)))
      (when (eq (plist-get batch :session) ghost-companion--session)
	(ghost-companion--settle batch (process-get proc 'ghost-reply)
				 (process-exit-status proc) (process-get proc 'ghost-stderr))))
    (when ghost-companion--session (ghost-companion--schedule))))

(defun ghost-companion--mark-failed (batch)
  "Remember that BATCH failed, so its entries wait for a new ask or look.
At its origin alone: others are not held up."
  (when-let* ((session ghost-companion--session)
              (upto (and (eq (plist-get batch :session) session)
                         (plist-get batch :upto)))
              (failed (ghost-session-failed session))
              (key (ghost-companion--key (plist-get batch :origin))))
    (puthash key (max (gethash key failed 0) upto) failed)))

(defun ghost-companion--delivered (batch)
  "Take BATCH's entries as delivered, through its last, at its origin alone.
The entries the log dropped before they went are told by now."
  (let* ((session ghost-companion--session)
         (upto (plist-get batch :upto))
         (key (ghost-companion--key (plist-get batch :origin)))
         (positions (ghost-session-positions session))
         (lost (ghost-session-lost session)))
    (puthash key (max (gethash key positions 0) upto) positions)
    (if-let* ((left (seq-filter (lambda (seq) (> seq upto)) (gethash key lost))))
        (puthash key left lost)
      (remhash key lost))))

(defun ghost-companion--settle (batch reply exit stderr)
  "Take the outcome of BATCH, as its REPLY, EXIT status and STDERR tell."
  (let ((look (plist-get batch :look)))
    (let-alist reply
      (pcase (and (equal .type "observed") .status)
        ((or "remark" "silent")
         (ghost-companion--delivered batch)
         (when (and look (equal .status "silent"))
           (message "ghost: looked, nothing to say")))
        ("busy"
         (when look
           (message "ghost: busy; queued to send when it is idle")))
        ("failed"
         (ghost-companion--mark-failed batch)
         (message "ghost: the look failed: %s: %s" .failure.kind .failure.message))
        ((guard (eql exit 2))
         (ghost-companion--mark-failed batch)
         (message "ghost: %s"
                  (if .message
                      (format "the look failed: %s" .message)
                    (format "%s cannot observe; upgrade the ghost CLI" ghost-program))))
        ((guard (not (plist-get batch :retried)))
         (setq ghost-companion--again
               (cons (plist-put batch :retried t)
                     (+ (ghost-companion--now) ghost-companion--retry-delay))))
        (_
         (ghost-companion--mark-failed batch)
         (message "ghost: the look failed: %s"
		  (or .message stderr "no answer")))))))

(defun ghost-companion--busy ()
  "Say the ghost was busy, so nothing was sent."
  (message "ghost: busy, nothing was sent; look again when it is idle"))

(provide 'ghost-companion)
;;; ghost-companion.el ends here
