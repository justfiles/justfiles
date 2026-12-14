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
;;                           with the activity not sent yet.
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
;; as `context' only adds to it.  Out of the box none may cause one, so
;; nothing is sent without a look.  A batch waits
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

(defcustom ghost-companion-sources '((buffer-edit . context))
  "The sources that report activity while the ghost is summoned.
An alist of (NAME . MODE).  With MODE `observe', what the source reports
may be sent: the pending activity goes as one batch once
`ghost-companion-observation-window' and `ghost-companion-quiet-period'
allow.  With MODE `context', it starts the window and adds to a batch,
and never causes one.  A source left out is off: it is not started, and
what it reports is ignored.

Built in are `buffer-edit', edits to the files of the project, and
`file-saved', saves of them; `ghost-companion-register-source' adds
others.  Neither says anything itself: every batch has the net change to
the files edited, whichever source caused it.  A source added here
starts at the next summon; one taken off stops then."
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

(defvar ghost-companion--session nil
  "The summoned companion as (SELECTION), or nil when dismissed.")

(defvar ghost-companion--files nil
  "The files of the session, a hash table from file name to its entry.
The entry is a `ghost-companion--file', or `other' for a file that is
not followed.  A reset of the session makes a new table.  A batch keeps
the table it was made from, and its outcome is dropped when this is no
longer that table.")

(defvar ghost-companion--since nil
  "What the first diff of a file is since: \"summon\", or a reset.")

(defvar ghost-companion--seen nil
  "The id of the newest entry `*ghost*' had when collecting began, 0 for none.
A reset after it is one since.  Nil until a snapshot shows the entries.")

(defvar ghost-companion--origin nil
  "The origin of the last event as (ORIGIN . WITHIN), WITHIN whether it was taken.
Only until the next batch, which looks again at where each event is from.")

(defvar ghost-companion--events nil
  "The pending events that say something, newest first.
Each is (NAME ORIGIN TEXT COUNT DIGEST): COUNT is how often it came in a
row, and DIGEST tells apart texts that were cut alike, nil for a whole one.")

(defvar ghost-companion--omitted 0
  "How many pending events were dropped to keep within the bounds.")

(defvar ghost-companion--start nil
  "When the first pending activity came, or nil without any.")

(defvar ghost-companion--eligible nil
  "Where the sources listed as `observe' reported pending activity, newest first.
The origins of the last few events, any of which is cause for a batch.")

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
the ghost saw of it may never have been saved."
  text since changed (tick 0) buffer digest)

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
  (setq ghost-companion--session (list ghost--selection))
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
  (setq ghost-companion--session nil ghost-companion--process nil)
  (ghost-companion--stop-sources nil)
  (ghost-companion--forget nil)
  (setq ghost-companion--files nil))

(defun ghost-companion--forget (since)
  "Drop the unsent activity and every baseline; first diffs are since SINCE."
  (when ghost-companion--timer (cancel-timer ghost-companion--timer))
  (setq ghost-companion--timer nil ghost-companion--again nil
        ghost-companion--events nil ghost-companion--omitted 0
        ghost-companion--start nil ghost-companion--eligible nil
        ghost-companion--origin nil
        ghost-companion--files (make-hash-table :test #'equal)
        ghost-companion--since since
        ;; A watch that has its snapshot may show a transcript without an
        ;; entry.
        ghost-companion--seen (or ghost--last-id (and ghost--status 0))))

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
  (unless (equal ghost--selection (car ghost-companion--session))
    (ghost-companion-mode -1)
    (message "Ghost companion dismissed: Ghost switched to %s"
             (ghost--selection-label))))

(defun ghost-companion--snapshot (transcript)
  "Forget what the ghost saw when TRANSCRIPT has a reset of its session since.
The new session knows of no earlier batch."
  (let ((seen ghost-companion--seen))
    (when (and seen
               (seq-some (lambda (entry)
                           (let-alist entry
                             (and (equal .kind "reset") (> .id seen))))
                         (alist-get 'entries transcript)))
      (ghost-companion--forget "the session was reset")))
  ;; A transcript without an entry is seen too.
  (setq ghost-companion--seen (or ghost--last-id 0)))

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
                         (lambda (origin &optional text)
                           (ghost-companion--emit source origin text))))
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

(defun ghost-companion--emit (source origin text)
  "Take an event of SOURCE, a started source: TEXT, at ORIGIN."
  (when (memq source ghost-companion--running)
    (let* ((name (car source))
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
        (when (cdr (if (equal origin (car ghost-companion--origin))
                       ghost-companion--origin
                     (setq ghost-companion--origin
                           (cons origin (ghost-companion--within-p origin)))))
          (ghost-companion--pend origin mode)))
       ((ghost-companion--within-p origin)
        (let* ((whole text)
               (text (ghost-companion--cut whole ghost-companion--event-limit))
               ;; Two long results may differ only in what is cut.
               (digest (and (not (eq text whole)) (secure-hash 'md5 whole)))
               (last (car ghost-companion--events)))
          (if (and (equal (take 3 last) (list name origin text))
                   (equal (nth 4 last) digest))
              (cl-incf (nth 3 last))
            (push (list name origin text 1 digest) ghost-companion--events)
            (ghost-companion--bound)))
        (ghost-companion--pend origin mode))))))

(defun ghost-companion--pend (origin mode)
  "Count an event at ORIGIN, of a source listed as MODE, as pending activity."
  (unless ghost-companion--start
    (setq ghost-companion--start (ghost-companion--now)))
  (when (and (eq mode 'observe) (not (equal origin (car ghost-companion--eligible))))
    (setq ghost-companion--eligible
          (take ghost-companion--event-count
                (cons origin (remove origin ghost-companion--eligible)))))
  ;; A timer already set is not too late: more activity never brings a
  ;; batch forward.
  (unless ghost-companion--timer (ghost-companion--schedule)))

(defun ghost-companion--recheck ()
  "Drop the pending events, and causes for a batch, no longer of the project.
Where one came from may lead elsewhere by now.  Left without pending
activity, the next starts its own window."
  (let ((events ghost-companion--events)
        (eligible ghost-companion--eligible))
    (setq ghost-companion--origin nil
          ghost-companion--events
          (seq-filter (lambda (event) (ghost-companion--within-p (nth 1 event))) events)
          ghost-companion--eligible
          (seq-filter #'ghost-companion--within-p eligible))
    (unless (or (and (eq (length events) (length ghost-companion--events))
                     (eq (length eligible) (length ghost-companion--eligible)))
                ghost-companion--events
                ghost-companion--eligible
                (seq-some (lambda (entry)
                            (and (ghost-companion--file-p entry)
                                 (ghost-companion--file-changed entry)))
                          (hash-table-values ghost-companion--files)))
      (setq ghost-companion--start nil))))

(defun ghost-companion--within-p (origin)
  "Non-nil when ORIGIN, an absolute file name, is of the summoned project.
It is local, in its directory, and not in a project nested there, where
`ghost-ask' would reach another conversation."
  (let ((root (alist-get 'root (car ghost-companion--session))))
    (and (not (file-remote-p origin))
         (file-in-directory-p origin root)
         (with-temp-buffer
           (setq default-directory
                 (if (file-directory-p origin)
                     (file-name-as-directory origin)
                   (file-name-directory origin)))
           (ignore-errors (file-equal-p (ghost--workspace) root))))))

(defun ghost-companion--bound ()
  "Drop the oldest pending events beyond the bounds, and count them."
  (let ((size 0) (count 0) kept)
    (while (and ghost-companion--events
                (<= (cl-incf count) ghost-companion--event-count)
                (<= (cl-incf size (length (nth 2 (car ghost-companion--events))))
                    ghost-companion--limit))
      (push (pop ghost-companion--events) kept))
    (dolist (event ghost-companion--events)
      (cl-incf ghost-companion--omitted (nth 3 event)))
    (setq ghost-companion--events (nreverse kept))))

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

;;;; Files and their changes

(defun ghost-companion--project-file-p ()
  "Non-nil when the current buffer visits a local file of the summoned project."
  (let ((file (buffer-file-name))
        (root (alist-get 'root (car ghost-companion--session))))
    (and file root
         (not (file-remote-p file))
         (file-in-directory-p file root))))

(defun ghost-companion--here-p ()
  "Non-nil when `ghost-ask' from this buffer would reach the summoned conversation.
A nested project, or an agent or KB set since, names another."
  ;; Resolving keeps the key of what it found, which is not selected here.
  (let ((ghost--selection-key ghost--selection-key))
    (equal (ghost--resolve) (car ghost-companion--session))))

(defun ghost-companion--entry ()
  "The entry of the file this buffer visits, or nil when it is not followed.
The first call makes it, with the text of the buffer as its baseline:
`ghost-companion--before-change' calls this before the first change."
  (when-let* ((file buffer-file-name)
              (files ghost-companion--files))
    (let ((entry (or (gethash file files)
                     (puthash file
                              (if (and (ghost-companion--project-file-p)
                                       (ignore-errors (ghost-companion--here-p)))
                                  (let ((text (and (ghost-companion--room-p (buffer-size) nil)
                                                   (ghost-companion--text))))
                                    (ghost-companion--file-create
                                     :text text
                                     :digest (unless text (ghost-companion--digest))
                                     :since ghost-companion--since
                                     :buffer (current-buffer)))
                                'other)
                              files))))
      (and (ghost-companion--file-p entry) entry))))

(defun ghost-companion--room-p (size entry)
  "Non-nil when there is room for a baseline of SIZE characters for ENTRY.
One file and all of them together have their bounds."
  (and (<= size ghost-companion--baseline-limit)
       (let ((kept size))
         (maphash (lambda (_file other)
                    (when (and (ghost-companion--file-p other) (not (eq other entry)))
                      (cl-incf kept (length (ghost-companion--file-text other)))))
                  ghost-companion--files)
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

(defun ghost-companion--changes (more)
  "The net changes to the followed files, as (TEXT . REVISIONS).
TEXT, nil without a change, says how each changed file differs from its
baseline, in `ghost-companion--limit' characters.  A file too long to
read back is only named, when the batch has MORE to say or another file
changed.  REVISIONS has an (ENTRY NEW TICK DIGEST) for each file in
TEXT: NEW is its text, the baseline once the ghost saw TEXT, or nil when
there is no room for a copy, with its DIGEST then; TICK tells whether it
changed since."
  (let ((left ghost-companion--limit) (later 0) changed parts notes revisions)
    (maphash (lambda (file entry)
               (when (ghost-companion--file-p entry)
                 (let ((buffer (ghost-companion--file-buffer entry)))
                   ;; Closed or written elsewhere, maybe with edits the
                   ;; ghost saw and nobody saved: compare what was saved.
                   (when (and buffer
                              (not (and (buffer-live-p buffer)
                                        (equal (buffer-file-name buffer) file))))
                     (setf (ghost-companion--file-buffer entry) nil)
                     (unless (ghost-companion--file-changed entry)
                       (setf (ghost-companion--file-changed entry) 1))))
                 (when (ghost-companion--file-changed entry)
                   (push (cons file entry) changed))))
             ghost-companion--files)
    (pcase-dolist (`(,file . ,entry) (sort changed (lambda (a b) (string< (car a) (car b)))))
      (pcase (ghost-companion--visit
              file
              (lambda ()
                (let* ((old (ghost-companion--file-text entry))
                       (new (and (ghost-companion--room-p (buffer-size) entry)
                                 (ghost-companion--text)))
                       (digest (unless (and old new) (ghost-companion--digest))))
                  (cond
                   ;; Undone, or typed back.
                   ((if old
                        (and new (string= old new))
                      (equal digest (ghost-companion--file-digest entry)))
                    (setf (ghost-companion--file-changed entry) nil))
                   ((<= left 0) (cl-incf later))
                   (t (let ((part (ghost-companion--change file entry new)))
                        ;; Whole or with the next batch: only what is too
                        ;; long for any batch is cut.
                        (if (and parts (> (length part) left))
                            (cl-incf later)
                          (setq left (- left (length part)))
                          (push part parts)
                          (push (list entry new (ghost-companion--file-tick entry)
                                      digest)
                                revisions))))))))
        ('long (push (cons entry (format "%s changed.  It is too long to read back.\n"
                                         (ghost--where file)))
                     notes))))
    (when (> later 0)
      (push (format "[Omitted: the changes to %d more files.]\n" later) parts))
    ;; A note alone is nothing to send; it goes with what is.
    (when (or parts more)
      (pcase-dolist (`(,entry . ,note) notes)
        (push note parts)
        (push (list entry nil (ghost-companion--file-tick entry)) revisions)))
    (cons (and parts (string-join (nreverse parts) "\n")) revisions)))

(defun ghost-companion--visit (file fn)
  "Call FN where the text of FILE is: its buffer, else a copy of the file.
The buffer may visit another file by now, or be gone: then what was
saved is what changed.  A file that now leads out of the project, or is
of a project nested in it, is no longer followed, nor is a buffer
`ghost-ask' now answers in another conversation.  Return `long' for a
file too long to copy, without calling FN; a file that is gone or cannot
be read is passed over."
  (let ((buffer (get-file-buffer file)))
    (cond
     ((not (and (ghost-companion--within-p file)
                (or (not buffer)
                    (with-current-buffer buffer
                      (ignore-errors (ghost-companion--here-p))))))
      (puthash file 'other ghost-companion--files))
     (buffer (with-current-buffer buffer (funcall fn)))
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

(defun ghost-companion--change (file entry new)
  "How FILE, of ENTRY and this buffer, changed.
A diff from its baseline to NEW, its text; else the lines around the
latest change.  Either is cut to `ghost-companion--limit' characters."
  (let* ((where (ghost--where file))
         (unsaved (if (buffer-modified-p) ", with changes not yet saved" ""))
         (old (ghost-companion--file-text entry))
         (diff (and old new (ghost-companion--diff old new))))
    (if diff
        (format "%s changed since %s%s:\n\n%s"
                where (ghost-companion--file-since entry) unsaved
                (ghost-companion--block (ghost-companion--cut diff ghost-companion--limit)
                                        "diff"))
      (format "%s changed%s.  No diff, as %s: the text around the latest change.\n\n%s"
              where unsaved
              (if (and old new) "`diff' did not run" "no copy of its text is kept")
              (save-excursion
                (save-restriction
                  (widen)
                  (goto-char (min (ghost-companion--file-changed entry) (point-max)))
                  (ghost-companion--lines nil ghost-companion--limit)))))))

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
    (let* ((newline (cl-position ?\n text :end limit :from-end t))
           (lines (and newline (> newline (/ limit 2))))
           (end (if lines (1+ newline) limit)))
      (format "%s%s[Omitted: %d more characters.]"
              (substring text 0 end) (if lines "" "\n") (- (length text) end)))))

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
            (ghost-companion--file-since entry) "the last observation"))
     ;; The copy from before is not what the ghost last saw.
     ((or text digest)
      (setf (ghost-companion--file-text entry) nil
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
            (+ (or ghost-companion--start 0) ghost-companion-observation-window))
          (ghost-companion--now))
       (- ghost-companion-quiet-period (ghost-companion--idle))
       (if (ghost-companion--busy-p) (max 1 ghost-companion-quiet-period) 0)))

(defun ghost-companion--due-p ()
  "Non-nil when there is a batch to send, and none in flight."
  (and (or ghost-companion--again ghost-companion--eligible)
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
The excerpt goes now as an observation, not a question, with the
activity not sent yet: the ghost may remark on it in `*ghost*', or stay
silent."
  (interactive)
  (unless ghost-companion-mode
    (user-error "Summon the ghost first with `ghost-companion-mode'"))
  (unless (ghost-companion--project-file-p)
    (user-error "Not a file of the summoned project, %s"
                (alist-get 'root (car ghost-companion--session))))
  ;; So that "Why?" can follow a remark.
  (unless (ghost-companion--here-p)
    (user-error "Ghost answers this buffer in another conversation; summon it here"))
  (when (ghost-companion--out-p)
    (user-error "The ghost is still looking"))
  (if (ghost-companion--busy-p)
      (ghost-companion--busy)
    (let ((look (ghost-companion--excerpt))
          (dir (ghost--local-dir (file-name-directory (buffer-file-name)))))
      (deactivate-mark)
      (ghost-companion--recheck)
      (ghost-companion--flush look dir))))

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

(defun ghost-companion--activity ()
  "The pending events, oldest first, or nil without one."
  (when ghost-companion--events
    (concat "Activity in Emacs, oldest first:\n\n"
            (when (> ghost-companion--omitted 0)
              (format "[Omitted: %d earlier events.]\n\n" ghost-companion--omitted))
            (mapconcat (pcase-lambda (`(,name ,origin ,text ,count . ,_))
                         (format "%s, at %s%s:\n\n%s"
                                 name (ghost--where origin)
                                 (if (> count 1) (format ", %d times alike" count) "")
                                 (ghost-companion--block text)))
                       (reverse ghost-companion--events)
                       "\n"))))

(defun ghost-companion--flush (&optional look dir)
  "Send the pending activity and the net changes as one batch, from DIR.
LOOK, the excerpt of an invited look, comes first.  Without anything to
say, as after edits that were undone, nothing is sent.  The batch takes
the pending activity with it: what comes now is of the next."
  (unless ghost-companion--session
    (user-error "The ghost companion was dismissed; nothing was sent"))
  (when ghost-companion--timer (cancel-timer ghost-companion--timer))
  (let* ((activity (ghost-companion--activity))
         (changes (ghost-companion--changes (or look activity)))
         (parts (delq nil (list look activity (car changes))))
         (whole (string-join parts "\n"))
         (text (ghost-companion--fit whole))
         (batch (list :id (secure-hash 'md5 (format "%s %s %s" (current-time) (emacs-pid) (random)))
                      :text text
                      :dir (or dir (alist-get 'root (car ghost-companion--session)))
                      :selection (car ghost-companion--session)
                      :files ghost-companion--files
                      :look (and look t)
                      :events ghost-companion--events
                      :omitted ghost-companion--omitted
                      :eligible ghost-companion--eligible
                      ;; Cut short, the changes come again with the next.
                      :revisions (and (eq text whole) (cdr changes))
                      :retried nil)))
    (setq ghost-companion--timer nil
          ghost-companion--events nil ghost-companion--omitted 0
          ghost-companion--start nil ghost-companion--eligible nil)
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
    (if (eq (plist-get batch :files) ghost-companion--files)
        (ghost-companion--observe batch)
      (when (plist-get batch :look)
        (user-error "The ghost companion was dismissed; nothing was sent")))))

(defun ghost-companion--observe (batch)
  "Send BATCH with `ghost observe', under its ID, in its selection.
Sent again under that ID, the ghost still observes it once.  Return the
process, or nil when the CLI could not run."
  (let* ((default-directory (plist-get batch :dir))
         (process-environment (ghost--environment (plist-get batch :selection)))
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
      (when (eq (plist-get batch :files) ghost-companion--files)
        (ghost-companion--settle batch proc)))
    (when ghost-companion--session (ghost-companion--schedule))))

(defun ghost-companion--settle (batch proc)
  "Take how BATCH ended, sent by PROC: seen, turned away, failed or unknown.
The ghost saw one it remarked on or met with silence: only then are its
revisions the baselines.  A remark says nothing here: `*ghost*' shows
it from the watch.  Only a look says silence or busy."
  (let ((look (plist-get batch :look))
        (exit (process-exit-status proc)))
    (let-alist (process-get proc 'ghost-reply)
      (pcase (and (equal .type "observed") .status)
        ((or "remark" "silent")
         (ghost-companion--advance (plist-get batch :revisions))
         (when (and look (equal .status "silent"))
           (message "ghost: looked, nothing to say")))
        ("busy"
         (ghost-companion--keep batch)
         (when look (ghost-companion--busy)))
        ("failed"
         (message "ghost: the look failed: %s: %s" .failure.kind .failure.message))
        ;; The CLI refused it, and sent nothing.
        ((guard (eql exit 2))
         (message "ghost: %s"
                  (if .message
                      (format "the look failed: %s" .message)
                    (format "%s cannot observe; upgrade the ghost CLI" ghost-program))))
        ;; It may have arrived: under its ID, the ghost tells.
        ((guard (not (plist-get batch :retried)))
         (setq ghost-companion--again
               (cons (plist-put batch :retried t)
                     (+ (ghost-companion--now) ghost-companion--retry-delay))))
        (_ (message "ghost: the look failed: %s"
                    (or .message (process-get proc 'ghost-stderr) "no answer")))))))

(defun ghost-companion--keep (batch)
  "Keep the events of BATCH, which the ghost turned away, for the next.
Its window starts again, so the ghost is not asked more often than that."
  (setq ghost-companion--events (append ghost-companion--events (plist-get batch :events))
        ghost-companion--omitted (+ ghost-companion--omitted (plist-get batch :omitted))
        ghost-companion--eligible
        (take ghost-companion--event-count
              (seq-uniq (append ghost-companion--eligible (plist-get batch :eligible)))))
  (when (or ghost-companion--events ghost-companion--eligible)
    (setq ghost-companion--start (ghost-companion--now)))
  (ghost-companion--bound))

(defun ghost-companion--busy ()
  "Say the ghost was busy, so nothing was sent."
  (message "ghost: busy, nothing was sent; look again when it is idle"))

(provide 'ghost-companion)
;;; ghost-companion.el ends here
