;;; ghost-companion-build.el -*- lexical-binding: t; -*-

(require 'ansi-color)
(require 'cl-lib)
(require 'ghost)

(declare-function ghost-companion--selection "ghost-companion")
(defvar ghost-companion--event-limit)
(declare-function ghost-companion--cut "ghost-companion")
(declare-function ghost-companion--saved "ghost-companion")
(declare-function ghost-companion--within-p "ghost-companion")
(declare-function ghost-companion--here-p "ghost-companion")

(defconst ghost-companion--command-limit 1000
  "Characters of the command of a build that are kept.")

(defvar compilation-arguments)

(defvar-local ghost-companion--job nil
  "The build that runs in this buffer, as (EMIT DIR COMMAND START SAVED FROM).
EMIT is of the source that saw it start, in DIR.  Its output starts at
START, and SAVED is the followed files as saved when it started.  FROM
is the buffer it was started in, nil for one run again from this one.")

(defvar ghost-companion--from nil
  "As a build starts, (BUFFER . ARGUMENTS) of where `compile' was called.
ARGUMENTS is the `compilation-arguments' of BUFFER then: those of its
last build, when it is the buffer of one.")

(defvar-local ghost-companion--started nil
  "The build last seen to start in this buffer, as (ARGUMENTS . CONVERSATION).
ARGUMENTS is its `compilation-arguments', a list made anew for each
start, and CONVERSATION the one it is of, nil when that was not told.")
(put 'ghost-companion--started 'permanent-local t)

(defun ghost-companion--start-from (start &rest args)
  "Call START, `compilation-start', with ARGS, keeping where it is called.
`compilation-start-hook' runs in the buffer of the build, which does not
tell where it was started."
  (let ((ghost-companion--from (cons (current-buffer) compilation-arguments)))
    (apply start args)))

(defun ghost-companion--whose ()
  "Whose the build is that starts in this buffer, as (CONVERSATION . FROM).
It is of the conversation `ghost-ask' reaches from FROM, the buffer it
is started in, with all that is set there: such a build may be of the
file of that buffer alone.  Run again from its own buffer it stays of
the conversation it was of, and FROM is nil.  That is forgotten when a
build started here since that was not seen, as while dismissed, and
does not go for another command given here: then this buffer is one as
any other to start a build in."
  (pcase-let* ((`(,from . ,last) ghost-companion--from)
               (`(,seen . ,kept) ghost-companion--started)
               ;; The same command, not another one given in this buffer.
               (again (and seen (eq from (current-buffer)) (eq last seen)
                           (equal compilation-arguments seen)))
               (from (cond (again nil)
                           ((buffer-live-p from) from)
                           (t (current-buffer))))
               (conversation
                (if again
                    kept
                  (with-current-buffer from
                    (ignore-errors (ghost--resolve))))))
    (setq ghost-companion--started (cons compilation-arguments conversation))
    (cons conversation from)))

(defun ghost-companion--build-started (emit _process)
  (with-demoted-errors "ghost: %S"
    (let ((dir (expand-file-name default-directory)))
      (when (and (eq major-mode 'compilation-mode) (ghost-companion--within-p dir))
        (pcase-let ((`(,conversation . ,from) (ghost-companion--whose)))
          (when (and conversation (equal conversation (ghost-companion--selection)))
            (setq ghost-companion--job
                  (list emit dir (car compilation-arguments) (point-max)
                        (ghost-companion--saved) from))))))))

(defun ghost-companion--build-finished (buffer outcome)
  (with-demoted-errors "ghost: %S"
    (with-current-buffer buffer
      (pcase-let ((`(,emit ,dir ,command ,start ,saved ,from) ghost-companion--job))
        (setq ghost-companion--job nil)
        (when (and emit
                   (or (not (buffer-live-p from))
                       (with-current-buffer from (ghost-companion--here-p))))
          (ghost-companion--report-build emit dir command (string-trim outcome)
                                         start saved))))))

(defun ghost-companion--compilation (emit)
  (let ((started (apply-partially #'ghost-companion--build-started emit)))
    (advice-add 'compilation-start :around #'ghost-companion--start-from)
    (add-hook 'compilation-start-hook started)
    (add-hook 'compilation-finish-functions #'ghost-companion--build-finished)
    (lambda ()
      (advice-remove 'compilation-start #'ghost-companion--start-from)
      (remove-hook 'compilation-start-hook started)
      (remove-hook 'compilation-finish-functions #'ghost-companion--build-finished))))

(defun ghost-companion--report-build (emit dir command outcome start saved)
  (pcase-let ((`(,text ,head ,rest) (ghost-companion--result command outcome start)))
    (funcall emit dir text :saved saved :command (secure-hash 'md5 command)
             :failed (unless (equal outcome "finished") outcome)
             :head head :rest rest)))

(defun ghost-companion--result (command outcome start)
  "What the build of this buffer said, as (TEXT HEAD . REST).
TEXT has COMMAND, OUTCOME and the output, which comes after its first
HEAD characters.  OUTCOME is how Emacs says it ended, of the command as
a whole: which of its steps ran is for the output to tell.  The output
starts at START and ends where Emacs wrote that it ended; colours are
left out of it.  Of a long one TEXT has the start, as much as an event
holds, and REST is how many characters more there are.  No more of it is
copied, however much was printed."
  (save-restriction
    (widen)
    (let* ((start (min start (point-max)))
           (end (or (text-property-any start (point-max) 'compilation-handle-exit t)
                    (point-max)))
           (head (format "$ %s\n%s"
                         (ghost-companion--cut command ghost-companion--command-limit)
                         outcome))
           (room (- ghost-companion--event-limit (length head) 1))
           (more (- end start room))
           (ansi-color-context nil)
           (output (ansi-color-filter-apply
                    (buffer-substring-no-properties start (min end (+ start room))))))
      (cond
       ;; A blank line is output.
       ((= start end) (list (concat head ", without output") (length head)))
       ((<= more 0) (list (concat head "\n" output) (length head)))
       (t (list (concat head "\n" output) (length head) more))))))

(provide 'ghost-companion-build)
