;;; ghost-companion.el --- Summon the ghost to look at a project -*- lexical-binding: t; -*-

;; Package-Requires: ((emacs "29.1"))
;; Keywords: tools

;;; Commentary:

;; An optional companion to ghost.el, in the conversation `*ghost*' shows.
;; Load it beside ghost.el, from the same directory on `load-path':
;;
;;   (require 'ghost-companion)
;;
;;   `ghost-companion-mode'  summon the companion to the project of this
;;                           buffer, in the selected conversation; again
;;                           to dismiss it.  Summoning calls no model, and
;;                           keeps a watch of the conversation running.
;;   `ghost-companion-look'  invite it to look now at the region, else at
;;                           the lines around point, unsaved text and all,
;;                           with any unsent activity log entries, pending
;;                           activity and file changes.
;;   `ghost-companion-log'   append an entry to the activity log in memory
;;                           for the current summon, shown in
;;                           `*ghost-activity*' and optionally appended as
;;                           JSON lines to `ghost-companion-log-file'.
;;
;; The activity log is a list of immutable entries kept in memory for one
;; summon and shown in `*ghost-activity*' (read-only, no undo; killing it
;; loses nothing, as it is made again from the list).  Entries over 4,000
;; characters are cut in the middle, and the log keeps at most 1,000,000
;; characters, dropping the oldest entries from both list and buffer.
;; With `ghost-companion-log-file' set, each entry is also appended there
;; as one line of JSON; the file is off by default and never read back,
;; truncated or rotated.  `ghost-companion-look' writes its excerpt as a
;; `look' entry and sends entries after the companion's position as the
;; buffer shows them.
;;
;; A look is a `ghost observe' of the excerpt: activity, not a question.
;; The ghost may make a remark, which `*ghost*' shows as an ordinary answer
;; when it arrives, without opening or selecting it, or stay silent.  Ask it
;; "Why?" with `ghost-ask' as after any answer.  Only a local file of the
;; summoned project, which `ghost-ask' would answer in the same
;; conversation, is looked at.  A switch of agent, workspace or KB dismisses the
;; companion; a look already sent stays with the conversation it was sent
;; to.  See packages/ghost/COMPANION.md.
;;
;; While it is summoned, the sources in `ghost-companion-sources' report
;; activity in the project, which goes to the ghost in batches: what the
;; sources said, and the net change to each file edited since the ghost
;; last saw it.  A source listed as `observe' may cause a batch; one listed
;; as `context' only adds to it.  Out of the box a build that finishes may
;; cause one, a job of `compile' in the project, and edits are context:
;; an edit or a save alone sends nothing.  A build is told with its
;; command, how it ended and its output, and with the files as they were
;; saved when it started.  A batch waits
;; `ghost-companion-observation-window' seconds from its first activity,
;; and for `ghost-companion-quiet-period' seconds without input.
;;
;; A source of your own is a function that takes a callback, subscribes
;; to something, and returns a function that unsubscribes.  This one
;; reports each command that ends in Eshell, with its exit status:
;;
;;   (defvar-local my-eshell-command nil)
;;
;;   (defun my-eshell-source (emit)
;;     (let ((keep (lambda ()
;;                   (setq my-eshell-command
;;                         (cons default-directory
;;                               (string-trim (buffer-substring-no-properties
;;                                             eshell-last-input-start
;;                                             eshell-last-input-end))))))
;;           (report (lambda ()
;;                     (when my-eshell-command
;;                       (funcall emit (car my-eshell-command)
;;                                (format "$ %s\nexit status %d"
;;                                        (cdr my-eshell-command)
;;                                        eshell-last-command-status))
;;                       (setq my-eshell-command nil)))))
;;       (add-hook 'eshell-pre-command-hook keep)
;;       (add-hook 'eshell-post-command-hook report)
;;       (lambda ()
;;         (remove-hook 'eshell-pre-command-hook keep)
;;         (remove-hook 'eshell-post-command-hook report))))
;;
;;   (ghost-companion-register-source 'eshell-command #'my-eshell-source)
;;   (setf (alist-get 'eshell-command ghost-companion-sources) 'observe)

;;; Code:

(require 'cl-lib)
(require 'ghost)
(require 'ghost-companion-build)

(defcustom ghost-companion-sources '((buffer-edit . context)
                                     (compilation-finished . observe))
  "The sources that report activity while the ghost is summoned.
An alist of (NAME . MODE).  With MODE `observe', what the source reports
may be sent: the pending activity goes as one batch once
`ghost-companion-observation-window' and `ghost-companion-quiet-period'
allow.  With MODE `context', it starts the window and adds to a batch,
and never causes one.  A source left out is off: it is not started, and
what it reports is ignored.

Built in are `buffer-edit', edits to the files of the project,
`file-saved', saves of them, and `compilation-finished', the builds that
end in it; `ghost-companion-register-source' adds others.  An edit or a
save says nothing itself: every batch has the net change to the files
edited, whichever source caused it.  A build is a job of `compile', one
in `compilation-mode' itself, not grep or another mode made from it, nor
one started in Comint: its
command, how it ended and its output, tied to the files as they were
saved when it started.  A source added here starts at the next summon;
one taken off stops then."
  :type '(alist :key-type symbol
                :value-type (choice (const context) (const observe)))
  :group 'ghost)

(defcustom ghost-companion-observation-window 10
  "Seconds a batch collects activity, from the first, before it may be sent."
  :type 'number
  :group 'ghost)

(defcustom ghost-companion-quiet-period 3
  "Seconds without input in Emacs before a batch may be sent.
It runs beside `ghost-companion-observation-window', not after it."
  :type 'number
  :group 'ghost)

(defcustom ghost-companion-log-file nil
  "File to append each activity log entry to as one line of JSON, or nil.
Off by default, as entries hold source and command output.  A relative
name is resolved against the summoned project root.  The companion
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
  "Characters of a batch each of its parts holds at most.
The parts are the excerpt of a look, the events and the changes; what
is over is omitted, and said to be.")

(defconst ghost-companion--batch-limit 65536
  "Characters `ghost observe' takes, counted as JavaScript counts them.")

(defconst ghost-companion--event-limit 4000
  "Characters of one event that are kept; the rest is omitted.")

(defconst ghost-companion--event-count 20
  "Pending events that are kept; older ones are omitted.")

(defconst ghost-companion--summary-limit 400
  "Characters kept of the output of a failed build that was run again.")

(defconst ghost-companion--otherwise-limit 5
  "Files a build names as saved otherwise than the batch has them.")

(defconst ghost-companion--baseline-limit 200000
  "Characters of a file a baseline holds at most; a longer file has none.")

(defconst ghost-companion--baselines-limit 4000000
  "Characters the baselines of a session hold together at most.")

(defconst ghost-companion--retry-delay 5
  "Seconds before a batch that may or may not have arrived is sent again.")

(defvar ghost-companion--starters nil
  "The registered sources, as (NAME . STARTER).")

(defvar ghost-companion--running nil
  "The started sources, each (NAME STOP), STOP what its starter returned.
A source reports only while its own list is here: not after it was
stopped, nor after another summon started it anew.")

(cl-defstruct (ghost-session (:copier nil))
  selection id since (files (make-hash-table :test #'equal))
  log log-tail (seq 0) (position 0) (log-size 0))

(cl-defstruct (ghost-log-entry (:copier nil))
  "An immutable entry of the companion's activity log.
SEQ is its sequence number, TIME when it was written (seconds since the
epoch), KIND a symbol such as `change', `command' or `look', DIR its
directory, PLACE how the ghost names DIR, TEXT what the ghost reads of
it, and LOOK non-nil when it asks for a look."
  seq time kind dir place text look)

(defvar ghost-companion--session nil)

(defun ghost-companion--selection ()
  (and ghost-companion--session (ghost-session-selection ghost-companion--session)))

(cl-defstruct (ghost-pending (:copier nil))
  events (omitted 0) start eligible origin)

(defvar ghost-companion--pending (make-ghost-pending))

(cl-defstruct (ghost-event (:copier nil))
  name origin text (count 1) digest saved command failed head rest)

(defvar ghost-companion--timer nil
  "The timer that sends the pending activity when it may go, or nil.")

(defvar ghost-companion--process nil
  "The `ghost observe' process of the batch in flight, or nil.")

(defvar ghost-companion--again nil
  "A batch to send again as (BATCH . TIME), not before TIME, or nil.
It ended without an outcome, so it may or may not have arrived.")

(cl-defstruct (ghost-companion--file (:constructor ghost-companion--file-create)
                                     (:copier nil))
  "A followed file.
TEXT is its baseline, the text the ghost last saw, or the text before
the first change; nil when there is no room for a copy, and DIGEST tells
it then, to know an edit taken back.  SINCE says which text it is.
CHANGED is where it last changed since the baseline, or nil.  TICK
counts its changes, to tell whether one came while a batch was out.
BUFFER is where it was last seen: when that no longer visits it, what
the ghost saw of it may never have been saved.  ORIGINAL is when the
file was last written, while the baseline is still what was written
then: what a build that started since found.  BUILT is (DIGEST . TEXT)
of the file as saved when a build last started, TEXT nil without room
for a copy."
  text since changed (tick 0) buffer digest original built)

;;;###autoload
(define-minor-mode ghost-companion-mode
  "Summon the ghost to the project of the current buffer, or dismiss it.
It stays with the selection `*ghost*' shows, its agent, workspace and
KB; switching to another dismisses it.  Summoning calls no model:
`ghost-companion-look' invites a look, and the sources listed as
`observe' in `ghost-companion-sources' send what they report."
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
          (message "Ghost companion: %s" (ghost--selection-label)))
      (error (setq ghost-companion-mode nil)
             (ghost-companion--end)
             (signal (car err) (cdr err))))))

(defun ghost-companion--begin ()
  "Follow the project of `ghost--selection', and start its sources.
The watch runs for as long, hidden or not: it tells of a reset of the
session when it happens, before a batch of what came before it goes."
  (ghost-companion--forget "summon")
  (add-hook 'ghost-selection-change-hook #'ghost-companion--selection-changed)
  (add-hook 'ghost-snapshot-functions #'ghost-companion--snapshot)
  (add-hook 'ghost-keep-watch-functions #'ghost-companion--summoned-p)
  (add-hook 'before-change-functions #'ghost-companion--before-change)
  (ghost-companion--watch)
  (ghost-companion--start-sources))

(defun ghost-companion--end ()
  "Stop the sources, and drop what the companion collected.
A batch in flight stays with the conversation it was sent to."
  (remove-hook 'ghost-selection-change-hook #'ghost-companion--selection-changed)
  (remove-hook 'ghost-snapshot-functions #'ghost-companion--snapshot)
  (remove-hook 'ghost-keep-watch-functions #'ghost-companion--summoned-p)
  (remove-hook 'before-change-functions #'ghost-companion--before-change)
  (setq ghost-companion--process nil)
  (ghost-companion--forget nil)
  (ghost-companion--stop-sources nil))

(defun ghost-companion--forget (since &optional keep-log)
  (let ((old ghost-companion--session))
    (when ghost-companion--timer (cancel-timer ghost-companion--timer))
    (setq ghost-companion--timer nil ghost-companion--again nil
          ghost-companion--pending (make-ghost-pending)
          ghost-companion--session
          (when since
            (if (and keep-log old)
                (make-ghost-session :selection ghost--selection :id ghost--session-id :since since
                                    :log (ghost-session-log old)
                                    :log-tail (ghost-session-log-tail old)
                                    :seq (ghost-session-seq old)
                                    :position (ghost-session-seq old)
                                    :log-size (ghost-session-log-size old))
              (make-ghost-session :selection ghost--selection :id ghost--session-id :since since))))
    (when old
      (clrhash (ghost-session-files old))
      (setf (ghost-session-log old) nil
            (ghost-session-log-tail old) nil
            (ghost-session-log-size old) 0))
    (unless keep-log
      (when-let* ((buffer (get-buffer ghost-companion--activity-buffer)))
        (with-current-buffer buffer
          (when (derived-mode-p 'ghost-activity-mode)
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
  "Dismiss the companion when `*ghost*' shows another selection than its own."
  (unless (equal ghost--selection (ghost-companion--selection))
    (ghost-companion-mode -1)
    (message "Ghost companion dismissed: Ghost switched to %s"
             (ghost--selection-label))))

(defun ghost-companion--snapshot (_transcript)
  (when-let* ((session ghost-companion--session)
	      (id ghost--session-id))
    (if (and (ghost-session-id session) (not (equal id (ghost-session-id session))))
	(ghost-companion--forget "the session was reset" t)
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
  "ENTRY as it shows in `*ghost-activity*' and in a batch."
  (format "[%s] %s %s\n%s\n"
          (format-time-string "%H:%M:%S" (ghost-log-entry-time entry))
          (ghost-log-entry-kind entry)
          (ghost-log-entry-place entry)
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
  "Return `*ghost-activity*', making or rebuilding it from the log when needed.
An unrelated buffer holding that name with text or a visited file is
renamed uniquely rather than erased."
  (let ((buffer (get-buffer ghost-companion--activity-buffer)))
    (if (and buffer (with-current-buffer buffer (derived-mode-p 'ghost-activity-mode)))
        buffer
      (when buffer
        (with-current-buffer buffer
          (when (or buffer-file-name
                    (save-restriction (widen) (> (buffer-size) 0)))
            (rename-uniquely)
            (setq buffer nil))))
      (with-current-buffer (or buffer (get-buffer-create ghost-companion--activity-buffer))
        (ghost-activity-mode)
        (widen)
        (let ((inhibit-read-only t))
          (erase-buffer)
          (when-let* ((session ghost-companion--session))
            (dolist (entry (ghost-session-log session))
              (ghost-companion--insert-entry entry))))
        (goto-char (point-max))
        (current-buffer)))))

(defun ghost-companion--update-buffer (session entry trimmed)
  "Show ENTRY in `*ghost-activity*' for SESSION; trim oldest when TRIMMED."
  (let ((buffer (get-buffer ghost-companion--activity-buffer)))
    (if (and buffer (with-current-buffer buffer (derived-mode-p 'ghost-activity-mode)))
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
                    (let* ((first (car (ghost-session-log session)))
                           (pos (and first
                                     (text-property-any (point-min) (point-max)
                                                        'ghost-activity-seq
                                                        (ghost-log-entry-seq first)))))
                      (if pos
                          (delete-region (point-min) pos)
                        (erase-buffer)
                        (dolist (item (ghost-session-log session))
                          (ghost-companion--insert-entry item))))))
                (when at-end (goto-char (point-max)))
                (dolist (window followers)
                  (set-window-point window (point-max)))))))
      (ghost-companion--activity-buffer))))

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

(defun ghost-companion--append (kind dir text &optional look)
  "Append an already-bounded entry of KIND at DIR with TEXT to the activity log.
Drops entries outside the summoned project or in a nested project.
Return the appended entry, or nil when dropped."
  (when-let* ((session ghost-companion--session)
              (expanded (and (stringp dir) (expand-file-name dir))))
    (when (ghost-companion--within-p expanded)
      (let* ((root (alist-get 'root (ghost-session-selection session)))
             (norm (directory-file-name expanded))
             (place (let ((ghost-root root)) (ghost--where norm)))
             (seq (cl-incf (ghost-session-seq session)))
             (entry (make-ghost-log-entry
                     :seq seq
                     :time (ghost-companion--now)
                     :kind kind
                     :dir norm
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
        (setf (ghost-session-log-tail session) cell)
        (while (and (cdr (ghost-session-log session))
                    (> (ghost-session-log-size session) ghost-companion--log-limit))
          (let* ((old (pop (ghost-session-log session)))
                 (old-len (length (ghost-companion--format-entry old))))
            (cl-decf (ghost-session-log-size session) (1+ old-len))
            (setq trimmed t)))
        (ghost-companion--update-buffer session entry trimmed)
        (ghost-companion--write-log-file entry root)
        entry))))

(defun ghost-companion-log (kind dir text &optional look)
  "Append an entry of KIND at DIR with TEXT to the companion's activity log.
KIND is a symbol such as `change', `command' or `look'.  DIR is the
directory where it happened, relative to `default-directory' when not
absolute; an entry from outside the summoned project or from a project
nested in it is dropped.  TEXT is what the ghost reads of it; text over
4,000 characters is cut in the middle, keeping head and tail with a
count of what is left out.  With non-nil LOOK, the entry asks for a
look.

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
     (and look t)))
  nil)

(defun ghost-companion--js-length (text)
  "Length of TEXT as JavaScript counts it (UTF-16 code units)."
  (+ (length text) (cl-count-if (lambda (char) (> char #xFFFF)) text)))

(defun ghost-companion--log-batch (session room)
  "Unsent log entries of SESSION fitting in ROOM JS chars, as (TEXT . UPTO).
Entries whose directory is no longer within the summoned project are
excluded when assembling the batch.  Returns nil when none remain."
  (let* ((pos (ghost-session-position session))
         (after (seq-filter (lambda (entry) (> (ghost-log-entry-seq entry) pos))
                            (ghost-session-log session))))
    (when after
      (let* ((upto (ghost-log-entry-seq (car (last after))))
             (dropped (max 0 (- (ghost-log-entry-seq (car after)) (1+ pos))))
             (unsent (let ((cache (make-hash-table :test #'equal)))
                       (seq-filter (lambda (entry)
                                     (let* ((dir (ghost-log-entry-dir entry))
                                            (hit (gethash dir cache 'miss)))
                                       (if (eq hit 'miss)
                                           (puthash dir (and (ghost-companion--within-p dir) t) cache)
                                         hit)))
                                   after))))
        (when unsent
          (let* ((rendered (mapcar #'ghost-companion--format-entry unsent))
                 (n (length rendered))
                 (note (lambda (count)
                         (format "[Omitted: %d earlier %s.]\n\n"
                                 count (if (= count 1) "entry" "entries"))))
                 (all-len (+ (cl-loop for item in rendered
                                      sum (ghost-companion--js-length item))
                             (max 0 (1- n)))))
            (if (and (= dropped 0) (<= all-len room))
                (cons (string-join rendered "\n") upto)
              (let ((rev (reverse rendered))
                    (kept nil)
                    (kept-count 0)
                    (kept-len 0)
                    (done nil))
                (while (and rev (not done))
                  (let* ((item (car rev))
                         (item-len (ghost-companion--js-length item))
                         (sep (if (> kept-count 0) 1 0))
                         (new-omitted (+ dropped (- n (1+ kept-count))))
                         (note-len (if (> new-omitted 0)
                                       (length (funcall note new-omitted))
                                     0))
                         (total (+ note-len kept-len sep item-len)))
                    (if (<= total room)
                        (progn
                          (push item kept)
                          (cl-incf kept-len (+ sep item-len))
                          (cl-incf kept-count)
                          (pop rev))
                      (setq done t))))
                ;; Keep at least the newest entry when room is tight;
                ;; `ghost-companion--fit' enforces the hard CLI cap.
                (unless kept
                  (push (car (last rendered)) kept)
                  (setq kept-count 1))
                (let ((omitted (+ dropped (- n kept-count))))
                  (cons (concat (when (> omitted 0) (funcall note omitted))
                                (string-join kept "\n"))
                        upto))))))))))

;;;; Sources

(defun ghost-companion-register-source (name starter)
  "Register STARTER as the source NAME, a symbol.
Registering starts nothing: list NAME in `ghost-companion-sources' and
summon the ghost.  STARTER is then called with one argument, EMIT, and
subscribes to what it reports.  It returns a function that unsubscribes,
called once without arguments when the ghost is dismissed or NAME is
taken off the list.

Call (EMIT ORIGIN) or (EMIT ORIGIN TEXT) for each event.  ORIGIN is the
file or directory where it happened, relative to `default-directory' of
the call when it is not absolute: an event from outside the summoned
project or from a project nested in it is ignored, as is one that comes
after the unsubscribing.  ORIGIN alone places it; an agent or KB set
for the buffer that reports it is not looked at.  TEXT
says what happened, a command with its status and output say, for the
ghost to read; keep it short, as only its first part is kept when it is
long.  Without TEXT the event only counts as activity.  The source need
not know when a batch is sent, nor to whom."
  (setf (alist-get name ghost-companion--starters) starter))

(defun ghost-companion--start-sources ()
  "Start the sources `ghost-companion-sources' lists."
  (pcase-dolist (`(,name . ,mode) ghost-companion-sources)
    (when-let* ((starter (and mode
                              (not (assq name ghost-companion--running))
                              (alist-get name ghost-companion--starters)))
                (source (list name nil)))
      ;; Running as it starts: it may report at once.
      (push source ghost-companion--running)
      (condition-case err
          (setf (cadr source)
                (funcall starter
                         ;; DETAILS is of the sources built in.
                         (lambda (origin &optional text &rest details)
                           (ghost-companion--emit source origin text details))))
        (error (setq ghost-companion--running (delq source ghost-companion--running))
               (message "ghost: the source %s did not start: %s"
                        name (error-message-string err)))))))

(defun ghost-companion--stop-sources (listed)
  "Stop the running sources that LISTED leaves out, an alist of (NAME . MODE)."
  (let ((stopped (seq-remove (lambda (source) (alist-get (car source) listed))
                             ghost-companion--running)))
    ;; Before any is stopped, so that none is stopped twice, and what one
    ;; reports from now on is dropped.
    (setq ghost-companion--running (seq-difference ghost-companion--running stopped #'eq))
    (pcase-dolist (`(,_ ,stop) stopped)
      (when (functionp stop)
        (with-demoted-errors "ghost: %S" (funcall stop))))))

;; A source taken off the list is stopped then, not at the next summon.
(add-variable-watcher
 'ghost-companion-sources
 (lambda (_symbol listed operation where)
   (when (and (eq operation 'set) (not where) (listp listed))
     (ghost-companion--stop-sources listed))))

(defun ghost-companion--emit (source origin text &optional details)
  "Take an event of SOURCE, a started source: TEXT, at ORIGIN.
DETAILS holds the build fields of a `ghost-event'."
  (when (memq source ghost-companion--running)
    (let* ((pending ghost-companion--pending)
	   (name (car source))
           (mode (alist-get name ghost-companion-sources))
           ;; Where it is reported, not where the batch is made.
           (origin (and (stringp origin) (expand-file-name origin))))
      (cond
       ;; Taken off the list in place, which no watcher sees.
       ((not mode) (ghost-companion--stop-sources ghost-companion-sources))
       ((not origin))
       ((not (and (stringp text) (not (string-blank-p text))))
        ;; Edits come from one file, keystroke after keystroke.  Nothing
        ;; of them is sent, and a batch looks again at what caused it.
	(when (cdr (if (equal origin (car (ghost-pending-origin pending)))
		       (ghost-pending-origin pending)
		     (setf (ghost-pending-origin pending)
                           (cons origin (ghost-companion--within-p origin)))))
	  (ghost-companion--pend pending origin mode)))
       ((ghost-companion--within-p origin)
        (let* ((whole text)
               (text (ghost-companion--cut whole ghost-companion--event-limit))
               ;; Two long results may differ only in what is cut.
               (digest (and (not (eq text whole)) (secure-hash 'md5 whole)))
	       (last (car (ghost-pending-events pending))))
	  (if (and last (not details) (not (ghost-event-saved last))
		   (eq (ghost-event-name last) name)
		   (equal (ghost-event-origin last) origin)
		   (equal (ghost-event-text last) text)
		   (equal (ghost-event-digest last) digest))
	      (cl-incf (ghost-event-count last))
	    (push (apply #'make-ghost-event :name name :origin origin :text text
			 :digest digest details)
		  (ghost-pending-events pending))
	    (ghost-companion--bound pending)))
	(ghost-companion--pend pending origin mode))))))

(defun ghost-companion--pend (pending origin mode)
  (unless (ghost-pending-start pending)
    (setf (ghost-pending-start pending) (ghost-companion--now)))
  (let ((eligible (ghost-pending-eligible pending)))
    (when (and (eq mode 'observe) (not (equal origin (car eligible))))
      (setf (ghost-pending-eligible pending)
	    (take ghost-companion--event-count (cons origin (remove origin eligible))))))
  (unless ghost-companion--timer (ghost-companion--schedule)))

(defun ghost-companion--recheck ()
  (let* ((pending ghost-companion--pending)
	 (events (ghost-pending-events pending))
	 (eligible (ghost-pending-eligible pending)))
    (setf (ghost-pending-origin pending) nil
	  (ghost-pending-events pending)
	  (seq-filter (lambda (event) (ghost-companion--within-p (ghost-event-origin event))) events)
	  (ghost-pending-eligible pending)
          (seq-filter #'ghost-companion--within-p eligible))
    (when (and (or events eligible)
	       (not (ghost-pending-events pending))
	       (not (ghost-pending-eligible pending))
	       (not (seq-some (lambda (entry)
				(and (ghost-companion--file-p entry)
				     (ghost-companion--file-changed entry)))
			      (hash-table-values (ghost-session-files ghost-companion--session)))))
      (setf (ghost-pending-start pending) nil))))

(defun ghost-companion--within-p (origin)
  "Non-nil when ORIGIN, an absolute file name, is of the summoned project.
It is local, in its directory, and not in a project nested there, where
`ghost-ask' would reach another conversation."
  (let ((root (alist-get 'root (ghost-companion--selection))))
    (and (not (file-remote-p origin))
         (file-in-directory-p origin root)
         (with-temp-buffer
           (setq default-directory
                 (if (file-directory-p origin)
                     (file-name-as-directory origin)
                   (file-name-directory origin)))
           (ignore-errors (file-equal-p (ghost--workspace) root))))))

(defun ghost-companion--bound (pending)
  (let ((events (ghost-pending-events pending)) (size 0) (count 0) kept)
    (while (and events
                (<= (cl-incf count) ghost-companion--event-count)
		(<= (cl-incf size (length (ghost-event-text (car events))))
                    ghost-companion--limit))
      (push (pop events) kept))
    (dolist (event events)
      (cl-incf (ghost-pending-omitted pending) (ghost-event-count event)))
    (setf (ghost-pending-events pending) (nreverse kept))))

(defun ghost-companion--buffer-edit (emit)
  "Report the edits to followed files to EMIT: the source `buffer-edit'."
  (let ((report (lambda (&rest _)
                  ;; An error in a change hook empties the hook.
                  (ignore-errors
                    (when (ghost-companion--entry)
                      (funcall emit buffer-file-name))))))
    (add-hook 'after-change-functions report)
    (lambda () (remove-hook 'after-change-functions report))))

(defun ghost-companion--file-saved (emit)
  "Report the saves of followed files to EMIT: the source `file-saved'."
  (let ((report (lambda ()
                  (when (ghost-companion--entry)
                    (funcall emit buffer-file-name)))))
    (add-hook 'after-save-hook report)
    (lambda () (remove-hook 'after-save-hook report))))

(ghost-companion-register-source 'buffer-edit #'ghost-companion--buffer-edit)
(ghost-companion-register-source 'file-saved #'ghost-companion--file-saved)
(ghost-companion-register-source 'compilation-finished #'ghost-companion--compilation)

;;;; Files and their changes

(defun ghost-companion--project-file-p ()
  "Non-nil when the current buffer visits a local file of the summoned project."
  (let ((file (buffer-file-name))
	(root (alist-get 'root (ghost-companion--selection))))
    (and file root
         (not (file-remote-p file))
         (file-in-directory-p file root))))

(defun ghost-companion--here-p ()
  "Non-nil when `ghost-ask' from this buffer would reach the summoned conversation.
A nested project, or an agent or KB set since, names another."
  (equal (ghost--resolve) (ghost-companion--selection)))

(defun ghost-companion--entry ()
  "The entry of the file this buffer visits, or nil when it is not followed.
The first call makes it, with the text of the buffer as its baseline:
`ghost-companion--before-change' calls this before the first change."
  (when-let* ((file buffer-file-name)
	      (files (ghost-session-files ghost-companion--session)))
    (let ((entry (or (gethash file files)
                     (puthash file
                              (if (and (ghost-companion--project-file-p)
                                       (ignore-errors (ghost-companion--here-p)))
                                  (let ((text (and (ghost-companion--room-p (buffer-size) nil)
                                                   (ghost-companion--text))))
                                    (ghost-companion--file-create
                                     :text text
                                     :digest (unless text (ghost-companion--digest))
				     :since (ghost-session-since ghost-companion--session)
                                     :original
                                     (and (not (buffer-modified-p))
                                          (file-attribute-modification-time
                                           (file-attributes file)))
                                     :buffer (current-buffer)))
                                'other)
                              files))))
      (and (ghost-companion--file-p entry) entry))))

(defun ghost-companion--room-p (size entry &optional built)
  "Non-nil when there is room for a baseline of SIZE characters for ENTRY.
With BUILT, for its copy of what a build found instead.  One file and
all the copies together have their bounds."
  (and (<= size ghost-companion--baseline-limit)
       (let ((kept size))
         (maphash (lambda (_file other)
                    (when (ghost-companion--file-p other)
                      ;; The copy to replace does not count.
                      (unless (and (eq other entry) (not built))
                        (cl-incf kept (length (ghost-companion--file-text other))))
                      (unless (and (eq other entry) built)
                        (cl-incf kept (length (cdr (ghost-companion--file-built other)))))))
		  (ghost-session-files ghost-companion--session))
         (<= kept ghost-companion--baselines-limit))))

(defun ghost-companion--digest (&optional text)
  "A digest of TEXT, or of the whole text of the current buffer."
  ;; The same for the same text, whatever the buffer is saved as.
  (let ((coding-system-for-write 'utf-8-emacs-unix))
    (save-restriction
      (widen)
      (secure-hash 'md5 (or text (current-buffer))))))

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
      (setf (ghost-companion--file-changed entry) beg
            (ghost-companion--file-buffer entry) (current-buffer))
      (cl-incf (ghost-companion--file-tick entry)))))

(defun ghost-companion--followed ()
  "The followed files as (FILE . ENTRY), in the order of their names.
A file that now leads out of the project, or is of a project nested in
it, is no longer followed, nor is one whose buffer `ghost-ask' now
answers in another conversation: nothing more is said of it."
  (let (followed)
    (maphash (lambda (file entry)
               (when (ghost-companion--file-p entry)
                 (push (cons file entry) followed)))
	     (ghost-session-files ghost-companion--session))
    (sort (seq-filter
           (pcase-lambda (`(,file . ,_))
             (let ((buffer (get-file-buffer file)))
               (or (and (ghost-companion--within-p file)
                        (or (not buffer)
                            (with-current-buffer buffer
                              (ignore-errors (ghost-companion--here-p)))))
		   (ignore (puthash file 'other (ghost-session-files ghost-companion--session))))))
           followed)
          (lambda (a b) (string< (car a) (car b))))))

(defun ghost-companion--saved ()
  "The followed files as they are saved now, as (TIME SESSION . FILES).
What a build that starts now, at TIME, finds: not the changes of a
buffer that are not saved.  FILES is a table of the digest of each, nil
for a file that cannot be read back.  Each file keeps the text too, of
the latest call only, where there is room for a copy."
  (let ((files (make-hash-table :test #'equal)))
    (pcase-dolist (`(,file . ,entry) (ghost-companion--followed))
      (let (digest)
        (ghost-companion--visit
         file
         (lambda ()
           (setq digest (ghost-companion--digest))
           (unless (equal digest (car (ghost-companion--file-built entry)))
             (setf (ghost-companion--file-built entry)
                   (cons digest
                         (and (ghost-companion--room-p (buffer-size) entry t)
                              (ghost-companion--text))))))
         t)
        (puthash file digest files)))
    (cl-list* (current-time) ghost-companion--session files)))

(defun ghost-companion--base (entry)
  "The digest of the baseline of ENTRY."
  (or (ghost-companion--file-digest entry)
      (ghost-companion--digest (ghost-companion--file-text entry))))

(defun ghost-companion--saved-digest (saved file entry)
  "The digest of FILE, of ENTRY, as SAVED has it, or nil when it is not known.
SAVED is from `ghost-companion--saved'.  A file followed only since was
saved as its baseline then, when that was written before and is still
its first."
  (pcase-let ((`(,time ,session . ,files) saved))
    (and (eq session ghost-companion--session)
         ;; A table, for the many files a long session may follow.
         (let ((known (gethash file files t)))
           (if (not (eq known t))
               known
             (and (ghost-companion--file-original entry)
                  (time-less-p (ghost-companion--file-original entry) time)
                  (ghost-companion--base entry)))))))

(defun ghost-companion--changes (followed more)
  "The net changes to the followed files, as (TEXT REVISIONS SHOWN).
TEXT, nil without a change, says how each changed file differs from its
baseline, in `ghost-companion--limit' characters.  A file too long to
read back is only named, when the batch has MORE to say or another file
changed.  REVISIONS has an (ENTRY NEW TICK DIGEST) for each file in
TEXT: NEW is its text, the baseline once the ghost saw TEXT, or nil when
there is no room for a copy, with its DIGEST then; TICK tells whether it
changed since.  SHOWN has a (FILE . DIGEST) for each: of the text its
first diff leads to, which the builds of the batch are taken to be of."
  (let ((left ghost-companion--limit) (later 0)
        ;; The last build of the batch: what it found is told apart from
        ;; what the files are now.
	(last (seq-some #'ghost-event-saved
			(ghost-pending-events ghost-companion--pending)))
        parts notes revisions shown)
    (pcase-dolist (`(,file . ,entry) followed)
      (let ((buffer (ghost-companion--file-buffer entry)))
        ;; Closed or written elsewhere, maybe with edits the ghost saw and
        ;; nobody saved: compare what was saved.
        (when (and buffer
                   (not (and (buffer-live-p buffer)
                             (equal (buffer-file-name buffer) file))))
          (setf (ghost-companion--file-buffer entry) nil)
          (unless (ghost-companion--file-changed entry)
            (setf (ghost-companion--file-changed entry) 1))))
      (let* ((kept (ghost-companion--file-built entry))
             (old (ghost-companion--file-text entry))
             ;; What the last build found, where that is kept and is not
             ;; the baseline: told also of a file that is as it was.
             (then (and last old (cdr kept)
                        (not (string= (cdr kept) old))
                        (equal (car kept)
                               (ghost-companion--saved-digest last file entry))
                        (cdr kept))))
        (when (or then (ghost-companion--file-changed entry))
          (pcase (ghost-companion--visit
                  file
                  (lambda ()
                    (let* ((new (and (ghost-companion--room-p (buffer-size) entry)
                                     (ghost-companion--text)))
                           (digest (ghost-companion--digest))
                           (same (if old
                                     (and new (string= old new))
                                   (equal digest (ghost-companion--file-digest entry)))))
                      ;; Undone, or typed back.
                      (when same
                        (setf (ghost-companion--file-changed entry) nil))
                      (cond
                       ((and same (not then)))
                       ((<= left 0) (cl-incf later))
                       (t (let ((part (ghost-companion--change file entry new then)))
                            (cond
                             ((not part))
                             ;; Whole or with the next batch: only what is
                             ;; too long for any batch is cut.
                             ((and parts (> (length (car part)) left))
                              (cl-incf later))
                             (t (setq left (- left (length (car part))))
                                (push (car part) parts)
                                (push (cons file (if (cdr part) (car kept) digest))
                                      shown)
                                (push (list entry new (ghost-companion--file-tick entry)
                                            (unless (and old new) digest))
                                      revisions)))))))))
            ('long (push (cons entry (format "%s changed.  It is too long to read back.\n"
                                             (ghost--where file)))
                         notes))))))
    (when (> later 0)
      (push (format "[Omitted: the changes to %d more files.]\n" later) parts))
    ;; A note alone is nothing to send; it goes with what is.
    (when (or parts more)
      (pcase-dolist (`(,entry . ,note) notes)
        (push note parts)
        (push (list entry nil (ghost-companion--file-tick entry)) revisions)))
    (list (and parts (string-join (nreverse parts) "\n")) revisions shown)))

(defun ghost-companion--visit (file fn &optional saved)
  "Call FN where the text of FILE is: its buffer, else a copy of the file.
With SAVED, where the text is that was saved: not a buffer with changes.
The buffer may visit another file by now, or be gone: then what was
saved is what changed.  FILE is from `ghost-companion--followed', which
looked at where it is from.  Return `long' for a file too long to copy,
without calling FN; a file that is gone or cannot be read is passed
over."
  (let ((buffer (get-file-buffer file)))
    (cond
     ((and buffer (not (and saved (buffer-modified-p buffer))))
      (with-current-buffer buffer (funcall fn)))
     ((not (file-regular-p file)))
     ;; Of what a link leads to.
     ((> (file-attribute-size (file-attributes (file-truename file)))
         ghost-companion--baseline-limit)
      'long)
     (t (with-temp-buffer
          ;; No more than was measured, should it grow meanwhile.
          (when (ignore-errors
                  (insert-file-contents file nil 0 ghost-companion--baseline-limit))
            (set-buffer-modified-p nil)
            ;; For the path and the language of an excerpt.
            (let ((buffer-file-name file))
              (funcall fn))))))))

(defun ghost-companion--change (file entry new then)
  "How FILE, of ENTRY and this buffer, changed, as (TEXT . BUILT).
A diff from its baseline to NEW, its text; else the lines around the
latest change.  THEN is its text as saved when the last build of the
batch started: where that is neither, BUILT is non-nil and TEXT has two
diffs, to what that build found and from there to NEW.  They are cut to
`ghost-companion--limit' characters together: each has half of them, and
what the other leaves of its half.  Nil when there is
nothing to say: it is as the ghost last saw it, and so was THEN, or
`diff' did not run."
  (let* ((where (ghost--where file))
         (unsaved (if (buffer-modified-p) ", with changes not yet saved" ""))
         (old (ghost-companion--file-text entry))
         (then (and old new then (not (string= then old)) (not (string= then new)) then))
         (diff (and old new (ghost-companion--diff old (or then new))))
         (since (and then diff (ghost-companion--diff then new)))
         (block (lambda (diff &optional other)
                  (ghost-companion--block
                   (ghost-companion--cut
                    diff (max (/ ghost-companion--limit 2)
                              (- ghost-companion--limit (length other))))
                   "diff"))))
    (cond
     (since
      (cons (format "%s changed since %s.  As it was saved when the last compilation above started:\n\n%s\nAs it is now%s, against that:\n\n%s"
                    where (ghost-companion--file-since entry)
                    (funcall block diff since) unsaved (funcall block since diff))
            t))
     ((and diff (not then))
      (list (format "%s changed since %s%s:\n\n%s"
                    where (ghost-companion--file-since entry) unsaved
                    (funcall block diff))))
     ((ghost-companion--file-changed entry)
      (list (format "%s changed%s.  No diff, as %s: the text around the latest change.\n\n%s"
                    where unsaved
                    (if (and old new) "`diff' did not run" "no copy of its text is kept")
                    (save-excursion
                      (save-restriction
                        (widen)
                        (goto-char (min (ghost-companion--file-changed entry) (point-max)))
                        (ghost-companion--lines nil ghost-companion--limit)))))))))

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

(defun ghost-companion--cut (text limit &optional more)
  "TEXT, or its first LIMIT characters, and what is left out.
The cut is at the end of a line, unless that drops most of them: then a
long line is cut itself, which may be all there is to a change.  With
MORE, TEXT is the start of a text with as many characters more."
  (if (and (<= (length text) limit) (not more))
      text
    (let* ((limit (min limit (length text)))
           (more (or more 0))
           (newline (cl-position ?\n text :end limit :from-end t))
           (lines (and newline (> newline (/ limit 2))))
           (end (if lines (1+ newline) limit)))
      (format "%s%s[Omitted: %d more characters.]"
              (substring text 0 end) (if lines "" "\n") (+ more (- (length text) end))))))

(defun ghost-companion--block (text &optional lang)
  "TEXT in a code fence that nothing in it closes, as LANG."
  (let ((fence (ghost--fence text)))
    (format "%s%s\n%s\n%s\n" fence (or lang "") (string-trim-right text "\n") fence)))

(defun ghost-companion--advance (revisions)
  "Make REVISIONS, which the ghost saw, the baselines of their files."
  (pcase-dolist (`(,entry ,text ,tick ,digest) revisions)
    (cond
     ;; Other files may have taken the room since it was read.
     ((and text (ghost-companion--room-p (length text) entry))
      (setf (ghost-companion--file-text entry) text
            (ghost-companion--file-digest entry) nil
            (ghost-companion--file-original entry) nil
            (ghost-companion--file-since entry) "the last observation"))
     ;; The copy from before is not what the ghost last saw.
     ((or text digest)
      (setf (ghost-companion--file-text entry) nil
            (ghost-companion--file-original entry) nil
            (ghost-companion--file-digest entry)
            (or digest (ghost-companion--digest text)))))
    (when (eql tick (ghost-companion--file-tick entry))
      (setf (ghost-companion--file-changed entry) nil))))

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

(defun ghost-companion--wait ()
  "Seconds until a batch may be sent; 0 when it may go now.
That is the pending activity, or first the batch to send again.  The
window and the quiet period run side by side.  An ask goes first: while
the ghost is busy, look again a quiet period later."
  (max 0
       (- (if ghost-companion--again
              (cdr ghost-companion--again)
	    (+ (or (ghost-pending-start ghost-companion--pending) 0) ghost-companion-observation-window))
          (ghost-companion--now))
       (- ghost-companion-quiet-period (ghost-companion--idle))
       (if (ghost-companion--busy-p) (max 1 ghost-companion-quiet-period) 0)))

(defun ghost-companion--due-p ()
  "Non-nil when there is a batch to send, and none in flight."
  (and (or ghost-companion--again (ghost-pending-eligible ghost-companion--pending))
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
  (ghost-companion--recheck)
  (cond ((not (and (ghost-companion--due-p) (<= (ghost-companion--wait) 0)))
         (ghost-companion--schedule))
        (ghost-companion--again
         (let ((batch (car ghost-companion--again)))
           (setq ghost-companion--again nil)
           ;; Without the CLI it is dropped, and the pending activity may go.
           (unless (ghost-companion--observe batch)
             (ghost-companion--schedule))))
        (t (ghost-companion--flush))))

;;;; Sending

;;;###autoload
(defun ghost-companion-look ()
  "Invite the summoned ghost to look at the region, else around point.
The excerpt is written to the activity log as a `look' entry and sent
now with any earlier entries after the companion's position, as
`*ghost-activity*' shows them, alongside pending activity and changes:
the ghost may remark on it in `*ghost*', or stay silent."
  (interactive)
  (unless ghost-companion-mode
    (user-error "Summon the ghost first with `ghost-companion-mode'"))
  (unless (ghost-companion--project-file-p)
    (user-error "Not a file of the summoned project, %s"
		(alist-get 'root (ghost-companion--selection))))
  ;; So that "Why?" can follow a remark.
  (unless (ghost-companion--here-p)
    (user-error "Ghost answers this buffer in another conversation; summon it here"))
  (when (ghost-companion--out-p)
    (user-error "The ghost is still looking"))
  (if (ghost-companion--busy-p)
      (ghost-companion--busy)
    (let* ((excerpt (ghost-companion--excerpt))
           (file-dir (file-name-directory (file-truename (buffer-file-name))))
           (dir (ghost--local-dir file-dir)))
      (deactivate-mark)
      (unless ghost-companion--session
        (user-error "The ghost companion was dismissed; nothing was sent"))
      (unless (ghost-companion--append 'look file-dir excerpt t)
        (user-error "Not a file of the summoned project, %s"
                    (alist-get 'root (ghost-companion--selection))))
      (ghost-companion--recheck)
      (ghost-companion--flush t dir))))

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

(defun ghost-companion--rerun-p (event later)
  (and (ghost-event-failed event)
       (seq-some
	(lambda (other)
	  (and (equal (ghost-event-origin other) (ghost-event-origin event))
	       (equal (ghost-event-command other) (ghost-event-command event))
	       (time-less-p (car (ghost-event-saved event))
			    (car (ghost-event-saved other)))))
	later)))

(defun ghost-companion--format-event (event later files shown)
  (pcase-let (((cl-struct ghost-event name origin text count saved failed head rest) event))
    (let ((again (ghost-companion--rerun-p event later)))
      (concat
       (format "%s, at %s%s%s:\n\n%s"
	       name (ghost--where origin)
	       (if (> count 1) (format ", %d times alike" count) "")
	       (if again (format ", %s, run again below" failed) "")
	       (ghost-companion--block
		(cond
		 (again (concat (substring text 0 head)
				(ghost-companion--cut (substring text head)
						      ghost-companion--summary-limit rest)))
		 (rest (ghost-companion--cut text (length text) rest))
		 (t text))))
       (and saved (ghost-companion--then saved files shown))))))

(defun ghost-companion--activity (pending followed shown)
  (when-let* ((events (reverse (ghost-pending-events pending))))
    (let ((files (and (seq-some #'ghost-event-saved events)
		      (mapcar (pcase-lambda (`(,file . ,entry))
				(list file entry (ghost-companion--base entry)))
			      followed)))
	  (omitted (ghost-pending-omitted pending)))
      (concat
       "Activity in Emacs, oldest first:\n\n"
       (when (> omitted 0)
	 (format "[Omitted: %d earlier events.]\n\n" omitted))
       (string-join
	(cl-loop for (event . later) on events
		 collect (ghost-companion--format-event event later files shown))
        "\n")))))

(defun ghost-companion--then (saved files shown)
  "Say which of FILES were saved otherwise, as SAVED has them, than the batch does.
FILES has a (FILE ENTRY BASE) for each followed file, BASE the digest of
its baseline, and SHOWN the digest of what the batch shows of a changed
one.  No more than `ghost-companion--otherwise-limit' files are named."
  (let ((said (delq nil
                    (mapcar
                     (pcase-lambda (`(,file ,entry ,base))
                       (let ((then (ghost-companion--saved-digest saved file entry))
                             (where (ghost--where file)))
                         (cond
                          ((equal then (alist-get file shown base nil #'equal)) nil)
                          ((not then)
                           (format "What was saved of %s when it started is not known.\n"
                                   where))
                          ((equal then base)
                           (format "When it started, %s was saved as before the changes below.\n"
                                   where))
                          (t (format "When it started, another text of %s was saved.\n"
                                     where)))))
                     files))))
    (concat (string-join (take ghost-companion--otherwise-limit said))
            (when (> (length said) ghost-companion--otherwise-limit)
              (format "[Omitted: %d more files that were saved otherwise.]\n"
                      (- (length said) ghost-companion--otherwise-limit))))))

(defun ghost-companion--flush (&optional look dir)
  "Send the pending activity and the net changes as one batch, from DIR.
When LOOK is non-nil, include the activity log entries after the
companion's position first.  Without anything to say, as after edits
that were undone, nothing is sent.  The batch takes the pending activity
with it: what comes now is of the next."
  (unless ghost-companion--session
    (user-error "The ghost companion was dismissed; nothing was sent"))
  (when ghost-companion--timer (cancel-timer ghost-companion--timer))
  (let* ((session ghost-companion--session)
         (pending ghost-companion--pending)
	 (followed (ghost-companion--followed))
	 (changes (ghost-companion--changes followed (or look (ghost-pending-events pending))))
	 (activity (ghost-companion--activity pending followed (nth 2 changes)))
         (extra-parts (delq nil (list activity (car changes))))
         (extra (and extra-parts (string-join extra-parts "\n")))
         (extra-len (if extra (1+ (ghost-companion--js-length extra)) 0))
         (log-batch (when look
                      (ghost-companion--log-batch
                       session (max 0 (- ghost-companion--batch-limit extra-len)))))
         (parts (delq nil (list (car log-batch) activity (car changes))))
         (whole (string-join parts "\n"))
         (text (ghost-companion--fit whole))
         (batch (list :id (secure-hash 'md5 (format "%s %s %s" (current-time) (emacs-pid) (random)))
                      :text text
		      :dir (or dir (alist-get 'root (ghost-companion--selection)))
		      :session session
                      :look (and look t)
                      :upto (cdr log-batch)
		      :pending pending
                      ;; Cut short, the changes come again with the next.
                      :revisions (and (eq text whole) (nth 1 changes))
                      :retried nil)))
    (setq ghost-companion--timer nil
	  ghost-companion--pending (make-ghost-pending))
    (when parts (ghost-companion--send batch))))

(defun ghost-companion--fit (text)
  "TEXT, or as much of it as `ghost observe' takes, and a note of the cut.
Each part has its bound, but not what fences and paths add to it, and a
character beyond the BMP counts twice there."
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
  (when (condition-case err
            (progn (ghost--ensure-watch) t)
          (file-error (ghost-companion--unavailable err) nil))
    ;; Hooks ran since the batch was made, of `ghost-context', the mark
    ;; and a new `*ghost*'; one may have dismissed the companion or
    ;; switched the selection.
    (if (eq (plist-get batch :session) ghost-companion--session)
        (ghost-companion--observe batch)
      (when (plist-get batch :look)
        (user-error "The ghost companion was dismissed; nothing was sent")))))

(defun ghost-companion--observe (batch)
  "Send BATCH with `ghost observe', under its ID, in its selection.
Sent again under that ID, the ghost still observes it once.  Return the
process, or nil when the CLI could not run."
  (let* ((default-directory (plist-get batch :dir))
	 (process-environment (ghost--environment (ghost-session-selection (plist-get batch :session))))
         (proc (condition-case err
                   (make-process
                    :name "ghost-observe"
                    :command (list ghost-program "observe" "--json"
                                   "--id" (plist-get batch :id))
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

(defun ghost-companion--settle (batch reply exit stderr)
  (let ((look (plist-get batch :look)))
    (let-alist reply
      (pcase (and (equal .type "observed") .status)
        ((or "remark" "silent")
         (when-let* ((upto (plist-get batch :upto)))
           (setf (ghost-session-position ghost-companion--session)
                 (max (ghost-session-position ghost-companion--session) upto)))
         (ghost-companion--advance (plist-get batch :revisions))
         (when (and look (equal .status "silent"))
           (message "ghost: looked, nothing to say")))
        ("busy"
         (ghost-companion--keep batch)
         (when look (ghost-companion--busy)))
        ("failed"
         (message "ghost: the look failed: %s: %s" .failure.kind .failure.message))
        ((guard (eql exit 2))
         (message "ghost: %s"
                  (if .message
                      (format "the look failed: %s" .message)
                    (format "%s cannot observe; upgrade the ghost CLI" ghost-program))))
        ((guard (not (plist-get batch :retried)))
         (setq ghost-companion--again
               (cons (plist-put batch :retried t)
                     (+ (ghost-companion--now) ghost-companion--retry-delay))))
        (_ (message "ghost: the look failed: %s"
		    (or .message stderr "no answer")))))))

(defun ghost-companion--keep (batch)
  "Keep the events of BATCH, which the ghost turned away, for the next.
Its window starts again, so the ghost is not asked more often than that."
  (let ((current ghost-companion--pending)
	(previous (plist-get batch :pending)))
    (setf (ghost-pending-events current)
	  (append (ghost-pending-events current) (ghost-pending-events previous))
	  (ghost-pending-eligible current)
	  (take ghost-companion--event-count
		(seq-uniq (append (ghost-pending-eligible current)
				  (ghost-pending-eligible previous)))))
    (cl-incf (ghost-pending-omitted current) (ghost-pending-omitted previous))
    (when (or (ghost-pending-events current) (ghost-pending-eligible current))
      (setf (ghost-pending-start current) (ghost-companion--now)))
    (ghost-companion--bound current)))

(defun ghost-companion--busy ()
  "Say the ghost was busy, so nothing was sent."
  (message "ghost: busy, nothing was sent; look again when it is idle"))

(provide 'ghost-companion)
;;; ghost-companion.el ends here
