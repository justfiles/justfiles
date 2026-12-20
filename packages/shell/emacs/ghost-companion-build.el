;;; ghost-companion-build.el -*- lexical-binding: t; -*-

(require 'ansi-color)
(require 'cl-lib)
(require 'ghost)

(declare-function ghost-companion--selection "ghost-companion")
(defvar ghost-companion--entry-limit)
(declare-function ghost-companion--cut "ghost-companion")
(declare-function ghost-companion--append "ghost-companion")
(declare-function ghost-companion--write-changes "ghost-companion")
(declare-function ghost-companion--origin "ghost-companion")
(defvar ghost-companion--session)
(declare-function ghost-companion--here-p "ghost-companion")

(defconst ghost-companion--command-limit 1000
  "Characters of the command of a build that are kept.")

(defvar compilation-arguments)

(defvar-local ghost-companion--job nil
  "The build that runs in this buffer, as (SESSION ORIGIN DIR COMMAND START FROM).
SESSION is what the companion collected when it saw the build start, in
DIR, whose origin was ORIGIN: its entry goes there, whatever is selected
when it ends.  Its output starts at START.  FROM is the buffer it was
started in, nil for one run again from this one.")

(defvar ghost-companion--from nil
  "As a build starts, (BUFFER . ARGUMENTS) of where `compile' was called.
ARGUMENTS is the `compilation-arguments' of BUFFER then: those of its
last build, when it is the buffer of one.")

(defvar-local ghost-companion--started nil
  "The build last seen to start here, as (ARGUMENTS CONVERSATION . ORIGIN).
ARGUMENTS is its `compilation-arguments', a list made anew for each
start, CONVERSATION the one it is of, nil when that was not told, and
ORIGIN where it ran.")
(put 'ghost-companion--started 'permanent-local t)

(defun ghost-companion--start-from (start &rest args)
  "Call START, `compilation-start', with ARGS, keeping where it is called.
`compilation-start-hook' runs in the buffer of the build, which does not
tell where it was started."
  (let ((ghost-companion--from (cons (current-buffer) compilation-arguments)))
    (apply start args)))

(defun ghost-companion--whose (origin)
  "Whose the build is that starts in this buffer, as (CONVERSATION ORIGIN . FROM).
It is of the conversation `ghost-ask' reaches from FROM, the buffer it
is started in, with all that is set there: such a build may be of the
file of that buffer alone.  Its ORIGIN is that of where it runs.  Run
again from its own buffer it stays of the conversation and origin it was
of, and FROM is nil.  That is forgotten when a build started here since
that was not seen, as while dismissed, and does not go for another
command given here: then this buffer is one as any other to start a
build in."
  (pcase-let* ((`(,from . ,last) ghost-companion--from)
	       (`(,seen ,kept . ,kept-origin) ghost-companion--started)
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
		    (ghost--conversation (ignore-errors (ghost--resolve))))))
	       (origin (if again kept-origin origin)))
    (setq ghost-companion--started (cons compilation-arguments (cons conversation origin)))
    (cons conversation (cons origin from))))

(defun ghost-companion--build-started (_process)
  "Note the build that starts in this buffer: where it runs, and whose it is."
  (with-demoted-errors "ghost: %S"
    (let ((dir (expand-file-name default-directory)))
      (when-let* (((eq major-mode 'compilation-mode))
		  (session ghost-companion--session)
		  ;; Resolve the build directory with the caller's KB, including
		  ;; buffer-local overrides that the compilation buffer lacks.
		  (origin (with-current-buffer (or (car ghost-companion--from) (current-buffer))
			    (ghost-companion--origin dir))))
	(pcase-let ((`(,conversation ,origin . ,from) (ghost-companion--whose origin)))
	  (when (and conversation
		     (equal conversation (ghost--conversation (ghost-companion--selection))))
	    ;; The changes come before the command that reads them.
	    (ghost-companion--write-changes)
	    (setq ghost-companion--job
		  (list session origin dir (car compilation-arguments) (point-max) from))))))))

(defun ghost-companion--build-finished (buffer outcome)
  "Write the entry of the build that ended in BUFFER, at the origin it started in.
Not one of a dismissed summon or an earlier session, nor one whose
buffer it was started from asks in another conversation by now."
  (with-demoted-errors "ghost: %S"
    (with-current-buffer buffer
      (pcase-let ((`(,session ,origin ,dir ,command ,start ,from) ghost-companion--job))
	(setq ghost-companion--job nil)
	(when (and session
		   (eq session ghost-companion--session)
		   (or (not (buffer-live-p from))
		       (with-current-buffer from
			 (ignore-errors (ghost-companion--here-p)))))
	  (ghost-companion--report-build origin dir command (string-trim outcome) start))))))

(defun ghost-companion--start-builds ()
  "Install hooks to log finished builds for the summoned companion."
  (advice-add 'compilation-start :around #'ghost-companion--start-from)
  (add-hook 'compilation-start-hook #'ghost-companion--build-started)
  (add-hook 'compilation-finish-functions #'ghost-companion--build-finished))

(defun ghost-companion--stop-builds ()
  "Remove the companion's build hooks."
  (advice-remove 'compilation-start #'ghost-companion--start-from)
  (remove-hook 'compilation-start-hook #'ghost-companion--build-started)
  (remove-hook 'compilation-finish-functions #'ghost-companion--build-finished))

(defun ghost-companion--report-build (origin dir command outcome start)
  "Write the `command' entry of a build that ended, which asks for a look.
At ORIGIN, where it started in DIR.  The changes it read were written as
it started: those made since follow it in the log."
  (ghost-companion--append 'command dir
			   (ghost-companion--result command outcome start)
			   :look t :origin origin :from "Build"))

(defun ghost-companion--build-output (start end limit)
  "Output between START and END without ANSI colours, cut in the middle to LIMIT.
Reads the buffer in chunks of at most LIMIT characters, stripping ANSI
sequences across chunk boundaries so visible text and omission counts
stay exact without copying a huge buffer whole."
  (let* ((ansi-color-context nil)
	 (head-limit (/ limit 2))
	 (tail-limit (- limit head-limit))
	 (pos start)
	 (total 0)
	 (head-len 0)
	 (head-parts nil)
	 (tail ""))
    (while (< pos end)
      (let* ((next (min end (+ pos limit)))
	     (raw (buffer-substring-no-properties pos next))
	     (clean (if (or ansi-color-context (string-search "\e" raw))
			(ansi-color-filter-apply raw)
		      raw))
	     (clen (length clean)))
	(setq pos next)
	(when (> clen 0)
	  (cl-incf total clen)
	  (when (< head-len limit)
	    (let ((take (min clen (- limit head-len))))
	      (push (if (= take clen) clean (substring clean 0 take)) head-parts)
	      (cl-incf head-len take)))
	  (cond
	   ((>= clen tail-limit)
	    (setq tail (substring clean (- clen tail-limit))))
	   ((> (+ (length tail) clen) tail-limit)
	    (setq tail (concat (substring tail (- (+ (length tail) clen) tail-limit))
			       clean)))
	   (t
	    (setq tail (concat tail clean)))))))
    (let ((all-head (apply #'concat (nreverse head-parts))))
      (if (<= total limit)
	  all-head
	(let* ((head (substring all-head 0 head-limit))
	       (head-nl (cl-position ?\n head :from-end t))
	       (head-lines (and head-nl (> head-nl (/ head-limit 2))))
	       (head-end (if head-lines (1+ head-nl) head-limit))
	       (tail-nl (cl-position ?\n tail))
	       (tail-lines (and tail-nl (< tail-nl (/ tail-limit 2))))
	       (tail-start (if tail-lines (1+ tail-nl) 0))
	       (omitted (- total head-end (- tail-limit tail-start))))
	  (format "%s%s[Omitted: %d %s.]\n%s"
		  (substring head 0 head-end)
		  (if head-lines "" "\n")
		  omitted
		  (if (= omitted 1) "character" "characters")
		  (substring tail tail-start)))))))

(defun ghost-companion--result (command outcome start)
  "What the build of this buffer said, as text for a `command' log entry.
The text has COMMAND, OUTCOME and the output.  OUTCOME is how Emacs says
it ended, of the command as a whole: which of its steps ran is for the
output to tell.  The output starts at START and ends where Emacs wrote
that it ended; colours are left out of it.  Output over
`ghost-companion--entry-limit' characters is cut in the middle, keeping
head and tail with a count of what is left out."
  (save-restriction
    (widen)
    (let* ((start (min start (point-max)))
	   (end (or (text-property-any start (point-max) 'compilation-handle-exit t)
		    (point-max)))
	   (head (format "$ %s\n%s"
			 (ghost-companion--cut command ghost-companion--command-limit)
			 outcome)))
      (if (= start end)
	  ;; A blank line is output.
	  (concat head ", without output")
	(concat head "\n"
		(ghost-companion--build-output start end ghost-companion--entry-limit))))))

(provide 'ghost-companion-build)
