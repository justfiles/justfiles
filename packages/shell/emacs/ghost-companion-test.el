;;; ghost-companion-test.el --- Tests for ghost-companion.el -*- lexical-binding: t; -*-

;; Run from this directory, with ghost.el's tests too:
;;   emacs -Q --batch -L . -l ghost-companion-test.el -f ert-run-tests-batch-and-exit

;;; Code:

(require 'cl-lib)
(require 'compile)
(require 'ert)
(require 'ghost-companion)
(require 'ghost-test)

(defvar ghost-companion-test--messages nil
  "What the code under test echoed, newest first.")

(defvar ghost-companion-test--bin nil
  "The directory of the fake `ghost', where it logs.")

(defvar ghost-companion-test--now 0
  "The fake time, in seconds.")

(defvar ghost-companion-test--input -1000
  "The fake time of the user's last input.")

(defvar ghost-companion-test--timers nil
  "The companion's timers on the fake clock, as (TIMER DUE FUNCTION . ARGS).")

(defvar ghost-companion-test--emit nil
  "The callback the source `test' was last started with.")

(defvar ghost-companion-test--stops 0
  "How often the source `test' was stopped.")

(defvar ghost-companion-test--builds nil
  "The buffers of the builds the test started.")

(defconst ghost-companion-test--silent
  "{\"type\":\"observed\",\"id\":\"o\",\"status\":\"silent\"}")

(defconst ghost-companion-test--remark
  "{\"type\":\"observed\",\"id\":\"o\",\"status\":\"remark\",\"text\":\"Try x.\"}")

(defconst ghost-companion-test--busy
  "{\"type\":\"observed\",\"id\":\"o\",\"status\":\"busy\"}")

(defun ghost-companion-test--program (dir)
  "A fake `ghost' in DIR.  `observe' logs its cwd, environment and stdin in DIR.
Each call adds its arguments to observe.calls.  It waits for the file
GHOST_TEST_WAIT names when set, then prints GHOST_TEST_REPLY and
GHOST_TEST_STDERR, and exits with GHOST_TEST_EXIT.  `watch' sleeps."
  (let ((program (expand-file-name "ghost" dir)))
    (with-temp-file program
      (insert "#!/bin/sh\n"
              "dir=$(dirname \"$0\")\n"
              "[ \"$1\" = watch ] && exec sleep 30\n"
              "[ \"$1\" = observe ] || exit 0\n"
              "printf '%s\\n' \"$@\" > \"$dir/observe.args\"\n"
              "echo \"$*\" >> \"$dir/observe.calls\"\n"
              "pwd -P > \"$dir/observe.cwd\"\n"
              "env | grep '^GHOST_AGENT=' > \"$dir/observe.env\"\n"
              "cat > \"$dir/observe.in\"\n"
              "if [ -n \"$GHOST_TEST_WAIT\" ]; then\n"
              "  while [ ! -e \"$GHOST_TEST_WAIT\" ]; do sleep 0.05; done\n"
              "fi\n"
              "[ -n \"$GHOST_TEST_REPLY\" ] && printf '%s\\n' \"$GHOST_TEST_REPLY\"\n"
              "[ -n \"$GHOST_TEST_STDERR\" ] && printf '%s\\n' \"$GHOST_TEST_STDERR\" >&2\n"
              "exit ${GHOST_TEST_EXIT:-0}\n"))
    (set-file-modes program #o755)
    program))

(defun ghost-companion-test--source (emit)
  "The starter of the source `test': keep EMIT, and count the stops."
  (setq ghost-companion-test--emit emit)
  (lambda () (cl-incf ghost-companion-test--stops)))

(defmacro ghost-companion-test--with (&rest body)
  "Run BODY with a fake `ghost', a project at `root' and a file of it in `source'.
The companion is summoned there, as agent ada; `bin' is the fake's
directory.  Its clock is fake: `ghost-companion-test--at' moves it.
Edits are context, and the source `test' may cause a batch."
  (declare (indent 0))
  `(let* ((bin (file-name-as-directory (file-truename (make-temp-file "ghost-bin" t))))
          (root (file-name-as-directory (file-truename (make-temp-file "ghost-project" t))))
          (ghost-companion-test--bin bin)
          (ghost-program (ghost-companion-test--program bin))
          (ghost-root root)
          (ghost-home bin)
          (ghost-agent "ada")
          (process-environment (copy-sequence process-environment))
          (ghost-companion-mode nil)
          (ghost-companion--session nil)
          (ghost-companion--process nil)
          (ghost-companion--starters
           (cons (cons 'test #'ghost-companion-test--source) ghost-companion--starters))
          (ghost-companion-sources '((buffer-edit . context) (test . observe)))
          (ghost-companion-observation-window 10)
          (ghost-companion-quiet-period 3)
          (ghost-companion-log-file nil)
          (ghost-selection-change-hook nil)
          (ghost-companion-test--messages nil)
          (ghost-companion-test--now 0)
          (ghost-companion-test--input -1000)
          (ghost-companion-test--timers nil)
          (ghost-companion-test--emit nil)
          (ghost-companion-test--stops 0)
          (ghost-companion-test--builds nil)
          (run-at-time (symbol-function 'run-at-time))
          (cancel-timer (symbol-function 'cancel-timer))
          (saved-activity (when-let* ((buf (get-buffer "*ghost-activity*")))
                            (with-current-buffer buf
                              (rename-buffer (generate-new-buffer-name " *ghost-activity-saved*")))
                            buf))
          (source (find-file-noselect (expand-file-name "count.c" root))))
     (ghost-companion-test--env)
     (unwind-protect
         (ghost-test--with-transcript
          (cl-letf (((symbol-function 'message)
                     (lambda (format &rest args)
                       (when format
                         (push (apply #'format-message format args)
                               ghost-companion-test--messages))))
                    ((symbol-function 'project-current) #'ignore)
                    ((symbol-function 'process-lines)
                     (lambda (_program command)
                       (if (equal command "name")
                           '("ghost")
                         (should (equal command "context"))
                         (list (json-encode
                              `((runtime . ,(concat "/run/" (getenv "GHOST_AGENT")))
                                (agent . ,(getenv "GHOST_AGENT"))
                                (root . ,(getenv "GHOST_WORKSPACE"))
                                (home . ,(getenv "GHOST_HOME"))))))))
                    ((symbol-function 'ghost-companion--now)
                     (lambda () ghost-companion-test--now))
                    ((symbol-function 'ghost-companion--idle)
                     (lambda () (- ghost-companion-test--now ghost-companion-test--input)))
                    ((symbol-function 'run-at-time)
                     (lambda (time repeat function &rest args)
                       (if (eq function 'ghost-companion--tick)
                           (let ((timer (timer-create)))
                             (push `(,timer ,(+ ghost-companion-test--now time) ,function ,@args)
                                   ghost-companion-test--timers)
                             timer)
                         (apply run-at-time time repeat function args))))
                    ((symbol-function 'cancel-timer)
                     (lambda (timer)
                       (setq ghost-companion-test--timers
                             (assq-delete-all timer ghost-companion-test--timers))
                       (funcall cancel-timer timer))))
            (unwind-protect
                (progn
                  (with-current-buffer source
                    (dotimes (i 60) (insert (format "line %d\n" (1+ i))))
                    (save-buffer 0)
                    (goto-char (point-min))
                    (ghost-companion-mode 1))
                  (setq ghost-companion-test--messages nil)
                  ,@body)
              (when (process-live-p ghost-companion--process)
                (delete-process ghost-companion--process))
              (ghost-companion-mode -1)
              (dolist (buffer ghost-companion-test--builds)
                (when (get-buffer-process buffer)
                  (delete-process (get-buffer-process buffer)))
                (kill-buffer buffer)))))
       (when-let* ((activity (get-buffer "*ghost-activity*")))
         (kill-buffer activity))
       (when (buffer-live-p saved-activity)
         (with-current-buffer saved-activity
           (rename-buffer "*ghost-activity*")))
       (with-current-buffer source (set-buffer-modified-p nil))
       (kill-buffer source)
       (delete-directory bin t)
       (delete-directory root t))))

(defun ghost-companion-test--env (&rest env)
  "Have the next `ghost observe' end as ENV says, a plist of GHOST_TEST_ variables."
  (dolist (var '("GHOST_TEST_WAIT" "GHOST_TEST_REPLY" "GHOST_TEST_STDERR" "GHOST_TEST_EXIT"))
    (setenv var nil))
  (while env
    (setenv (concat "GHOST_TEST_" (upcase (substring (symbol-name (pop env)) 1)))
            (pop env))))

(defun ghost-companion-test--look (&rest env)
  "Look from the current buffer, to end as ENV says.  Return the look's process."
  (apply #'ghost-companion-test--env env)
  (ghost-companion-look)
  ghost-companion--process)

(defun ghost-companion-test--wait (proc)
  "Wait until PROC ended and its sentinel ran."
  (let ((ended nil) (deadline (+ (float-time) 10)))
    (add-function :after (process-sentinel proc) (lambda (&rest _) (setq ended t)))
    (while (and (not ended) (< (float-time) deadline))
      (accept-process-output nil 0.05))
    (should ended)))

(defun ghost-companion-test--at (time)
  "Move the fake clock to TIME, running the companion's timers due on the way."
  (let (due)
    (while (setq due (car (sort (seq-filter (lambda (timer) (<= (nth 1 timer) time))
                                            ghost-companion-test--timers)
                                (lambda (a b) (< (nth 1 a) (nth 1 b))))))
      (setq ghost-companion-test--timers (delq due ghost-companion-test--timers)
            ghost-companion-test--now (nth 1 due))
      (apply (nth 2 due) (nthcdr 3 due))))
  (setq ghost-companion-test--now time))

(defun ghost-companion-test--type (time text)
  "At TIME on the fake clock, type TEXT at point in the current buffer."
  (ghost-companion-test--at time)
  (setq ghost-companion-test--input time)
  (insert text))

(defun ghost-companion-test--batch (time)
  (let (sent)
    (cl-letf (((symbol-function 'ghost-companion--observe)
	       (lambda (batch) (should-not sent) (setq sent batch))))
      (ghost-companion-test--at time))
    (should sent)
    (ghost-companion--settle sent '((type . "observed") (status . "silent")) 0 nil)
    (ghost-companion--schedule)
    (plist-get sent :text)))

(defun ghost-companion-test--deliver (time &rest env)
  "Move the fake clock to TIME, when a batch goes out, to end as ENV says.
Return the batch, once its outcome is taken."
  (apply #'ghost-companion-test--env env)
  (let ((old ghost-companion--process))
    (ghost-companion-test--at time)
    ;; It may have ended by now; its sentinel has not run.
    (should (processp ghost-companion--process))
    (should-not (eq ghost-companion--process old)))
  (ghost-companion-test--wait ghost-companion--process)
  (ghost-companion-test--file ghost-companion-test--bin "observe.in"))

(defun ghost-companion-test--summon (&rest sources)
  "Summon the ghost anew from the current buffer, with SOURCES listed."
  (ghost-companion-mode -1)
  (setq ghost-companion-sources sources)
  (ghost-companion-mode 1))

(defun ghost-companion-test--start (command &optional mode)
  "Start COMMAND as `compile' does, from the current buffer.  Return its process.
It runs in a buffer of its own, in MODE when given.  No buffer is saved
for it."
  (let* ((buffer (generate-new-buffer "*ghost-companion-test build*"))
         (compilation-ask-about-save nil)
         (compilation-save-buffers-predicate #'ignore)
         (compilation-always-kill t)
         (compilation-buffer-name-function (lambda (_mode) (buffer-name buffer))))
    (push buffer ghost-companion-test--builds)
    (get-buffer-process (if mode
                            (compilation-start command mode)
                          (compile command)))))

(defun ghost-companion-test--end (proc)
  "Wait until the build PROC ended, and Emacs took note."
  (let ((deadline (+ (float-time) 30)))
    (while (and (memq proc compilation-in-progress) (< (float-time) deadline))
      (accept-process-output nil 0.05))
    (should-not (memq proc compilation-in-progress))))

(defun ghost-companion-test--build (command &optional mode)
  "Run COMMAND to its end, as `ghost-companion-test--start' does."
  (ghost-companion-test--end (ghost-companion-test--start command mode)))

(defun ghost-companion-test--gated (gate output)
  "A command that prints OUTPUT once the file GATE exists."
  (format "while [ ! -e %s ]; do sleep 0.05; done; echo %s"
          (shell-quote-argument gate) output))

(defun ghost-companion-test--file (dir name)
  "The contents of NAME in DIR."
  (with-temp-buffer
    (insert-file-contents (expand-file-name name dir))
    (buffer-string)))

(defun ghost-companion-test--count (regexp)
  "How often REGEXP matches the visible text of `*ghost*'."
  (let ((text (ghost-test--text)) (count 0) (start 0))
    (while (string-match regexp text start)
      (setq count (1+ count) start (match-end 0)))
    count))

(ert-deftest ghost-companion-test-summons-to-the-project-without-a-look ()
  (ghost-companion-test--with
    (should ghost-companion-mode)
    (should (eq (ghost-companion--selection) ghost--selection))
    (should (equal (alist-get 'root ghost--selection) root))
    (should (equal (alist-get 'agent ghost--selection) "ada"))
    ;; Summoning resolved the selection, and observed nothing.
    (should-not ghost-companion--process)
    (should-not (file-exists-p (expand-file-name "observe.in" bin)))
    (should-not (get-buffer-window "*ghost*" t))
    ;; Its watch runs hidden for as long, to tell of a reset when it happens.
    (let ((watch ghost--watch))
      (should (process-live-p watch))
      (ghost--idle)
      (should (process-live-p watch))
      (should ghost--idle-timer)
      (ghost-companion-mode -1)
      (should-not ghost-keep-watch-functions)
      (ghost--idle)
      (should-not (process-live-p watch)))
    ;; Killing `*ghost*' ends its watch: a summoned companion starts another.
    (with-current-buffer source (ghost-companion-mode 1))
    (kill-buffer "*ghost*")
    (should-not ghost--watch)
    (accept-process-output nil 0.05)
    (should (process-live-p ghost--watch))
    (should-not (get-buffer-window "*ghost*" t))
    (ghost-companion-mode -1)
    (kill-buffer "*ghost*")
    (accept-process-output nil 0.05)
    (should-not ghost--watch)
    (should-not ghost-companion--session)
    (should-not (memq #'ghost-companion--selection-changed ghost-selection-change-hook))
    (should-not (memq #'ghost-companion--snapshot ghost-snapshot-functions))
    (should-not (memq #'ghost-companion--before-change (default-value 'before-change-functions)))
    (with-current-buffer source
      (should-error (ghost-companion-look) :type 'user-error))))

(ert-deftest ghost-companion-test-is-not-summoned-from-a-remote-buffer ()
  (ghost-companion-test--with
    (ghost-companion-mode -1)
    (with-temp-buffer
      (setq default-directory "/ssh:example:/src/")
      (should-error (ghost-companion-mode 1) :type 'user-error)
      ;; Not even with a local workspace pinned.
      (let ((ghost--pinned root))
        (should-error (ghost-companion-mode 1) :type 'user-error)))
    (should-not ghost-companion-mode)
    (should-not ghost-companion--session)))

(ert-deftest ghost-companion-test-looks-only-at-files-of-the-project ()
  (ghost-companion-test--with
    (let ((outside (make-temp-file "ghost-outside" nil ".c")))
      (unwind-protect
          (progn
            (with-temp-buffer
              (should-error (ghost-companion-look) :type 'user-error))
            (with-current-buffer (find-file-noselect outside)
              (unwind-protect
                  (should-error (ghost-companion-look) :type 'user-error)
                (kill-buffer)))
            (with-current-buffer (ghost--buffer)
              (should-error (ghost-companion-look) :type 'user-error))
            ;; A file of a project nested in it belongs to another workspace.
            (let ((nested (expand-file-name "vendor/" root)))
              (make-directory nested)
              (cl-letf (((symbol-function 'project-current)
                         (lambda (&rest _)
                           (when (file-in-directory-p default-directory nested)
                             (cons 'transient nested)))))
                (with-current-buffer (find-file-noselect (expand-file-name "lib.c" nested))
                  (unwind-protect
                      (progn
                        (should-error (ghost-companion-look) :type 'user-error)
                        ;; And again: finding where it belongs selected nothing.
                        (should-error (ghost-companion-look) :type 'user-error))
                    (kill-buffer))))))
        (delete-file outside)))
    ;; An agent set for this buffer since: `ghost-ask' would go elsewhere.
    (with-current-buffer source
      (setq-local ghost-agent "bob")
      (unwind-protect
          (should-error (ghost-companion-look) :type 'user-error)
        (kill-local-variable 'ghost-agent))
      (should ghost-companion-mode))
    (should-not ghost-companion--process)
    (should-not (file-exists-p (expand-file-name "observe.in" bin)))))

(ert-deftest ghost-companion-test-sends-the-lines-around-point-with-unsaved-text ()
  (ghost-companion-test--with
    (with-current-buffer source
      (goto-char (point-min))
      (forward-line 29)
      (insert "  n++;\n")
      (forward-line -1)
      (ghost-companion-test--wait
       (ghost-companion-test--look :reply ghost-companion-test--silent))
      (should (buffer-modified-p)))
    (let ((batch (ghost-companion-test--file bin "observe.in")))
      (should (string-prefix-p
               (concat (format "[%s] look /\n"
                               (format-time-string "%H:%M:%S" ghost-companion-test--now))
                       "The user invited a look in Emacs.  "
                       "From Emacs: /count.c, line 30 (unsaved changes)\n\n"
                       "The excerpt is the buffer's text, with changes not yet saved.\n\n"
                       "From /count.c, lines 10-50:\n\n```c\nline 10\n")
               batch))
      (should (string-match-p "line 29\n  n\\+\\+;\nline 30\n" batch))
      (should-not (string-match-p "line 9\n\\|line 50" batch))
      ;; Then how the file changed since summon.
      (should (string-suffix-p
               (concat "line 49\n```\n\n"
                       "/count.c changed since summon, with changes not yet saved:\n\n"
                       "```diff\n@@ -27,6 +27,7 @@\n line 27\n line 28\n line 29\n"
                       "+  n++;\n line 30\n line 31\n line 32\n```\n")
               batch)))
    (should (string-match-p "\\`observe\n--json\n--id\n[0-9a-f]+\n\\'"
                            (ghost-companion-test--file bin "observe.args")))
    (should (equal (ghost-companion-test--file bin "observe.cwd") (concat (directory-file-name root) "\n")))
    (should (equal (ghost-companion-test--file bin "observe.env") "GHOST_AGENT=ada\n"))
    (should (equal ghost-companion-test--messages '("ghost: looked, nothing to say")))
    ;; Silence shows nothing in `*ghost*', which stays hidden.
    (should-not (get-buffer-window "*ghost*" t))
    (should (equal (ghost-test--text) ""))
    (should-not ghost--unseen)))

(ert-deftest ghost-companion-test-sends-the-region-bounded ()
  (ghost-companion-test--with
    (let ((transient-mark-mode t))
      (with-current-buffer source
        (goto-char (point-min))
        (forward-line 2)
        (push-mark (point) t t)
        (forward-line 2)
        (ghost-companion-test--wait
         (ghost-companion-test--look :reply ghost-companion-test--silent))
        (should-not (use-region-p))
        (should (string-suffix-p
                 "From /count.c, lines 3-4:\n\n```c\nline 3\nline 4\n```\n"
                 (ghost-companion-test--file bin "observe.in")))
        ;; Dismissed by a hook as the region goes: nothing is sent.
        (delete-file (expand-file-name "observe.in" bin))
        (push-mark (point-min) t t)
        (let ((deactivate-mark-hook (list (lambda () (ghost-companion-mode -1)))))
          (should-error (ghost-companion-look) :type 'user-error))
        (should-not ghost-companion--process)
        (should-not (file-exists-p (expand-file-name "observe.in" bin)))
        (ghost-companion-mode 1)
        ;; Dismissed by a hook as the watch makes `*ghost*': nothing is sent.
        (kill-buffer "*ghost*")
        (let ((ghost-transcript-mode-hook (list (lambda () (ghost-companion-mode -1)))))
          (should-error (ghost-companion-look) :type 'user-error))
        (should-not ghost-companion--process)
        (should-not (file-exists-p (expand-file-name "observe.in" bin)))
        (ghost-companion-mode 1)
        ;; A region too long for a look is cut at a line, and says so.
        (goto-char (point-max))
        (dotimes (_ 400) (insert (make-string 79 ?x) "\n"))
        (push-mark (point-min) t t)
        (ghost-companion-test--wait
         (ghost-companion-test--look :reply ghost-companion-test--silent))
        (let ((batch (ghost-companion-test--file bin "observe.in")))
          (should (string-match-p "lines 1-254:\n" batch))
          (should (string-match "```\n\n\\[Omitted: the rest of the region, after line 254\\.\\]\n\n/count\\.c changed"
                                batch))
          (should (< (match-beginning 0) (+ ghost-companion--limit 400)))
          ;; As is the diff of what was typed.
          (should (string-match-p "\n\\[Omitted: [0-9]+ more characters\\.\\]\n```\n\\'" batch))
          (should (< (length batch) (+ (* 2 ghost-companion--limit) 800))))))))

(ert-deftest ghost-companion-test-keeps-point-in-a-long-excerpt ()
  (ghost-companion-test--with
    (with-current-buffer source
      (let ((note (format "\n[Omitted: what lies beyond these %d characters around point.]\n"
                          ghost-companion--limit)))
        ;; Long lines before point: the excerpt still holds point's line.
        (goto-char (point-min))
        (forward-line 30)
        (dotimes (_ 20) (insert (make-string 999 ?x) "\n"))
        (insert "HERE\n")
        (forward-line -1)
        (ghost-companion-test--wait
         (ghost-companion-test--look :reply ghost-companion-test--silent))
        (let ((batch (ghost-companion-test--file bin "observe.in")))
          (should (string-match-p "line 51 (unsaved changes)" batch))
          (should (string-match-p "lines 43-71:\n\n```c\n\\(x\\{999\\}\n\\)\\{8\\}HERE\nline 31\n" batch))
          (should (string-search (concat "line 50\n```\n" note "\n/count.c changed since summon") batch)))
        ;; Far into one long line, the characters around point.
        (erase-buffer)
        (insert (make-string 30000 ?a) "HERE" (make-string 30000 ?b))
        (goto-char 30001)
        (ghost-companion-test--wait
         (ghost-companion-test--look :reply ghost-companion-test--silent))
        (let ((batch (ghost-companion-test--file bin "observe.in")))
          (should (string-match-p "line 1:\n\n```c\na\\{8000\\}HEREb\\{7996\\}\n```\n" batch))
          (should (string-search (concat note "\n/count.c changed since the last observation") batch)))))))

(ert-deftest ghost-companion-test-tells-the-outcomes-apart ()
  (ghost-companion-test--with
    (with-current-buffer source
      (pcase-dolist (`(,reply ,exit ,stderr ,said ,again)
                     `((,ghost-companion-test--remark nil nil nil)
                       (,ghost-companion-test--silent nil nil "ghost: looked, nothing to say")
                       (,ghost-companion-test--busy
                        "3" nil "ghost: busy, nothing was sent; look again when it is idle")
                       ("{\"type\":\"observed\",\"id\":\"o\",\"status\":\"failed\",\"failure\":{\"kind\":\"model\",\"message\":\"boom\"}}"
                        "1" nil "ghost: the look failed: model: boom")
                       ;; Refused by the CLI, which sent nothing.
                       ("{\"type\":\"error\",\"message\":\"an observation batch must be UTF-8\"}"
                        "2" nil "ghost: the look failed: an observation batch must be UTF-8")
                       (nil "2" "usage: ghost COMMAND"
                            "ghost: .*ghost cannot observe; upgrade the ghost CLI")
                       ;; It may have arrived: said after it was sent once more.
                       ("{\"type\":\"error\",\"message\":\"not a request\"}"
                        "1" nil "ghost: the look failed: not a request" t)
                       (nil "1" "ghost: no daemon" "ghost: the look failed: no daemon" t)))
        (setq ghost-companion-test--messages nil)
        (ghost-companion-test--wait
         (ghost-companion-test--look :reply reply :exit exit :stderr stderr))
        (when again
          (should-not ghost-companion-test--messages)
          (should-error (ghost-companion-look) :type 'user-error)
          (ghost-companion-test--at (+ ghost-companion-test--now ghost-companion--retry-delay))
          (ghost-companion-test--wait ghost-companion--process))
        (should-not ghost-companion--process)
        (should-not ghost-companion--again)
        ;; Nothing was drawn, so nothing is unseen.
        (should-not ghost--unseen)
        (if said
            (progn (should (= (length ghost-companion-test--messages) 1))
                   (should (string-match-p (concat "\\`" said "\\'")
                                           (car ghost-companion-test--messages))))
          (should-not ghost-companion-test--messages)))
      ;; The remark printed by `ghost observe' is not drawn: the watch draws it.
      (should (equal (ghost-test--text) ""))
      ;; A CLI that is not there.
      (setq ghost-companion-test--messages nil)
      (let ((ghost-program (expand-file-name "missing" bin)))
        (ghost-companion-look))
      (should-not ghost-companion--process)
      (should (string-match-p "\\`ghost: cannot look: .*missing is unavailable"
                              (car ghost-companion-test--messages)))
      ;; Busy before sending: an ask goes first, and nothing is sent.
      (delete-file (expand-file-name "observe.in" bin))
      (setq ghost-companion-test--messages nil)
      (let ((ghost--asks 1)) (ghost-companion-look))
      (let ((ghost--status '((busy . t) (observing . t)))) (ghost-companion-look))
      (should (equal ghost-companion-test--messages
                     (make-list 2 "ghost: busy, nothing was sent; look again when it is idle")))
      (should-not (file-exists-p (expand-file-name "observe.in" bin)))
      ;; One look at a time.
      (let ((proc (ghost-companion-test--look :reply ghost-companion-test--silent
                                              :wait (expand-file-name "go" bin))))
        (should-error (ghost-companion-look) :type 'user-error)
        (should (eq ghost-companion--process proc))
        (write-region "" nil (expand-file-name "go" bin))
        (ghost-companion-test--wait proc)))))

(ert-deftest ghost-companion-test-drops-the-outcome-of-a-dismissed-look ()
  (ghost-companion-test--with
    (with-current-buffer source
      (let* ((silent ghost-companion-test--silent)
             (first (ghost-companion-test--look :reply silent
                                                :wait (expand-file-name "one" bin)))
	     (anchor (ghost-companion--selection)))
        ;; Dismissed and summoned again, with a look of its own.
        (ghost-companion-mode -1)
        (ghost-companion-mode 1)
	(should (equal (ghost-companion--selection) anchor))
        (setq ghost-companion-test--messages nil)
        (let ((second (ghost-companion-test--look :reply silent
                                                  :wait (expand-file-name "two" bin))))
          (write-region "" nil (expand-file-name "one" bin))
          (ghost-companion-test--wait first)
          (should (eq ghost-companion--process second))
          (should-not ghost-companion-test--messages)
          (write-region "" nil (expand-file-name "two" bin))
          (ghost-companion-test--wait second)
          (should (equal ghost-companion-test--messages '("ghost: looked, nothing to say"))))
        ;; A switch of agent dismisses it; the look sent before stays ada's.
        (setq ghost-companion-test--messages nil)
        (delete-file (expand-file-name "one" bin))
        (let ((third (ghost-companion-test--look :reply silent
                                                 :wait (expand-file-name "one" bin))))
          (ghost-switch-agent "bob")
          (should-not ghost-companion-mode)
          (should (string-match-p "\\`Ghost: bob" (car ghost-companion-test--messages)))
          (should (string-match-p "dismissed" (cadr ghost-companion-test--messages)))
          (setq ghost-companion-test--messages nil)
          (write-region "" nil (expand-file-name "one" bin))
          (ghost-companion-test--wait third)
          (should-not ghost-companion-test--messages)
          (should (equal (ghost-companion-test--file bin "observe.env") "GHOST_AGENT=ada\n"))
          (should-error (ghost-companion-look) :type 'user-error))))))

(ert-deftest ghost-companion-test-shows-a-late-remark-once-without-taking-focus ()
  (ghost-companion-test--with
    (switch-to-buffer source)
    (delete-other-windows)
    (let* ((window (selected-window))
           (remark (ghost-test--entry :id 2 :kind "assistant" :text "Try x."
                                      :toolCalls []))
           (snapshot (ghost-test--snapshot
                      (ghost-test--entry :id 1 :kind "user" :text "Hi" :askId "a")
                      remark))
           (proc (ghost-companion-test--look :reply ghost-companion-test--remark
                                             :wait (expand-file-name "go" bin))))
      ;; The watch runs hidden, to bring the remark.
      (should (process-live-p ghost--watch))
      (should-not (get-buffer-window "*ghost*" t))
      (ghost--event (ghost-test--snapshot
                     (ghost-test--entry :id 1 :kind "user" :text "Hi" :askId "a")))
      (ghost--event '((type . "status") (status (busy . t) (observing . t) (queued . 0))))
      (should-not (ghost-test--activity))
      ;; Typing goes on while the ghost looks, and its remark shows as it arrives.
      (insert "int main")
      (ghost--event `((type . "entry") (entry . ,remark)))
      (insert "(void)")
      (should (eq (selected-window) window))
      (should (eq (window-buffer window) source))
      (should (looking-back "int main(void)" (line-beginning-position)))
      (should-not (get-buffer-window "*ghost*" t))
      (should ghost--unseen)
      (should (= (ghost-companion-test--count "ghost › Try x\\.") 1))
      ;; Read, and hidden again before `ghost observe' ends: it stays read.
      (ghost--seen)
      (write-region "" nil (expand-file-name "go" bin))
      (ghost-companion-test--wait proc)
      (should-not ghost--unseen)
      (ghost--event '((type . "status") (status (busy) (queued . 0))))
      (should-not ghost-companion-test--messages)
      (should-not (ghost-test--activity))
      ;; Replayed by a watch that starts again, it is still there once.
      (ghost--event snapshot)
      (should (= (ghost-companion-test--count "Try x\\.") 1))
      (ghost--show)
      (should (get-buffer-window "*ghost*"))
      (should (eq (selected-window) window))
      (should (= (ghost-companion-test--count "Try x\\.") 1))
      ;; "Why?" follows in the same conversation, the companion still there.
      (let (asked)
        (cl-letf (((symbol-function 'ghost--read-ask) (lambda (_prompt) "Why?"))
                  ((symbol-function 'ghost--ask)
                   (lambda (text _dir how &optional _context)
                     (setq asked (list text how ghost--selection)))))
          (ghost-ask))
	(should (equal asked (list "Why?" 'ask (ghost-companion--selection))))
        (should ghost-companion-mode)))))

(ert-deftest ghost-companion-test-starts-a-hidden-watch-and-sends-at-once ()
  (ghost-companion-test--with
    (with-current-buffer source
      (let ((proc (ghost-companion-test--look :reply ghost-companion-test--silent
                                              :wait (expand-file-name "go" bin))))
        (should (process-live-p ghost--watch))
        (should (process-live-p proc))
        (should-not (get-buffer-window "*ghost*" t))
        (write-region "" nil (expand-file-name "go" bin))
        (ghost-companion-test--wait proc)
        (should (file-exists-p (expand-file-name "observe.in" bin)))))))

(ert-deftest ghost-companion-test-keeps-a-hidden-watch-for-the-remark ()
  (ghost-companion-test--with
    (with-current-buffer source
      (let ((ghost-watch-idle-time 300))
        (ghost--ensure-watch)
        ;; Its idle time nearly up as the look goes out.
        (cancel-timer ghost--idle-timer)
        (setq ghost--idle-timer (run-at-time 1 nil #'ghost--idle))
        (let ((old ghost--idle-timer)
              (proc (ghost-companion-test--look :reply ghost-companion-test--silent
                                                :wait (expand-file-name "go" bin))))
          (should-not (memq old timer-list))
          (should (memq ghost--idle-timer timer-list))
          (should (> (float-time (time-subtract (timer--time ghost--idle-timer) nil)) 200))
          (write-region "" nil (expand-file-name "go" bin))
          (ghost-companion-test--wait proc))))))

(ert-deftest ghost-companion-test-is-dismissed-before-a-new-watch-starts ()
  (ghost-companion-test--with
    (should (string-prefix-p "●" (ghost--companion-indicator)))
    (cl-letf (((symbol-function 'ghost--visible-p) (lambda () t))
              ((symbol-function 'ghost--ensure-watch) (lambda () (error "No watch"))))
      (should-error (ghost--activate (cons '(agent . "bob") ghost--selection))))
    (should-not ghost-companion-mode)
    (should (string-empty-p (ghost--companion-indicator)))
    (with-current-buffer source
      (should-error (ghost-companion-look) :type 'user-error))
    (should-not ghost-companion--process)))

;;;; Sources

(ert-deftest ghost-companion-test-starts-listed-sources-and-stops-each-once ()
  (ghost-companion-test--with
    (let ((first ghost-companion-test--emit)
          (unlisted 0))
      ;; Registered and not listed, a source is not started.
      (ghost-companion-register-source 'unlisted (lambda (_emit) (cl-incf unlisted) #'ignore))
      (should first)
      (should (= ghost-companion-test--stops 0))
      (funcall first root "$ make")
      (should (equal (ghost-pending-events ghost-companion--pending) (list (make-ghost-event :name 'test :origin root :text "$ make"))))
      (should (ghost-pending-eligible ghost-companion--pending))
      ;; Dismissed, it is stopped, and what it still reports is dropped.
      (ghost-companion-mode -1)
      (should (= ghost-companion-test--stops 1))
      (should-not ghost-companion--running)
      (should-not ghost-companion-test--timers)
      (funcall first root "late")
      (should-not (ghost-pending-events ghost-companion--pending))
      (should-not (ghost-pending-start ghost-companion--pending))
      ;; Summoned again, it starts again; the old callback stays dead.
      (with-current-buffer source (ghost-companion-mode 1))
      (should-not (eq ghost-companion-test--emit first))
      (should (= unlisted 0))
      (funcall first root "late")
      (should-not (ghost-pending-start ghost-companion--pending))
      ;; Events from outside the project are ignored.
      (funcall ghost-companion-test--emit temporary-file-directory "elsewhere")
      (funcall ghost-companion-test--emit "/ssh:example:/src/" "remote")
      (should-not (ghost-pending-start ghost-companion--pending))
      ;; As are those from a project nested in it, another conversation.
      (let ((sub (expand-file-name "sub/" root))
            (nested (expand-file-name "vendor/" root)))
        (make-directory sub)
        (make-directory nested)
        (cl-letf (((symbol-function 'project-current)
                   (lambda (&rest _)
                     (cons 'transient
                           (if (file-in-directory-p default-directory nested) nested root)))))
          (funcall ghost-companion-test--emit nested "nested")
          (funcall ghost-companion-test--emit (expand-file-name "lib.c" nested) "nested")
	  (should-not (ghost-pending-start ghost-companion--pending))
          (funcall ghost-companion-test--emit sub "here")))
      (should (= (length (ghost-pending-events ghost-companion--pending)) 1))
      ;; A relative origin is where it was reported from.
      (let ((default-directory root))
        (funcall ghost-companion-test--emit "." "here too"))
      (should (equal (car (ghost-pending-events ghost-companion--pending))
		     (make-ghost-event :name 'test :origin (directory-file-name root) :text "here too")))
      (let ((default-directory temporary-file-directory))
        (funcall ghost-companion-test--emit "." "elsewhere"))
      (should (= (length (ghost-pending-events ghost-companion--pending)) 2))
      ;; As context it adds to a batch, and cannot cause one.
      (ghost-companion-mode -1)
      (setq ghost-companion-sources '((test . context)))
      (with-current-buffer source (ghost-companion-mode 1))
      (funcall ghost-companion-test--emit root "context")
      (should (= (length (ghost-pending-events ghost-companion--pending)) 1))
      (should-not (ghost-pending-eligible ghost-companion--pending))
      (ghost-companion-test--at 100)
      (should-not ghost-companion--process)
      ;; Taken off the list for another, it is stopped then, once, and the
      ;; other waits for the next summon.
      (should (= ghost-companion-test--stops 2))
      (setq ghost-companion-sources '((unlisted . observe)))
      (should (= ghost-companion-test--stops 3))
      (funcall ghost-companion-test--emit root "off")
      (should (= (length (ghost-pending-events ghost-companion--pending)) 1))
      (should (= unlisted 0))
      ;; Listed again, what was stopped stays stopped until the next summon.
      (setq ghost-companion-sources '((test . observe)))
      (funcall ghost-companion-test--emit root "listed again")
      (should (= (length (ghost-pending-events ghost-companion--pending)) 1))
      (should-not (ghost-pending-eligible ghost-companion--pending))
      (ghost-companion-mode -1)
      (should (= ghost-companion-test--stops 3))
      ;; Taken off the list in place, it is stopped at its next event.
      (setq ghost-companion-sources (list (cons 'test 'observe)))
      (with-current-buffer source (ghost-companion-mode 1))
      (setcdr (car ghost-companion-sources) nil)
      (should (= ghost-companion-test--stops 3))
      (funcall ghost-companion-test--emit root "off")
      (should-not (ghost-pending-start ghost-companion--pending))
      (should (= ghost-companion-test--stops 4))
      (ghost-companion-mode -1)
      (should (= ghost-companion-test--stops 4)))))

(ert-deftest ghost-companion-test-a-failing-source-does-not-stop-the-summon ()
  (ghost-companion-test--with
    (ghost-companion-mode -1)
    (ghost-companion-register-source 'broken (lambda (_emit) (error "No terminal")))
    (ghost-companion-register-source 'leaky (lambda (_emit) (lambda () (error "Gone"))))
    (setq ghost-companion-sources '((broken . observe) (leaky . observe) (test . observe)))
    (let ((debug-on-error nil))
      (with-current-buffer source (ghost-companion-mode 1))
      (should ghost-companion-mode)
      (should (equal (mapcar #'car ghost-companion--running) '(test leaky)))
      (ghost-companion-mode -1))
    (should-not ghost-companion-mode)
    (should-not ghost-companion--running)
    (should (= ghost-companion-test--stops 2))))

(ert-deftest ghost-companion-test-saves-are-a-source-to-opt-into ()
  (ghost-companion-test--with
    (with-current-buffer source
      ;; Off as it comes: a save is no activity.
      (ghost-companion-test--type 0 "x")
      (save-buffer 0)
      (should-not (ghost-pending-eligible ghost-companion--pending))
      (ghost-companion-test--at 100)
      (should-not ghost-companion--process)
      (ghost-companion-mode -1)
      (should-not (default-value 'after-save-hook))
      (setq ghost-companion-sources '((file-saved . observe)))
      (ghost-companion-mode 1)
      ;; An edit alone is nothing now, and a save may cause a batch.
      (ghost-companion-test--type 100 "y")
      (should-not (ghost-pending-start ghost-companion--pending))
      (save-buffer 0)
      (should (ghost-pending-eligible ghost-companion--pending))
      (let ((batch (ghost-companion-test--deliver 110 :reply ghost-companion-test--silent)))
        (should (equal batch
                       (concat "/count.c changed since summon:\n\n"
                               "```diff\n@@ -1,4 +1,4 @@\n-xline 1\n+xyline 1\n"
                               " line 2\n line 3\n line 4\n```\n"))))
      ;; A save of what the ghost saw has nothing to say.
      (set-buffer-modified-p t)
      (save-buffer 0)
      (should (ghost-pending-eligible ghost-companion--pending))
      (ghost-companion-test--at 200)
      (should-not ghost-companion--process)
      (should-not (ghost-pending-eligible ghost-companion--pending))
      (ghost-companion-mode -1)
      (should-not (default-value 'after-save-hook)))))

;;;; When a batch goes

(ert-deftest ghost-companion-test-sends-after-the-window-and-a-pause ()
  (ghost-companion-test--with
    (with-current-buffer source
      ;; Activity at 0 s, a result at 7 s and typing until 9 s: sent at 12 s.
      (ghost-companion-test--type 0 "a")
      (ghost-companion-test--at 7)
      (funcall ghost-companion-test--emit root "$ make\ncc count.c")
      (ghost-companion-test--type 8 "b")
      (ghost-companion-test--type 9 "c")
      (ghost-companion-test--at 10)
      (should-not ghost-companion--process)
      (ghost-companion-test--at 11.5)
      (should-not ghost-companion--process)
      (let ((batch (ghost-companion-test--deliver 12 :reply ghost-companion-test--silent)))
        (should (equal batch
                       (concat "Activity in Emacs, oldest first:\n\n"
                               "test, at /:\n\n```\n$ make\ncc count.c\n```\n\n"
                               "/count.c changed since summon, with changes not yet saved:\n\n"
                               "```diff\n@@ -1,4 +1,4 @@\n-line 1\n+abcline 1\n"
                               " line 2\n line 3\n line 4\n```\n"))))
      (should (equal (ghost-companion-test--file bin "observe.cwd")
                     (concat (directory-file-name root) "\n")))
      ;; Silence says nothing, and shows nothing.
      (should-not ghost-companion-test--messages)
      (should-not (get-buffer-window "*ghost*" t))
      (should-not ghost--unseen)
      ;; Nothing is left to send.
      (should-not ghost-companion-test--timers)
      (ghost-companion-test--at 100)
      (should-not ghost-companion--process))))

(ert-deftest ghost-companion-test-never-sends-while-typing-or-without-cause ()
  (ghost-companion-test--with
    (with-current-buffer source
      ;; Typing on and on holds a batch back.
      (funcall ghost-companion-test--emit root "$ make")
      (dotimes (second 60)
        (ghost-companion-test--type second "x")
        (should-not ghost-companion--process))
      (ghost-companion-test--at 61.5)
      (should-not ghost-companion--process)
      (should (string-match-p "\\`Activity in Emacs"
                              (ghost-companion-test--deliver
                               62 :reply ghost-companion-test--silent)))
      ;; Context alone causes none: edits, and a source listed as context.
      (setq ghost-companion-sources '((buffer-edit . context) (test . context)))
      (ghost-companion-test--type 100 "y")
      (funcall ghost-companion-test--emit root "$ ls")
      (should (ghost-pending-start ghost-companion--pending))
      (should-not ghost-companion-test--timers)
      (ghost-companion-test--at 500)
      (should-not ghost-companion--process)
      ;; Nor does activity with nothing to say: an edit taken back.
      (ghost-companion-mode -1)
      (setq ghost-companion-sources '((buffer-edit . observe)))
      (ghost-companion-mode 1)
      (ghost-companion-test--type 500 "z")
      (should (ghost-pending-eligible ghost-companion--pending))
      (ghost-companion-test--at 501)
      (setq ghost-companion-test--input 501)
      (delete-char -1)
      (ghost-companion-test--at 600)
      (should-not ghost-companion--process)
      (should-not (ghost-pending-eligible ghost-companion--pending))
      (should-not (ghost-pending-start ghost-companion--pending))
      (should-not ghost-companion-test--timers)
      ;; Only the first of them went.
      (should (= (length (split-string (ghost-companion-test--file bin "observe.calls")
                                       "\n" t))
                 1)))))

(ert-deftest ghost-companion-test-fills-the-next-batch-while-one-is-out ()
  (ghost-companion-test--with
    (with-current-buffer source
      (let ((go (expand-file-name "go" bin))
            (remark (ghost-test--entry :id 1 :kind "assistant" :text "Try x."
                                       :toolCalls [])))
        (ghost-companion-test--type 0 "one ")
        (funcall ghost-companion-test--emit root "first")
        (ghost-companion-test--env :reply ghost-companion-test--remark :wait go)
        (ghost-companion-test--at 10)
        (let ((first ghost-companion--process))
          (should (process-live-p first))
          (ghost--event (ghost-test--snapshot))
          ;; Typing goes on while the ghost looks, and its remark shows as
          ;; it arrives, not after another pause.
          (ghost-companion-test--type 11 "two ")
          (funcall ghost-companion-test--emit root "second")
          (ghost--event `((type . "entry") (entry . ,remark)))
          (should (= (ghost-companion-test--count "ghost › Try x\\.") 1))
          (ghost-companion-test--type 12 "three ")
          ;; The next batch is due, and waits for the one that is out.
          (ghost-companion-test--at 30)
          (should (eq ghost-companion--process first))
          (should-not ghost-companion-test--timers)
          (write-region "" nil go)
          (ghost-companion-test--wait first))
        (let ((batch (ghost-companion-test--file bin "observe.in")))
          (should (string-search "first" batch))
          (should (string-search "\n-line 1\n+one line 1\n" batch))
          (should-not (string-search "second" batch)))
        (should (= (ghost-companion-test--count "Try x\\.") 1))
        ;; What came meanwhile goes now: the ghost saw the file as it was sent.
        (let ((batch (ghost-companion-test--deliver 30 :reply ghost-companion-test--silent)))
          (should (equal batch
                         (concat "Activity in Emacs, oldest first:\n\n"
                                 "test, at /:\n\n```\nsecond\n```\n\n"
                                 "/count.c changed since the last observation, "
                                 "with changes not yet saved:\n\n"
                                 "```diff\n@@ -1,4 +1,4 @@\n-one line 1\n+one two three line 1\n"
                                 " line 2\n line 3\n line 4\n```\n"))))))))

(ert-deftest ghost-companion-test-lets-an-ask-go-first-and-keeps-what-was-turned-away ()
  (ghost-companion-test--with
    (with-current-buffer source
      (ghost-companion-test--type 0 "one ")
      (funcall ghost-companion-test--emit root "first")
      ;; Turned away, the batch is kept, and so is the baseline.
      (should (string-search "first" (ghost-companion-test--deliver
                                      10 :reply ghost-companion-test--busy :exit "3")))
      (should-not ghost-companion-test--messages)
      (should (equal (ghost-pending-events ghost-companion--pending) (list (make-ghost-event :name 'test :origin root :text "first"))))
      (ghost-companion-test--at 15)
      (funcall ghost-companion-test--emit root "second")
      ;; Its window started again.
      (ghost-companion-test--at 19.5)
      (should-not ghost-companion--process)
      ;; An ask from Emacs is out, then the ghost is busy with it.
      (setq ghost--asks 1)
      (ghost-companion-test--at 22)
      (should-not ghost-companion--process)
      (setq ghost--asks 0 ghost--status '((busy . t)))
      (ghost-companion-test--at 40)
      (should-not ghost-companion--process)
      (should (= (length ghost-companion-test--timers) 1))
      (setq ghost--status nil)
      (let ((batch (ghost-companion-test--deliver 43 :reply ghost-companion-test--silent)))
        (should (equal batch
                       (concat "Activity in Emacs, oldest first:\n\n"
                               "test, at /:\n\n```\nfirst\n```\n\n"
                               "test, at /:\n\n```\nsecond\n```\n\n"
                               "/count.c changed since summon, with changes not yet saved:\n\n"
                               "```diff\n@@ -1,4 +1,4 @@\n-line 1\n+one line 1\n"
                               " line 2\n line 3\n line 4\n```\n"))))
      (should-not (file-exists-p (expand-file-name "observe.calls.never" bin)))
      (should (= (length (split-string (ghost-companion-test--file bin "observe.calls") "\n" t))
                 2)))))

(ert-deftest ghost-companion-test-sends-a-batch-again-under-its-id ()
  (ghost-companion-test--with
    (let ((lost "{\"type\":\"error\",\"message\":\"lost the connection to the daemon\"}")
          (calls (lambda ()
                   (split-string (ghost-companion-test--file bin "observe.calls") "\n" t))))
      (funcall ghost-companion-test--emit root "result")
      (ghost-companion-test--deliver 10 :reply lost :exit "1")
      ;; It may have arrived: nothing is said, and nothing else goes.
      (should ghost-companion--again)
      (should-not ghost-companion-test--messages)
      (funcall ghost-companion-test--emit root "later")
      (ghost-companion-test--at 14)
      (should-not ghost-companion--process)
      (with-current-buffer source
        (should-error (ghost-companion-look) :type 'user-error))
      ;; An ask goes first, and typing holds it back, as any batch.
      (setq ghost--asks 1)
      (ghost-companion-test--at 15)
      (should-not ghost-companion--process)
      (setq ghost--asks 0
            ghost-companion-test--input 16)
      (ghost-companion-test--at 18.5)
      (should-not ghost-companion--process)
      (let ((batch (ghost-companion-test--deliver 19 :reply ghost-companion-test--silent)))
        (should (string-search "result" batch))
        (should-not (string-search "later" batch)))
      (should-not ghost-companion--again)
      (pcase-let ((`(,first ,second) (funcall calls)))
        (should (string-match-p "\\`observe --json --id [0-9a-f]+\\'" first))
        (should (equal first second)))
      ;; The next has an ID of its own.
      (should (string-search "later" (ghost-companion-test--deliver
                                      20 :reply ghost-companion-test--silent)))
      (should-not (equal (nth 2 (funcall calls)) (nth 0 (funcall calls))))
      ;; Lost twice, it is dropped, and said to have failed.
      (funcall ghost-companion-test--emit root "gone")
      (ghost-companion-test--deliver 30 :reply lost :exit "1")
      (ghost-companion-test--deliver 35 :reply lost :exit "1")
      (should (equal ghost-companion-test--messages
                     '("ghost: the look failed: lost the connection to the daemon")))
      (should-not ghost-companion--again)
      (should-not (ghost-pending-events ghost-companion--pending))
      (should-not ghost-companion-test--timers)
      (should (= (length (funcall calls)) 5))
      (should (equal (nth 3 (funcall calls)) (nth 4 (funcall calls)))))))

(ert-deftest ghost-companion-test-bounds-the-pending-events-in-order ()
  (ghost-companion-test--with
    (dotimes (i 25)
      (funcall ghost-companion-test--emit root (format "result %d" (1+ i))))
    (dotimes (_ 3)
      (funcall ghost-companion-test--emit root "same"))
    (funcall ghost-companion-test--emit root (concat "long\n" (make-string 5000 ?x)))
    (should (= (length (ghost-pending-events ghost-companion--pending)) ghost-companion--event-count))
    (let ((batch (ghost-companion-test--deliver 10 :reply ghost-companion-test--silent)))
      (should (string-prefix-p
               (concat "Activity in Emacs, oldest first:\n\n"
                       "[Omitted: 7 earlier events.]\n\n"
                       "test, at /:\n\n```\nresult 8\n```\n\n"
                       "test, at /:\n\n```\nresult 9\n```\n")
               batch))
      ;; A line too long to keep is cut itself, not dropped.
      (should (string-suffix-p
               (concat "test, at /:\n\n```\nresult 25\n```\n\n"
                       "test, at /, 3 times alike:\n\n```\nsame\n```\n\n"
                       "test, at /:\n\n```\nlong\n" (make-string 3995 ?x)
                       "\n[Omitted: 1005 more characters.]\n```\n")
               batch)))
    ;; And by their size.
    (dotimes (i 6)
      (funcall ghost-companion-test--emit root (make-string 3900 (+ ?a i))))
    (should (= (length (ghost-pending-events ghost-companion--pending)) 4))
    (should (= (ghost-pending-omitted ghost-companion--pending) 2))
    (let ((batch (ghost-companion-test--deliver 30 :reply ghost-companion-test--silent)))
      (should (string-match-p "\\[Omitted: 2 earlier events\\.\\]\n\ntest, at /:\n\n```\nc\\{3900\\}\n" batch))
      (should (< (length batch) ghost-companion--limit)))
    ;; Results that differ only past the cut are not the same result.
    (dolist (status '(0 1 1))
      (funcall ghost-companion-test--emit root
               (format "%s\nexit status %d" (make-string 5000 ?x) status)))
    (should (equal (mapcar #'ghost-event-count (ghost-pending-events ghost-companion--pending)) '(2 1)))))

;;;; What a batch says of the files

(ert-deftest ghost-companion-test-diffs-each-file-from-what-the-ghost-last-saw ()
  (ghost-companion-test--with
    (setq ghost-companion-sources '((buffer-edit . observe)))
    (make-directory (expand-file-name "sub" root))
    (let ((other (find-file-noselect (expand-file-name "wc.c" root)))
	  (outside (make-temp-file "ghost-outside" nil ".c")))
      (unwind-protect
          (with-current-buffer source
            ;; A file outside the project is not followed, nor is one that
            ;; `ghost-ask' answers in another conversation.
            (dolist (file (list outside (expand-file-name "sub/lib.c" root)))
              (with-current-buffer (find-file-noselect file)
                (unwind-protect
                    (progn (insert "int x;\n")
			   (should-not (ghost-pending-start ghost-companion--pending)))
                  (set-buffer-modified-p nil)
                  (kill-buffer))))
            (ghost-companion-test--type 0 "one ")
            (with-current-buffer other (insert "int main(void) {}\n"))
	    (let ((batch (ghost-companion-test--batch 10)))
              (should (equal batch
                             (concat "/count.c changed since summon, with changes not yet saved:\n\n"
                                     "```diff\n@@ -1,4 +1,4 @@\n-line 1\n+one line 1\n"
                                     " line 2\n line 3\n line 4\n```\n\n"
                                     "/wc.c changed since summon, with changes not yet saved:\n\n"
                                     "```diff\n@@ -0,0 +1 @@\n+int main(void) {}\n```\n"))))
            ;; Seen in silence, that is the baseline; a save changes nothing.
            (save-buffer 0)
            (ghost-companion-test--type 20 "two ")
            (let ((batch (ghost-companion-test--deliver 30 :reply ghost-companion-test--busy
                                                        :exit "3")))
              (should (equal batch
                             (concat "/count.c changed since the last observation, "
                                     "with changes not yet saved:\n\n"
                                     "```diff\n@@ -1,4 +1,4 @@\n-one line 1\n+one two line 1\n"
                                     " line 2\n line 3\n line 4\n```\n")))
              ;; Turned away or failed, the ghost did not see it: sent again.
              (should (equal (ghost-companion-test--deliver
                              40 :reply "{\"type\":\"observed\",\"id\":\"o\",\"status\":\"failed\",\"failure\":{\"kind\":\"quota\",\"message\":\"out\"}}"
                              :exit "1")
                             batch))
              (should (equal ghost-companion-test--messages
                             '("ghost: the look failed: quota: out")))
              ;; A failure is not sent again by itself.
              (ghost-companion-test--at 100)
              (should-not ghost-companion-test--timers)
              (goto-char (point-max))
              (ghost-companion-test--type 100 "end\n")
	      (let ((both (ghost-companion-test--batch 110)))
                (should (string-prefix-p (substring batch 0 -4) both))
                (should (string-search "\n line 60\n+end\n```\n" both))))
            ;; Undone, there is nothing to say.
            (ghost-companion-test--type 120 "three ")
            (ghost-companion-test--at 121)
            (delete-char -6)
            (ghost-companion-test--at 200)
            (should-not ghost-companion--process)
	    (should-not (ghost-pending-eligible ghost-companion--pending)))
        (with-current-buffer other (set-buffer-modified-p nil))
        (kill-buffer other)
        (delete-file outside)))))

(ert-deftest ghost-companion-test-gives-an-excerpt-where-it-has-no-diff ()
  (ghost-companion-test--with
    (setq ghost-companion-sources '((buffer-edit . observe)))
    (with-current-buffer source
      ;; `diff' is missing.
      (forward-line 29)
      (ghost-companion-test--type 0 "one ")
      (let ((batch (cl-letf (((symbol-function 'call-process)
                              (lambda (&rest _) (signal 'file-missing '("diff")))))
		     (ghost-companion-test--batch 10))))
        (should (string-prefix-p
                 (concat "/count.c changed, with changes not yet saved.  No diff, as `diff' "
                         "did not run: the text around the latest change.\n\n"
                         "From /count.c, lines 10-50:\n\n```c\nline 10\n")
                 batch))
        (should (string-search "\none line 30\n" batch)))
      ;; What it was given is the baseline all the same.
      (ghost-companion-test--type 20 "two ")
      (should (string-search "\n-one line 30\n+one two line 30\n"
			     (ghost-companion-test--batch 30)))
      ;; A file too long to keep a copy of.
      (ghost-companion-mode -1)
      (ghost-companion-mode 1)
      (let ((ghost-companion--baseline-limit 100))
        (ghost-companion-test--type 100 "three ")
	(let ((batch (ghost-companion-test--batch 110)))
          (should (string-prefix-p
                   (concat "/count.c changed, with changes not yet saved.  No diff, as no "
                           "copy of its text is kept: the text around the latest "
                           "change.\n\nFrom /count.c, lines 10-50:\n\n```c\nline 10\n")
                   batch))
          (should (string-search "\none two three line 30\n" batch)))
        ;; Seen, it is not sent again until it changes.
        (funcall ghost-companion-test--emit root "ignored: the source is off")
        (ghost-companion-test--at 200)
        (should-not ghost-companion--process)
        (ghost-companion-test--type 200 "four ")
        (should (string-search "\none two three four line 30\n"
			       (ghost-companion-test--batch 210)))))))

(ert-deftest ghost-companion-test-keeps-no-copy-of-a-file-grown-too-long ()
  (ghost-companion-test--with
    (setq ghost-companion-sources '((buffer-edit . observe)))
    (with-current-buffer source
      (let ((ghost-companion--baseline-limit 1000)
            (entry nil)
            (no-copy (concat "/count.c changed, with changes not yet saved.  No diff, as no "
                             "copy of its text is kept: the text around the latest "
                             "change.\n\n")))
        (ghost-companion-test--type 0 "one ")
        (setq entry (ghost-companion--entry))
        (should (string-prefix-p "line 1\n" (ghost-companion--file-text entry)))
        (save-excursion
          (goto-char (point-max))
          (dotimes (_ 20) (insert (make-string 79 ?x) "\n")))
	(should (string-prefix-p no-copy (ghost-companion-test--batch 10)))
        ;; The text from before is not what the ghost last saw: no diff
        ;; is made from it, and typing it back is a change.
        (should-not (ghost-companion--file-text entry))
        (setq ghost-companion-test--input 20)
        (delete-region (- (point-max) 1600) (point-max))
        (delete-region (point-min) (+ (point-min) 4))
	(should (string-prefix-p no-copy (ghost-companion-test--batch 30)))
        ;; Short again, there is a copy of what the ghost saw then.
        (should (string-prefix-p "line 1\n" (ghost-companion--file-text entry)))
        (goto-char (point-min))
        (ghost-companion-test--type 40 "two ")
        (should (string-search
                 "/count.c changed since the last observation, with changes not yet saved:\n\n```diff\n@@ -1,4 +1,4 @@\n-line 1\n+two line 1\n"
		 (ghost-companion-test--batch 50)))))))

(ert-deftest ghost-companion-test-keeps-a-digest-when-the-room-went-meanwhile ()
  (ghost-companion-test--with
    (setq ghost-companion-sources '((buffer-edit . observe)))
    (with-current-buffer source
      (ghost-companion-test--type 0 "één ")
      (let ((entry (ghost-companion--entry))
            (go (expand-file-name "go" bin)))
        (ghost-companion-test--env :reply ghost-companion-test--silent :wait go)
        (ghost-companion-test--at 10)
        ;; While the ghost looks, the room for copies goes.
        (let ((ghost-companion--baselines-limit 0))
          (write-region "" nil go)
          (ghost-companion-test--wait ghost-companion--process))
        (should-not (ghost-companion--file-text entry))
        (should-not (ghost-companion--file-changed entry))
        ;; An edit taken back is nothing to say.
        (ghost-companion-test--type 20 "x")
        (delete-char -1)
        (ghost-companion-test--at 40)
        (should-not ghost-companion--process)
        (should-not (ghost-companion--file-changed entry))
        ;; Back to the text at summon, which is not what the ghost saw.
        (goto-char (point-min))
        (delete-char 4)
        (setq ghost-companion-test--now 50 ghost-companion-test--input 50)
        (should (string-search "No diff, as no copy of its text is kept"
			       (ghost-companion-test--batch 70)))))))

(ert-deftest ghost-companion-test-takes-what-was-saved-when-the-buffer-left ()
  (ghost-companion-test--with
    (let ((other (find-file-noselect (expand-file-name "wc.c" root)))
          (outside (make-temp-file "ghost-outside" nil ".c")))
      (unwind-protect
          (progn
            ;; Edited, saved and closed before the batch goes.
            (with-current-buffer other
              (ghost-companion-test--type 0 "int n;\n")
              (save-buffer 0)
              (kill-buffer))
            ;; Written to a file outside the project, and edited on there.
            (with-current-buffer source
              (ghost-companion-test--type 1 "one ")
              (save-buffer 0)
              (write-file outside)
              (ghost-companion-test--type 2 "secret "))
            (funcall ghost-companion-test--emit root "$ make")
	    (let ((batch (ghost-companion-test--batch 12)))
              (should (string-suffix-p
                       (concat "/count.c changed since summon:\n\n"
                               "```diff\n@@ -1,4 +1,4 @@\n-line 1\n+one line 1\n"
                               " line 2\n line 3\n line 4\n```\n\n"
                               "/wc.c changed since summon:\n\n"
                               "```diff\n@@ -0,0 +1 @@\n+int n;\n```\n")
                       batch))
              (should-not (string-search "secret" batch)))
            ;; Seen, they have nothing more to say.
            (funcall ghost-companion-test--emit root "$ make again")
	    (should (equal (ghost-companion-test--batch 30)
                           (concat "Activity in Emacs, oldest first:\n\n"
                                   "test, at /:\n\n```\n$ make again\n```\n")))
            ;; A buffer `ghost-ask' now answers elsewhere is no longer followed.
            (with-current-buffer (find-file-noselect (expand-file-name "wc.c" root))
              (unwind-protect
                  (progn
                    (ghost-companion-test--type 40 "int m;\n")
                    (setq-local ghost-agent "bob")
                    (funcall ghost-companion-test--emit root "$ make more")
                    (should-not (string-search
                                 "wc.c"
				 (ghost-companion-test--batch 50))))
                (set-buffer-modified-p nil)
                (kill-buffer))))
        (delete-file outside)))))

(ert-deftest ghost-companion-test-bounds-the-changes ()
  (ghost-companion-test--with
    (setq ghost-companion-sources '((buffer-edit . observe)))
    (let ((other (find-file-noselect (expand-file-name "wc.c" root))))
      (unwind-protect
          (with-current-buffer source
            (ghost-companion-test--type 0 (mapconcat (lambda (_) (make-string 79 ?x))
                                                      (number-sequence 1 400) "\n"))
            (with-current-buffer other (insert "int n;\n"))
	    (let ((batch (ghost-companion-test--batch 10)))
              (should (< (length batch) (+ ghost-companion--limit 400)))
              (should (string-suffix-p
                       "```\n\n[Omitted: the changes to 1 more files.]\n" batch))
              (should (string-match-p "x\n\\[Omitted: [0-9]+ more characters\\.\\]\n```\n" batch)))
            ;; The file left out comes with the next batch.
            (ghost-companion-test--at 100)
            (should-not ghost-companion--process)
            (with-current-buffer other (ghost-companion-test--type 100 "int m;\n"))
	    (should (equal (ghost-companion-test--batch 110)
                           (concat "/wc.c changed since summon, with changes not yet saved:\n\n"
                                   "```diff\n@@ -0,0 +1,2 @@\n+int n;\n+int m;\n```\n"))))
        (with-current-buffer other (set-buffer-modified-p nil))
        (kill-buffer other)))))

(ert-deftest ghost-companion-test-reads-no-closed-file-that-leads-out-of-the-project ()
  (ghost-companion-test--with
    (let ((file (expand-file-name "wc.c" root))
          (outside (make-temp-file "ghost-outside" nil ".c" "secret\n")))
      (unwind-protect
          (progn
            (with-current-buffer (find-file-noselect file)
              (ghost-companion-test--type 0 "int n;\n")
              (save-buffer 0)
              (kill-buffer))
            (delete-file file)
            (make-symbolic-link outside file)
            (funcall ghost-companion-test--emit root "$ make")
	    (should (equal (ghost-companion-test--batch 10)
                           (concat "Activity in Emacs, oldest first:\n\n"
                                   "test, at /:\n\n```\n$ make\n```\n"))))
        (delete-file outside)))))

(ert-deftest ghost-companion-test-a-closed-file-too-long-to-read-is-no-batch-alone ()
  (ghost-companion-test--with
    (let ((ghost-companion--baseline-limit 100))
      (with-current-buffer (find-file-noselect (expand-file-name "wc.c" root))
        (ghost-companion-test--type 0 (make-string 300 ?x))
        (save-buffer 0)
        (kill-buffer))
      ;; An event without text may cause a batch, and has nothing to say.
      (funcall ghost-companion-test--emit root)
      (should (ghost-pending-eligible ghost-companion--pending))
      (ghost-companion-test--at 100)
      (should-not ghost-companion--process)
      (with-current-buffer source
        (ghost-companion-test--type 100 "one "))
      ;; Said once, with a batch that has more to say.
      (funcall ghost-companion-test--emit root)
      (should (string-suffix-p "```\n\n/wc.c changed.  It is too long to read back.\n"
			       (ghost-companion-test--batch 110)))
      (with-current-buffer source
        (ghost-companion-test--type 120 "two "))
      (funcall ghost-companion-test--emit root)
      (should-not (string-search "wc.c" (ghost-companion-test--batch 130))))))

(ert-deftest ghost-companion-test-diffs-bytes-that-are-no-text ()
  (ghost-companion-test--with
    (setq ghost-companion-sources '((buffer-edit . observe)))
    (with-current-buffer source
      (ghost-companion-test--type 0 "a\0b ")
      (should (string-search "\n-line 1\n+a\0b line 1\n"
                             (ghost-companion-test--deliver
                              10 :reply ghost-companion-test--busy :exit "3")))
      ;; What `diff' says in place of a diff is none.
      (let ((batch (cl-letf (((symbol-function 'call-process)
                              (lambda (&rest _)
                                (insert "Binary files a and b differ\n")
                                1)))
		     (ghost-companion-test--batch 20))))
        (should (string-prefix-p
                 (concat "/count.c changed, with changes not yet saved.  No diff, as `diff' "
                         "did not run: the text around the latest change.\n\n")
                 batch))))))

(ert-deftest ghost-companion-test-fits-a-batch-in-what-observe-takes ()
  (let ((exact (make-string ghost-companion--batch-limit ?x)))
    (should (eq (ghost-companion--fit exact) exact)))
  (dolist (text (list (make-string 70000 ?`)
                      ;; Counted twice each by `ghost observe'.
                      (make-string 40000 #x1F47B)))
    (let ((fit (ghost-companion--fit text)))
      (should (<= (/ (length (encode-coding-string fit 'utf-16le t)) 2)
                  ghost-companion--batch-limit))
      (should (> (/ (length (encode-coding-string fit 'utf-16le t)) 2)
                 (- ghost-companion--batch-limit 2)))
      (should (string-suffix-p "\n[Omitted: the rest, more than one observation holds.]\n"
                               fit))))
  ;; Cut short, the ghost did not see the changes: they come again.
  (ghost-companion-test--with
    (setq ghost-companion-sources '((buffer-edit . observe)))
    (with-current-buffer source
      (ghost-companion-test--type 0 "one ")
      (let ((ghost-companion--batch-limit 120))
        (should (string-suffix-p " more than one observation holds.]\n"
				 (ghost-companion-test--batch 10))))
      (ghost-companion-test--type 20 "two ")
      (should (string-search "since summon, with changes not yet saved:\n\n```diff\n@@ -1,4 +1,4 @@\n-line 1\n+one two line 1\n"
			     (ghost-companion-test--batch 30))))))

(ert-deftest ghost-companion-test-reads-no-file-that-leads-out-of-the-project ()
  (ghost-companion-test--with
    (setq ghost-companion-sources '((buffer-edit . observe) (test . observe)))
    (let ((file (expand-file-name "wc.c" root))
          (outside (make-temp-file "ghost-outside" nil ".c" "secret\n")))
      (unwind-protect
          (with-current-buffer (find-file-noselect file)
            (ghost-companion-test--type 0 "int n;\n")
            (save-buffer 0)
            ;; A link in its place, and the buffer shows where it leads.
            (delete-file file)
            (make-symbolic-link outside file)
            (revert-buffer t t)
            (should (equal (buffer-string) "secret\n"))
            ;; Edits there are no cause for a batch.
            (ghost-companion-test--at 100)
            (should-not ghost-companion--process)
	    (should-not (ghost-pending-eligible ghost-companion--pending))
            (funcall ghost-companion-test--emit root "$ make")
	    (should (equal (ghost-companion-test--batch 110)
                           (concat "Activity in Emacs, oldest first:\n\n"
                                   "test, at /:\n\n```\n$ make\n```\n")))
	    (should (eq (gethash file (ghost-session-files ghost-companion--session)) 'other))
            (kill-buffer))
        (delete-file outside)))))

(ert-deftest ghost-companion-test-a-file-it-cannot-read-holds-nothing-back ()
  (ghost-companion-test--with
    (let ((file (expand-file-name "wc.c" root)))
      (with-current-buffer (find-file-noselect file)
        (ghost-companion-test--type 0 "int n;\n")
        (save-buffer 0)
        (kill-buffer))
      (delete-file file)
      (make-directory file)
      (with-current-buffer source
        (ghost-companion-test--type 0 "one "))
      (funcall ghost-companion-test--emit root "$ make")
      (let ((batch (ghost-companion-test--batch 10)))
        (should (string-search "$ make" batch))
        (should (string-search "+one line 1" batch))
        (should-not (string-search "wc.c" batch))))))

(ert-deftest ghost-companion-test-tells-of-edits-it-saw-that-were-never-saved ()
  (ghost-companion-test--with
    (setq ghost-companion-sources '((buffer-edit . observe) (test . observe)))
    (let ((file (expand-file-name "wc.c" root)))
      (write-region "int n;\n" nil file)
      (with-current-buffer (find-file-noselect file)
        (ghost-companion-test--type 0 "long m;\n")
	(should (string-search "+long m;" (ghost-companion-test--batch 10)))
        ;; Thrown away with the buffer: the file is as it was at summon.
        (set-buffer-modified-p nil)
        (kill-buffer))
      (funcall ghost-companion-test--emit root "$ make")
      (should (string-search
               (concat "/wc.c changed since the last observation:\n\n"
                       "```diff\n@@ -1,2 +1 @@\n-long m;\n int n;\n```\n")
	       (ghost-companion-test--batch 20)))
      ;; Said once.
      (funcall ghost-companion-test--emit root "$ make")
      (should-not (string-search "wc.c" (ghost-companion-test--batch 30))))))

(ert-deftest ghost-companion-test-bounds-the-copies-it-keeps-together ()
  (ghost-companion-test--with
    (setq ghost-companion-sources '((buffer-edit . observe)))
    ;; Room for `count.c', and not for the next file with it.
    (let ((ghost-companion--baselines-limit (+ (buffer-size source) 10)))
      (with-current-buffer source
        (ghost-companion-test--type 0 "one "))
      (with-current-buffer (find-file-noselect (expand-file-name "wc.c" root))
        (insert "int n;\nint m;\nint o;\n")
        (set-buffer-modified-p nil)
        (goto-char (point-min))
        (ghost-companion-test--type 0 "long ")
	(let ((batch (ghost-companion-test--batch 10)))
          (should (string-search "/count.c changed since summon" batch))
          (should (string-search
                   (concat "/wc.c changed, with changes not yet saved.  No diff, as no "
                           "copy of its text is kept: the text around the latest change.\n")
                   batch)))
        (set-buffer-modified-p nil)
        (kill-buffer)))))

(ert-deftest ghost-companion-test-looks-again-at-where-an-event-is-from ()
  (ghost-companion-test--with
    (let ((sub (expand-file-name "sub" root))
          (outside (make-temp-file "ghost-outside" t)))
      (make-directory sub)
      (unwind-protect
          (cl-letf (((symbol-function 'project-current)
                     (lambda (&rest _) (cons 'transient root))))
            (funcall ghost-companion-test--emit root "$ make")
            (funcall ghost-companion-test--emit sub "$ ls")
	    (should (= (length (ghost-pending-events ghost-companion--pending)) 2))
            ;; A link in its place: what is reported there is from outside.
            (delete-directory sub)
            (make-symbolic-link outside sub)
            (funcall ghost-companion-test--emit sub "$ cat secret")
	    (should (equal (ghost-companion-test--batch 10)
                           (concat "Activity in Emacs, oldest first:\n\n"
                                   "test, at /:\n\n```\n$ make\n```\n")))
            (funcall ghost-companion-test--emit sub "$ cat secret")
	    (should-not (ghost-pending-start ghost-companion--pending)))
        (delete-directory outside t)))))

(ert-deftest ghost-companion-test-reads-no-closed-file-of-a-project-nested-since ()
  (ghost-companion-test--with
    (let* ((nested (expand-file-name "vendor/" root))
           (file (expand-file-name "lib.c" nested))
           (since nil))
      (make-directory nested)
      (cl-letf (((symbol-function 'project-current)
                 (lambda (&rest _)
                   (cons 'transient
                         (if (and since (file-in-directory-p default-directory nested))
                             nested
                           root)))))
        (with-current-buffer (find-file-noselect file)
          (ghost-companion-test--type 0 "int n;\n")
          (save-buffer 0)
          (kill-buffer))
        (setq since t)
        (funcall ghost-companion-test--emit root "$ make")
	(should (equal (ghost-companion-test--batch 10)
                       (concat "Activity in Emacs, oldest first:\n\n"
                               "test, at /:\n\n```\n$ make\n```\n")))
	(should (eq (gethash file (ghost-session-files ghost-companion--session)) 'other))))))

(ert-deftest ghost-companion-test-measures-what-a-link-leads-to ()
  (ghost-companion-test--with
    (let ((ghost-companion--baseline-limit 100)
          (file (expand-file-name "wc.c" root))
          (long (expand-file-name "long.c" root)))
      (with-current-buffer (find-file-noselect file)
        (ghost-companion-test--type 0 "int n;\n")
        (save-buffer 0)
        (kill-buffer))
      (write-region (make-string 300 ?x) nil long)
      (delete-file file)
      (make-symbolic-link long file)
      ;; Named with a result alone, as where it leads, and not read.
      (funcall ghost-companion-test--emit root "$ make")
      (should (equal (ghost-companion-test--batch 10)
                     (concat "Activity in Emacs, oldest first:\n\n"
                             "test, at /:\n\n```\n$ make\n```\n\n"
                             "/long.c changed.  It is too long to read back.\n"))))))

(ert-deftest ghost-companion-test-sends-nothing-for-a-cause-that-left-the-project ()
  (ghost-companion-test--with
    (let ((sub (expand-file-name "sub" root))
          (outside (make-temp-file "ghost-outside" t)))
      (make-directory sub)
      (unwind-protect
          (cl-letf (((symbol-function 'project-current)
                     (lambda (&rest _) (cons 'transient root))))
            ;; An edit as context, and a result without words there.
            (with-current-buffer source
              (ghost-companion-test--type 0 "one "))
            (funcall ghost-companion-test--emit sub)
	    (should (equal (ghost-pending-eligible ghost-companion--pending) (list sub)))
            (delete-directory sub)
            (make-symbolic-link outside sub)
            (ghost-companion-test--at 100)
            (should-not ghost-companion--process)
	    (should-not (ghost-pending-eligible ghost-companion--pending))
            ;; With words, it is looked at each time it reports.
            (delete-file sub)
            (make-directory sub)
            (funcall ghost-companion-test--emit sub "$ ls")
            (delete-directory sub)
            (make-symbolic-link outside sub)
            (funcall ghost-companion-test--emit sub "$ cat secret")
	    (should (= (length (ghost-pending-events ghost-companion--pending)) 1))
            (delete-file sub)
            (make-directory sub)
            (should (string-prefix-p
                     (concat "Activity in Emacs, oldest first:\n\n"
                             "test, at /sub:\n\n```\n$ ls\n```\n\n/count.c changed")
		     (ghost-companion-test--batch 200))))
        (delete-directory outside t)))))

(ert-deftest ghost-companion-test-keeps-results-that-differ-in-blanks ()
  (ghost-companion-test--with
    (funcall ghost-companion-test--emit root "value")
    (funcall ghost-companion-test--emit root "  value")
    (funcall ghost-companion-test--emit root "  value")
    (should (equal (ghost-companion-test--batch 10)
                   (concat "Activity in Emacs, oldest first:\n\n"
                           "test, at /:\n\n```\nvalue\n```\n\n"
                           "test, at /, 2 times alike:\n\n```\n  value\n```\n")))))

(ert-deftest ghost-companion-test-cuts-a-long-line-itself ()
  (ghost-companion-test--with
    (setq ghost-companion-sources '((buffer-edit . observe)))
    (with-current-buffer source
      (let ((ghost-companion--limit 600))
        (ghost-companion-test--type 0 (make-string 2000 ?x))
        ;; Not down to the header of the diff, with nothing of the change.
        (should (string-match-p
                 (concat "```diff\n@@ -1,4 \\+1,4 @@\n-line 1\n\\+x\\{500,\\}\n"
                         "\\[Omitted: [0-9]+ more characters\\.\\]\n```\n\\'")
		 (ghost-companion-test--batch 10)))))))

(ert-deftest ghost-companion-test-knows-an-edit-taken-back-without-a-copy ()
  (ghost-companion-test--with
    (setq ghost-companion-sources '((buffer-edit . observe)))
    (with-current-buffer source
      (let ((ghost-companion--baseline-limit 100))
        (ghost-companion-test--type 0 "x")
        (should-not (ghost-companion--file-text (ghost-companion--entry)))
        (delete-char -1)
        (ghost-companion-test--at 100)
        (should-not ghost-companion--process)
        ;; Nor after the ghost saw an excerpt of it.
        (ghost-companion-test--type 100 "one ")
        (should (string-search "No diff, as no copy of its text is kept"
			       (ghost-companion-test--batch 110)))
        (ghost-companion-test--type 120 "x")
        (delete-char -1)
        (ghost-companion-test--at 200)
        (should-not ghost-companion--process)
        (ghost-companion-test--type 200 "two ")
        (should (string-search "\none two line 1\n"
			       (ghost-companion-test--batch 210)))))))

(ert-deftest ghost-companion-test-a-window-ends-with-what-left-the-project ()
  (ghost-companion-test--with
    (let ((sub (expand-file-name "sub" root))
          (outside (make-temp-file "ghost-outside" t)))
      (make-directory sub)
      (unwind-protect
          (cl-letf (((symbol-function 'project-current)
                     (lambda (&rest _) (cons 'transient root))))
            (funcall ghost-companion-test--emit sub "$ ls")
            (delete-directory sub)
            (make-symbolic-link outside sub)
            (ghost-companion-test--at 100)
            (should-not ghost-companion--process)
	    (should-not (ghost-pending-start ghost-companion--pending))
            ;; What comes now waits out a window of its own.
            (setq ghost-companion-test--now 200 ghost-companion-test--input 0)
            (funcall ghost-companion-test--emit root "$ make")
	    (should (= (ghost-pending-start ghost-companion--pending) 200))
            (ghost-companion-test--at 209)
            (should-not ghost-companion--process)
	    (should (string-search "$ make" (ghost-companion-test--batch 210))))
        (delete-directory outside t)))))

(ert-deftest ghost-companion-test-a-change-that-does-not-fit-waits-whole ()
  (ghost-companion-test--with
    (setq ghost-companion-sources '((buffer-edit . observe)))
    (let ((other (find-file-noselect (expand-file-name "wc.c" root)))
          (ghost-companion--limit 600))
      (unwind-protect
          (with-current-buffer source
            (ghost-companion-test--type 0 "one ")
            (with-current-buffer other
              (dotimes (_ 5) (insert (make-string 79 ?x) "\n")))
            ;; Not cut to what the first file left of the 600.
	    (let ((batch (ghost-companion-test--batch 10)))
              (should (string-prefix-p "/count.c changed since summon" batch))
              (should-not (string-search "wc.c" batch))
              (should (string-suffix-p "```\n\n[Omitted: the changes to 1 more files.]\n"
                                       batch)))
            (with-current-buffer other
              (ghost-companion-test--type 20 "int n;\n"))
	    (should (equal (ghost-companion-test--batch 30)
                           (concat "/wc.c changed since summon, with changes not yet saved:\n\n"
                                   "```diff\n@@ -0,0 +1,6 @@\n"
                                   (mapconcat (lambda (_) (concat "+" (make-string 79 ?x) "\n"))
                                              (number-sequence 1 5) "")
                                   "+int n;\n```\n"))))
        (with-current-buffer other (set-buffer-modified-p nil))
        (kill-buffer other)))))

(ert-deftest ghost-companion-test-dismissal-releases-baselines-held-by-an-unfinished-build ()
  (ghost-companion-test--with
    (with-current-buffer source
      (ghost-companion-test--type 0 "edit ")
      (let ((files (ghost-session-files ghost-companion--session))
	    (saved (ghost-companion--saved)))
	(should (= (hash-table-count files) 1))
	(ghost-companion-mode -1)
	(should saved)
	(should (hash-table-empty-p files))))))

(ert-deftest ghost-companion-test-rotation-drops-pending-edits-even-without-a-reset-entry ()
  (ghost-companion-test--with
    (with-current-buffer source
      (ghost--event '((type . "snapshot") (transcript (session . "0/0") (entries . []))))
      (ghost-companion-test--type 0 "one ")
      (funcall ghost-companion-test--emit root "before")
      (ghost--event '((type . "snapshot") (transcript (session . "0/0") (entries . []))))
      (should (ghost-pending-events ghost-companion--pending))
      (ghost--event '((type . "snapshot") (transcript (session . "1/0") (entries . []))))
      (should-not (ghost-pending-events ghost-companion--pending))
      (should (= (hash-table-count (ghost-session-files ghost-companion--session)) 0)))))

(ert-deftest ghost-companion-test-forgets-what-it-collected-at-a-reset ()
  (ghost-companion-test--with
    (with-current-buffer source
      ;; A reset has no time of its own, unless it hands something over.
      (let ((reset (lambda (id)
                     (ghost-test--snapshot (ghost-test--entry :id id :kind "reset")
                                           (ghost-test--entry :id (1+ id) :kind "user"
                                                              :text "hello")))))
        (ghost-companion-test--type 0 "one ")
        (funcall ghost-companion-test--emit root "before")
        ;; A reset from before the summon, in the first snapshot, changes nothing.
        (ghost--event (funcall reset 7))
	(should (ghost-pending-eligible ghost-companion--pending))
        (should (= (length ghost-companion-test--timers) 1))
        ;; One since drops the unsent activity and the baselines.
        (ghost--event (funcall reset 9))
	(should-not (ghost-pending-events ghost-companion--pending))
	(should-not (ghost-pending-eligible ghost-companion--pending))
        (should-not ghost-companion-test--timers)
        (should ghost-companion-mode)
        ;; Seen again in the same snapshot, it is not a new one.
        (ghost-companion-test--type 1 "two ")
        (funcall ghost-companion-test--emit root "after")
        (ghost--event (funcall reset 9))
	(should (ghost-pending-eligible ghost-companion--pending))
	(let ((batch (ghost-companion-test--batch 11)))
          (should (equal batch
                         (concat "Activity in Emacs, oldest first:\n\n"
                                 "test, at /:\n\n```\nafter\n```\n\n"
                                 "/count.c changed since the session was reset, "
                                 "with changes not yet saved:\n\n"
                                 "```diff\n@@ -1,4 +1,4 @@\n-one line 1\n+one two line 1\n"
                                 " line 2\n line 3\n line 4\n```\n"))))
        ;; A look out at a reset keeps its outcome to itself.
        (ghost-companion-test--type 20 "three ")
        (let ((proc (ghost-companion-test--look :reply ghost-companion-test--silent
                                                :wait (expand-file-name "go" bin))))
          (ghost--event (funcall reset 12))
          (setq ghost-companion-test--messages nil)
          (write-region "" nil (expand-file-name "go" bin))
          (ghost-companion-test--wait proc)
          (should-not ghost-companion-test--messages)
	  (should (= (hash-table-count (ghost-session-files ghost-companion--session)) 0)))))))

(ert-deftest ghost-companion-test-knows-the-first-reset-of-an-empty-transcript ()
  (ghost-companion-test--with
    ;; The watch showed a transcript without an entry before the summon.
    (ghost-companion-mode -1)
    (ghost--event (ghost-test--snapshot))
    (should-not ghost--last-id)
    (with-current-buffer source
      (ghost-companion-mode 1)
      (ghost-companion-test--type 0 "one ")
      (funcall ghost-companion-test--emit root "before")
      (ghost--event (ghost-test--snapshot (ghost-test--entry :id 1 :kind "reset")))
      (should-not (ghost-pending-events ghost-companion--pending))
      (should-not (ghost-pending-eligible ghost-companion--pending))
      (should (= (hash-table-count (ghost-session-files ghost-companion--session)) 0)))))

(ert-deftest ghost-companion-test-a-look-sends-what-is-pending-now ()
  (ghost-companion-test--with
    (setq ghost-companion-sources '((buffer-edit . context) (test . context)))
    (with-current-buffer source
      (ghost-companion-test--type 0 "one ")
      (funcall ghost-companion-test--emit root "$ ls")
      (ghost-companion-test--wait
       (ghost-companion-test--look :reply ghost-companion-test--silent))
      (let ((batch (ghost-companion-test--file bin "observe.in")))
        (should (string-prefix-p
                 (concat (format "[%s] look /\n"
                                 (format-time-string "%H:%M:%S" ghost-companion-test--now))
                         "The user invited a look in Emacs.  From Emacs: /count.c, line 1 (unsaved changes)\n\n")
                 batch))
        (should (string-suffix-p
                 (concat "line 21\n```\n\n"
                         "Activity in Emacs, oldest first:\n\n"
                         "test, at /:\n\n```\n$ ls\n```\n\n"
                         "/count.c changed since summon, with changes not yet saved:\n\n"
                         "```diff\n@@ -1,4 +1,4 @@\n-line 1\n+one line 1\n"
                         " line 2\n line 3\n line 4\n```\n")
                 batch)))
      (should (equal ghost-companion-test--messages '("ghost: looked, nothing to say")))
      (should-not (ghost-pending-events ghost-companion--pending))
      (should-not (ghost-pending-start ghost-companion--pending))
      ;; Seen, so the next look has the excerpt alone.
      (ghost-companion-test--wait
       (ghost-companion-test--look :reply ghost-companion-test--silent))
      (should (string-suffix-p "line 21\n```\n" (ghost-companion-test--file bin "observe.in")))
      ;; A look the ghost turns away keeps the activity for the next.
      (funcall ghost-companion-test--emit root "$ make")
      (ghost-companion-test--wait
       (ghost-companion-test--look :reply ghost-companion-test--busy :exit "3"))
      (should (equal (ghost-pending-events ghost-companion--pending) (list (make-ghost-event :name 'test :origin root :text "$ make"))))
      ;; Still context: it waits for a look.
      (should-not (ghost-pending-eligible ghost-companion--pending))
      (should-not ghost-companion-test--timers))))

;;;; Builds

(ert-deftest ghost-companion-test-a-build-is-the-one-cause-as-it-comes ()
  (should (equal (eval (car (get 'ghost-companion-sources 'standard-value)) t)
                 '((buffer-edit . context) (compilation-finished . observe))))
  (ghost-companion-test--with
    (with-current-buffer source
      (ghost-companion-test--summon '(buffer-edit . context)
                                    '(compilation-finished . observe))
      ;; Edits and saves alone never invoke the ghost.
      (ghost-companion-test--type 0 "one ")
      (save-buffer 0)
      (should (ghost-pending-start ghost-companion--pending))
      (should-not (ghost-pending-eligible ghost-companion--pending))
      (ghost-companion-test--at 100)
      (should-not ghost-companion--process)
      ;; A build does, after the window from the first edit and a pause.
      (setq ghost-companion-test--input 100)
      (ghost-companion-test--build "echo built")
      (should (ghost-pending-eligible ghost-companion--pending))
      (ghost-companion-test--at 102)
      (should-not ghost-companion--process)
      (should (equal (ghost-companion-test--batch 103)
                     (concat "Activity in Emacs, oldest first:\n\n"
                             "compilation-finished, at /:\n\n"
                             "```\n$ echo built\nfinished\nbuilt\n```\n\n"
                             "/count.c changed since summon:\n\n"
                             "```diff\n@@ -1,4 +1,4 @@\n-line 1\n+one line 1\n"
                             " line 2\n line 3\n line 4\n```\n"))))))

(ert-deftest ghost-companion-test-tells-a-build-with-edits-off ()
  (ghost-companion-test--with
    (with-current-buffer source
      (ghost-companion-test--summon '(compilation-finished . observe))
      ;; An edit is no activity now; the build still has what changed.
      (ghost-companion-test--type 0 "one ")
      (save-buffer 0)
      (should-not (ghost-pending-start ghost-companion--pending))
      (ghost-companion-test--at 50)
      (ghost-companion-test--build "echo built; echo more >&2; exit 3")
      (should (equal (ghost-pending-start ghost-companion--pending) 50))
      (should (equal (ghost-companion-test--deliver 60 :reply ghost-companion-test--silent)
                     (concat "Activity in Emacs, oldest first:\n\n"
                             "compilation-finished, at /:\n\n"
                             "```\n$ echo built; echo more >&2; exit 3\n"
                             "exited abnormally with code 3\nbuilt\nmore\n```\n\n"
                             "/count.c changed since summon:\n\n"
                             "```diff\n@@ -1,4 +1,4 @@\n-line 1\n+one line 1\n"
                             " line 2\n line 3\n line 4\n```\n")))
      (should (equal (ghost-companion-test--file bin "observe.cwd")
                     (concat (directory-file-name root) "\n")))
      ;; Seen: run again unchanged, it has its result and no diff, and
      ;; says when it printed nothing.
      (ghost-companion-test--at 100)
      (ghost-companion-test--build "true")
      (should (equal (ghost-companion-test--batch 110)
                     (concat "Activity in Emacs, oldest first:\n\n"
                             "compilation-finished, at /:\n\n"
                             "```\n$ true\nfinished, without output\n```\n"))))))

(ert-deftest ghost-companion-test-tells-builds-of-the-project-from-other-jobs ()
  (ghost-companion-test--with
    (make-directory (expand-file-name "sub" root))
    (with-current-buffer source
      (ghost-companion-test--summon '(compilation-finished . observe))
      ;; Neither of these has the CLI asked whose conversation it is of.
      (let ((asked 0)
            (resolve (symbol-function 'ghost--resolve)))
        (cl-letf (((symbol-function 'ghost--resolve)
                   (lambda () (cl-incf asked) (funcall resolve))))
          ;; A search is a job of a mode made from `compilation-mode'.
          (ghost-companion-test--build "echo count.c:1:line 1" 'grep-mode)
          ;; A build elsewhere, also one that enters the project.
          (let ((default-directory temporary-file-directory))
            (ghost-companion-test--build
             (format "cd %s && echo there" (shell-quote-argument root)))))
        (should (= asked 0)))
      (with-temp-buffer
        (setq default-directory "/ssh:example:/src/")
        (compilation-mode)
        (run-hook-with-args 'compilation-start-hook nil)
        (should-not ghost-companion--job))
      (should-not (ghost-pending-start ghost-companion--pending))
      ;; One in a project nested here is of another conversation; one in
      ;; a directory of the project is told where it ran.
      (make-directory (expand-file-name "src" root))
      (cl-letf (((symbol-function 'project-current)
                 (lambda (&rest _)
                   (cons 'transient
                         (if (file-in-directory-p default-directory (expand-file-name "sub/" root))
                             (expand-file-name "sub/" root)
                           root)))))
        (let ((default-directory (expand-file-name "sub/" root)))
          (ghost-companion-test--build "echo nested"))
	(should-not (ghost-pending-start ghost-companion--pending))
        (let ((default-directory (expand-file-name "src/" root)))
          (ghost-companion-test--build "echo here")))
      ;; One that starts or ends where `ghost-ask' reaches another
      ;; conversation, with another agent set, is not told.
      (let ((late (let ((ghost-agent "bob"))
                    (ghost-companion-test--build "echo elsewhere")
                    (ghost-companion-test--start
                     (ghost-companion-test--gated (expand-file-name "go" bin) "late"))))
            (early (ghost-companion-test--start
                    (ghost-companion-test--gated (expand-file-name "go" bin) "early"))))
        (let ((ghost-agent "bob"))
          (write-region "" nil (expand-file-name "go" bin))
          (ghost-companion-test--end late)
          (ghost-companion-test--end early))
        (delete-file (expand-file-name "go" bin)))
      ;; Nor is one told whose buffer of origin is of another place by
      ;; its end.
      (let* ((go (expand-file-name "go" bin))
             (from (generate-new-buffer " *ghost-companion-test from*"))
             (moved (with-current-buffer from
                      (setq default-directory root)
                      (ghost-companion-test--start
                       (ghost-companion-test--gated go "moved")))))
        (should (buffer-local-value 'ghost-companion--job
                                    (car ghost-companion-test--builds)))
        (with-current-buffer from (setq default-directory temporary-file-directory))
        (write-region "" nil go)
        (ghost-companion-test--end moved)
        (delete-file go)
        (kill-buffer from))
      ;; Nor is one started in a buffer where another agent is set, though
      ;; none is set in the buffer of the build, also when it is run again
      ;; from there.  Started here once more, it is told.
      (setq-local ghost-agent "bob")
      (ghost-companion-test--build "echo apart")
      (let* ((build (car ghost-companion-test--builds))
             (again (lambda (start)
                      (let ((compilation-ask-about-save nil)
                            (compilation-save-buffers-predicate #'ignore)
                            (compilation-buffer-name-function
                             (lambda (_mode) (buffer-name build))))
                        (ghost-companion-test--end (get-buffer-process (funcall start)))))))
        (funcall again (lambda () (with-current-buffer build (recompile))))
	(should (= (length (ghost-pending-events ghost-companion--pending)) 1))
        ;; It is of the conversation of that agent: with that one
        ;; summoned it is told, run again from its own buffer too.
        (let ((ghost-companion--session
	       (make-ghost-session :selection (ghost--resolve))))
          (funcall again (lambda () (with-current-buffer build (recompile))))
	  (should (= (length (ghost-pending-events ghost-companion--pending)) 2))
          ;; Not once another build started there that was not seen, as
          ;; while dismissed: whose that one was is not known.
          (let ((compilation-start-hook nil))
            (funcall again (lambda () (compile "echo unseen"))))
          (funcall again (lambda () (with-current-buffer build (recompile))))
	  (should (= (length (ghost-pending-events ghost-companion--pending)) 2)))
        (funcall again (lambda () (compile "echo apart")))
        (funcall again (lambda () (with-current-buffer build (recompile))))
	(should (= (length (ghost-pending-events ghost-companion--pending)) 2))
        ;; Another command given in the buffer of the build is no build
        ;; run again: it is of the conversation of that buffer.
        (funcall again (lambda () (with-current-buffer build (compile "echo fresh"))))
	(should (= (length (ghost-pending-events ghost-companion--pending)) 3))
        (kill-local-variable 'ghost-agent)
        ;; Nor is one told that is started where another home is set.
        (let ((home (file-name-as-directory (make-temp-file "ghost-home" t))))
          (unwind-protect
              (progn (setq-local ghost-home home)
                     (ghost-companion-test--build "echo away"))
            (kill-local-variable 'ghost-home)
            (delete-directory home t)))
	(should (= (length (ghost-pending-events ghost-companion--pending)) 3))
        (funcall again (lambda () (compile "echo back")))
        (funcall again (lambda () (with-current-buffer build (recompile)))))
      ;; Nor is one started in Comint, where what is typed is in the
      ;; buffer too.
      (ghost-companion-test--build "echo typed" t)
      (should (equal (mapcar (lambda (event)
			       (list (ghost-event-name event) (ghost-event-origin event)
				     (ghost-event-text event))) (ghost-pending-events ghost-companion--pending))
                     `((compilation-finished ,root "$ echo back\nfinished\nback\n")
                       (compilation-finished ,root "$ echo back\nfinished\nback\n")
                       (compilation-finished ,root "$ echo fresh\nfinished\nfresh\n")
                       (compilation-finished ,root "$ echo apart\nfinished\napart\n")
                       (compilation-finished ,(expand-file-name "src/" root)
                                             "$ echo here\nfinished\nhere\n"))))
      ;; One that started before the summon is not told, nor one that
      ;; ends after the dismissal.
      (setf (ghost-pending-events ghost-companion--pending) nil)
      (let ((early (ghost-companion-test--start
                    (ghost-companion-test--gated (expand-file-name "go" bin) "early"))))
        (ghost-companion-test--summon '(compilation-finished . observe))
        (let ((late (ghost-companion-test--start
                     (ghost-companion-test--gated (expand-file-name "go" bin) "late"))))
          (ghost-companion-mode -1)
          (should-not compilation-start-hook)
          (should-not (advice-member-p #'ghost-companion--start-from 'compilation-start))
          (should-not compilation-finish-functions)
          (ghost-companion-mode 1)
          (write-region "" nil (expand-file-name "go" bin))
          (ghost-companion-test--end early)
          (ghost-companion-test--end late)))
      (should-not (ghost-pending-events ghost-companion--pending))
      (should-not (ghost-pending-start ghost-companion--pending)))))

(ert-deftest ghost-companion-test-ties-a-build-to-what-was-saved-when-it-started ()
  (ghost-companion-test--with
    (with-current-buffer source
      (ghost-companion-test--summon '(compilation-finished . observe))
      (let ((go (expand-file-name "go" bin))
            (then (expand-file-name "then" bin)))
        ;; Before any edit, a build found the file as it was.
        (let ((first (ghost-companion-test--start (ghost-companion-test--gated go "first"))))
          (ghost-companion-test--type 0 "one ")
          (save-buffer 0)
          ;; An edit before the next one ends is not what that one found.
          (let ((second (ghost-companion-test--start
                         (ghost-companion-test--gated then "second"))))
            (ghost-companion-test--type 1 "two ")
            (write-region "" nil go)
            (ghost-companion-test--end first)
            (write-region "" nil then)
            (ghost-companion-test--end second)))
	(let ((batch (ghost-companion-test--batch 11)))
          (should (string-search
                   (concat "first\n```\n"
                           "When it started, /count.c was saved as before the changes below.\n\n"
                           "compilation-finished, at /:\n")
                   batch))
          (should (string-suffix-p
                   (concat "second\n```\n\n"
                           "/count.c changed since summon.  As it was saved when the last "
                           "compilation above started:\n\n"
                           "```diff\n@@ -1,4 +1,4 @@\n-line 1\n+one line 1\n"
                           " line 2\n line 3\n line 4\n```\n\n"
                           "As it is now, with changes not yet saved, against that:\n\n"
                           "```diff\n@@ -1,4 +1,4 @@\n-one line 1\n+one two line 1\n"
                           " line 2\n line 3\n line 4\n```\n")
                   batch)))
        ;; The ghost saw the text as it is now, which is not saved: a
        ;; build finds the older one.
        (ghost-companion-test--at 20)
        (ghost-companion-test--build "echo third")
	(should (equal (ghost-companion-test--batch 30)
                       (concat "Activity in Emacs, oldest first:\n\n"
                               "compilation-finished, at /:\n\n"
                               "```\n$ echo third\nfinished\nthird\n```\n\n"
                               "/count.c changed since the last observation.  As it was saved "
                               "when the last compilation above started:\n\n"
                               "```diff\n@@ -1,4 +1,4 @@\n-one two line 1\n+one line 1\n"
                               " line 2\n line 3\n line 4\n```\n\n"
                               "As it is now, with changes not yet saved, against that:\n\n"
                               "```diff\n@@ -1,4 +1,4 @@\n-one line 1\n+one two line 1\n"
                               " line 2\n line 3\n line 4\n```\n")))
        ;; With more changes not saved, it found what the ghost last saw.
        (save-buffer 0)
        (ghost-companion-test--type 40 "three ")
        (ghost-companion-test--build "echo fourth")
	(should (equal (ghost-companion-test--batch 50)
                       (concat "Activity in Emacs, oldest first:\n\n"
                               "compilation-finished, at /:\n\n"
                               "```\n$ echo fourth\nfinished\nfourth\n```\n"
                               "When it started, /count.c was saved as before the changes below.\n\n"
                               "/count.c changed since the last observation, "
                               "with changes not yet saved:\n\n"
                               "```diff\n@@ -1,4 +1,4 @@\n-one two line 1\n+one two three line 1\n"
                               " line 2\n line 3\n line 4\n```\n")))
        ;; Saved as the ghost saw it, there is nothing more to say.
        (save-buffer 0)
        (ghost-companion-test--at 60)
        (ghost-companion-test--build "echo fifth")
	(should (equal (ghost-companion-test--batch 70)
                       (concat "Activity in Emacs, oldest first:\n\n"
                               "compilation-finished, at /:\n\n"
                               "```\n$ echo fifth\nfinished\nfifth\n```\n")))
        ;; Put back as the ghost saw it after a build of another text,
        ;; that text is still given.
        (ghost-companion-test--type 80 "six ")
        (save-buffer 0)
        (ghost-companion-test--build "echo sixth")
        (delete-char -4)
        (save-buffer 0)
	(should (equal (ghost-companion-test--batch 90)
                       (concat "Activity in Emacs, oldest first:\n\n"
                               "compilation-finished, at /:\n\n"
                               "```\n$ echo sixth\nfinished\nsixth\n```\n\n"
                               "/count.c changed since the last observation.  As it was saved "
                               "when the last compilation above started:\n\n"
                               "```diff\n@@ -1,4 +1,4 @@\n-one two three line 1\n"
                               "+one two three six line 1\n"
                               " line 2\n line 3\n line 4\n```\n\n"
                               "As it is now, against that:\n\n"
                               "```diff\n@@ -1,4 +1,4 @@\n-one two three six line 1\n"
                               "+one two three line 1\n"
                               " line 2\n line 3\n line 4\n```\n")))
        ;; Seen, it is not told again.
        (ghost-companion-test--at 100)
        (ghost-companion-test--build "echo seventh")
	(should (equal (ghost-companion-test--batch 110)
                       (concat "Activity in Emacs, oldest first:\n\n"
                               "compilation-finished, at /:\n\n"
                               "```\n$ echo seventh\nfinished\nseventh\n```\n")))))))

(ert-deftest ghost-companion-test-two-diffs-share-the-room ()
  (ghost-companion-test--with
    (with-current-buffer source
      (ghost-companion-test--summon '(compilation-finished . observe))
      ;; A long change is saved and built, and a short one follows: the
      ;; first has more than half the room, which the second leaves.
      (ghost-companion-test--type
       0 (mapconcat (lambda (n) (format "long line %04d of the change\n" n))
                    (number-sequence 1 400)))
      (save-buffer 0)
      (ghost-companion-test--build "true")
      (ghost-companion-test--type 1 "more ")
      (let ((batch (ghost-companion-test--batch 12)))
        (should (string-search "As it was saved when the last compilation above started"
                               batch))
        (should (string-search "+long line 0400 of the change\n" batch))
        (should (string-search "+more " batch))
        (should-not (string-search "[Omitted" batch)))
      ;; Two long ones have half each.
      (ghost-companion-test--type
       20 (mapconcat (lambda (n) (format "first line %04d of the change\n" n))
                     (number-sequence 1 400)))
      (save-buffer 0)
      (ghost-companion-test--build "true")
      (ghost-companion-test--type
       21 (mapconcat (lambda (n) (format "second line %04d of the change\n" n))
                     (number-sequence 1 400)))
      (let ((batch (ghost-companion-test--batch 32))
            (start 0)
            (count 0))
        (while (string-match "\\[Omitted: [0-9]+ more characters\\.\\]" batch start)
          (setq start (match-end 0) count (1+ count)))
        (should (= count 2))
        (should (string-search "+first line 0200 of the change\n" batch))
        (should (string-search "+second line 0200 of the change\n" batch))))))

(ert-deftest ghost-companion-test-tells-apart-builds-that-overlap ()
  (ghost-companion-test--with
    (with-current-buffer source
      (ghost-companion-test--summon '(compilation-finished . observe))
      (let ((slow (expand-file-name "slow" bin))
            (quick (expand-file-name "quick" bin)))
        (ghost-companion-test--type 0 "one ")
        (save-buffer 0)
        (let ((first (ghost-companion-test--start (ghost-companion-test--gated slow "first"))))
          (ghost-companion-test--type 1 "two ")
          (save-buffer 0)
          (let ((second (ghost-companion-test--start
                         (ghost-companion-test--gated quick "second"))))
            ;; The one that started last ends first.
            (write-region "" nil quick)
            (ghost-companion-test--end second)
            (write-region "" nil slow)
            (ghost-companion-test--end first)))
	(should (equal (ghost-companion-test--batch 11)
                       (concat "Activity in Emacs, oldest first:\n\n"
                               "compilation-finished, at /:\n\n"
                               "```\n$ " (ghost-companion-test--gated quick "second")
                               "\nfinished\nsecond\n```\n\n"
                               "compilation-finished, at /:\n\n"
                               "```\n$ " (ghost-companion-test--gated slow "first")
                               "\nfinished\nfirst\n```\n"
                               "When it started, another text of /count.c was saved.\n\n"
                               "/count.c changed since summon:\n\n"
                               "```diff\n@@ -1,4 +1,4 @@\n-line 1\n+one two line 1\n"
                               " line 2\n line 3\n line 4\n```\n")))))))

(defun ghost-companion-test--result (command output &optional code)
  (let ((source (assq 'compilation-finished ghost-companion--running))
	(saved (ghost-companion--saved))
	(outcome (if code (format "exited abnormally with code %d" code) "finished")))
    (with-temp-buffer
      (insert output)
      (ghost-companion--report-build
       (lambda (origin text &rest details)
	 (ghost-companion--emit source origin text details))
       default-directory command outcome (point-min) saved))))

(ert-deftest ghost-companion-test-cuts-a-failure-that-was-run-again ()
  (ghost-companion-test--with
    (with-current-buffer source
      (ghost-companion-test--summon '(compilation-finished . observe))
      (let ((lines (concat (mapconcat #'number-to-string (number-sequence 1 200) "\n") "\n"))
	    (check "seq 1 200; grep -c fixed count.c")
            (says (lambda (batch text) (should (string-search text batch)))))
        ;; It fails, fails again unchanged, and again after an edit.
        (ghost-companion-test--type 0 "one ")
        (save-buffer 0)
	(ghost-companion-test--result check (concat lines "0\n") 1)
	(ghost-companion-test--result check (concat lines "0\n") 1)
        (ghost-companion-test--type 1 "two ")
        (save-buffer 0)
	(ghost-companion-test--result check (concat lines "0\n") 1)
        ;; Another command fails once, and passes on other input.
	(ghost-companion-test--result "echo other; exit 1" "other\n" 1)
	(ghost-companion-test--result "echo other; exit 1 # again" "other\n" 1)
        (ghost-companion-test--type 2 "fixed ")
        (save-buffer 0)
	(ghost-companion-test--result check (concat lines "1\n"))
        ;; A passing run stays whole, twice the same and with odd output.
	(ghost-companion-test--result "printf 'odd\\001\\n\\n'" "odd\001\n\n")
	(ghost-companion-test--result "printf 'odd\\001\\n\\n'" "odd\001\n\n")
	(let ((batch (ghost-companion-test--batch 12))
              (cut (concat "\n```\n$ seq 1 200; grep -c fixed count.c\n"
                           "exited abnormally with code 1\n"
                           (mapconcat #'number-to-string (number-sequence 1 126) "\n")
                           "\n[Omitted: 298 more characters.]\n```\n"
                           "When it started, another text of /count.c was saved.\n\n")))
          ;; Each failure that was run again is there, in order and short,
          ;; of its own text, also the one that failed alike.
          (funcall says batch (concat "compilation-finished, at /, "
                                      "exited abnormally with code 1, run again below:\n"
                                      cut
                                      "compilation-finished, at /, "
                                      "exited abnormally with code 1, run again below:\n"
                                      cut
                                      "compilation-finished, at /, "
                                      "exited abnormally with code 1, run again below:\n"
                                      cut
                                      "compilation-finished, at /:\n\n```\n$ echo other; exit 1\n"
                                      "exited abnormally with code 1\nother\n```\n"
                                      "When it started, another text of /count.c was saved.\n\n"
                                      "compilation-finished, at /:\n\n```\n"
                                      "$ echo other; exit 1 # again\n"
                                      "exited abnormally with code 1\nother\n```\n"
                                      "When it started, another text of /count.c was saved.\n\n"
                                      "compilation-finished, at /:\n\n```\n"
                                      "$ seq 1 200; grep -c fixed count.c\nfinished\n1\n2\n"))
          (funcall says batch (concat "\n199\n200\n1\n```\n\n"
                                      "compilation-finished, at /:\n\n```\n"
                                      "$ printf 'odd\\001\\n\\n'\nfinished\nodd\001\n\n```\n\n"
                                      "compilation-finished, at /:\n\n```\n"
                                      "$ printf 'odd\\001\\n\\n'\nfinished\nodd\001\n\n```\n\n"
                                      "/count.c changed since summon:\n\n```diff\n"
                                      "@@ -1,4 +1,4 @@\n-line 1\n+one two fixed line 1\n")))
        ;; A long command is run again by the same one, not by one that
        ;; differs past what is kept of it, and still says how it ended
        ;; and how much of the command is left out.
        (ghost-companion-test--at 14)
        (let ((long (concat "exit 1 #" (make-string 1200 ?x))))
	  (ghost-companion-test--result (concat long "a") "" 1)
	  (ghost-companion-test--result (concat long "b") "" 1)
	  (ghost-companion-test--result (concat long "a") "" 1)
          ;; A blank line is output, unlike none.
	  (ghost-companion-test--result "echo" "\n")
	  (let ((batch (ghost-companion-test--batch 24)))
            (should (string-prefix-p
                     (concat "Activity in Emacs, oldest first:\n\n"
                             "compilation-finished, at /, exited abnormally with code 1, "
                             "run again below:\n\n```\n$ exit 1 #"
                             (make-string 992 ?x) "\n[Omitted: 209 more characters.]\n"
                             "exited abnormally with code 1, without output\n```\n\n"
                             "compilation-finished, at /:\n\n```\n$ exit 1 #"
                             (make-string 992 ?x) "\n[Omitted: 209 more characters.]\n"
                             "exited abnormally with code 1, without output\n```\n\n"
                             "compilation-finished, at /:\n\n```\n$ exit 1 #")
                     batch))
            (should (string-suffix-p
                     (concat "exited abnormally with code 1, without output\n```\n\n"
                             "compilation-finished, at /:\n\n```\n$ echo\nfinished\n\n```\n")
                     batch))))
        ;; Of much output the start is taken, and no more is copied.  A
        ;; failure that was run again is cut short, the last one as any
        ;; long event is, and each counts all that it leaves out.
        (ghost-companion-test--at 30)
        (let* ((copied 0)
               (substring (symbol-function 'buffer-substring-no-properties))
               (counts
                (lambda (batch)
                  (let ((start 0) counts)
                    (while (string-match
                            (concat "^compilation-finished, at /\\(.*\\):\n\n```\n"
                                    "\\$ \\(.*\\)\n.*\n\\(\\(?:[0-9]+\n\\)+\\)"
                                    "\\[Omitted: \\([0-9]+\\) more characters\\.\\]\n```\n")
                            batch start)
                      (setq start (match-end 0))
                      (push (list (match-string 1 batch) (match-string 2 batch)
                                  (+ (length (match-string 3 batch))
                                     (string-to-number (match-string 4 batch))))
                            counts))
                    (should (< (length batch) 10000))
                    (reverse counts)))))
          (cl-letf (((symbol-function 'buffer-substring-no-properties)
                     (lambda (start end)
                       (setq copied (max copied (- end start)))
                       (funcall substring start end))))
	    (let* ((prefix (mapconcat #'number-to-string (number-sequence 1 1200) "\n"))
		   (output (concat prefix (make-string (- 1288895 (length prefix)) ?1))))
	      (dotimes (_ 2)
		(ghost-companion-test--result "seq 1 200000; exit 2" output 2)))
            ;; 1288895 characters were printed, of which 396 are in 126 lines.
	    (let ((batch (ghost-companion-test--batch 40)))
              (should (string-prefix-p
                       (concat "Activity in Emacs, oldest first:\n\n"
                               "compilation-finished, at /, exited abnormally with code 2, "
                               "run again below:\n\n```\n$ seq 1 200000; exit 2\n"
                               "exited abnormally with code 2\n"
                               (mapconcat #'number-to-string (number-sequence 1 126) "\n")
                               "\n[Omitted: 1288499 more characters.]\n```\n\n"
                               "compilation-finished, at /:\n\n```\n$ seq 1 200000; exit 2\n"
                               "exited abnormally with code 2\n1\n2\n")
                       batch))
              (should (equal (funcall counts batch)
                             '((", exited abnormally with code 2, run again below"
                                "seq 1 200000; exit 2" 1288895)
                               ("" "seq 1 200000; exit 2" 1288895))))))
          (should (<= copied ghost-companion--event-limit)))
        ;; Each of two builds says what it does not know of a file that
        ;; cannot be read back.
        (ghost-companion-test--at 60)
        (set-buffer-modified-p t)
        (let ((ghost-companion--baseline-limit 10))
	  (ghost-companion-test--result "echo same" "same\n")
	  (ghost-companion-test--result "echo same" "same\n"))
        (set-buffer-modified-p nil)
        (let ((known (concat "compilation-finished, at /:\n\n```\n$ echo same\nfinished\nsame\n```\n"
                             "What was saved of /count.c when it started is not known.\n")))
	  (should (equal (ghost-companion-test--batch 70)
                         (concat "Activity in Emacs, oldest first:\n\n" known "\n" known))))
        ;; A save between two builds is told, of a file that only later
        ;; comes to be followed.
        (ghost-companion-mode -1)
        (set-buffer-modified-p t)
        (ghost-companion-mode 1)
        (ghost-companion-test--at 80)
	(ghost-companion-test--result "echo same" "same\n")
        (save-buffer 0)
	(ghost-companion-test--result "echo same" "same\n")
        (ghost-companion-test--type 81 "more ")
        (should (string-prefix-p
                 (concat "Activity in Emacs, oldest first:\n\n"
                         "compilation-finished, at /:\n\n```\n$ echo same\nfinished\nsame\n```\n"
                         "What was saved of /count.c when it started is not known.\n\n"
                         "compilation-finished, at /:\n\n```\n$ echo same\nfinished\nsame\n```\n"
                         "When it started, /count.c was saved as before the changes below.\n\n"
                         "/count.c changed since summon, with changes not yet saved:\n")
		 (ghost-companion-test--batch 91)))))))

(ert-deftest ghost-companion-test-a-failure-is-run-again-by-a-later-build-only ()
  (ghost-companion-test--with
    (with-current-buffer source
      (ghost-companion-test--summon '(compilation-finished . observe))
      (let* ((script (expand-file-name "step.sh" root))
             (go (expand-file-name "go" bin))
             (fails (lambda ()
                      (when (file-exists-p script) (delete-file script))
                      (write-region "echo failed; exit 1\n" nil script)
                      (ghost-companion-test--build "sh step.sh")))
             ;; Once the shell has read it, the script may be another.
             (wait (lambda ()
                     (let ((deadline (+ (float-time) 10)))
                       (while (and (not (file-exists-p (expand-file-name "read" root)))
                                   (< (float-time) deadline))
                         (accept-process-output nil 0.05))
                       (delete-file (expand-file-name "read" root)))))
             ;; The same command, slow to pass.
             (passes (lambda ()
                       (delete-file script)
                       (when (file-exists-p go) (delete-file go))
                       (write-region (concat "touch read; "
                                             (ghost-companion-test--gated go "passed"))
                                     nil script)
                       (prog1 (ghost-companion-test--start "sh step.sh")
                         (funcall wait))))
             (again (concat "compilation-finished, at /, exited abnormally with code 1, "
                            "run again below:\n\n"))
             (failed (concat "```\n$ sh step.sh\nexited abnormally with code 1\nfailed\n```\n\n"))
             (passed "compilation-finished, at /:\n\n```\n$ sh step.sh\nfinished\npassed\n```\n"))
        ;; Twice at once: the one that started first passes after the
        ;; other failed.
        (let ((first (funcall passes)))
          (funcall fails)
          (write-region "" nil go)
          (ghost-companion-test--end first))
	(should (equal (ghost-companion-test--batch 10)
                       (concat "Activity in Emacs, oldest first:\n\n"
                               "compilation-finished, at /:\n\n" failed passed)))
        ;; It fails, a slow run of it starts, and it fails alike once more
        ;; before that one passes: only the first failure was run again.
        (ghost-companion-test--at 20)
        (funcall fails)
        (let ((slow (funcall passes)))
          (funcall fails)
          (write-region "" nil go)
          (ghost-companion-test--end slow))
	(should (equal (ghost-companion-test--batch 30)
                       (concat "Activity in Emacs, oldest first:\n\n"
                               again failed
                               "compilation-finished, at /:\n\n" failed passed)))
        ;; The same when the first failure is the last of the two to end.
        (ghost-companion-test--at 40)
        (delete-file script)
        (write-region (concat "touch read; "
                              (ghost-companion-test--gated (expand-file-name "stop" bin) "failed")
                              "; exit 1")
                      nil script)
        (let ((first (ghost-companion-test--start "sh step.sh")))
          (funcall wait)
          (let ((slow (funcall passes)))
            (funcall fails)
            (write-region "" nil (expand-file-name "stop" bin))
            (ghost-companion-test--end first)
            (write-region "" nil go)
            (ghost-companion-test--end slow)))
	(should (equal (ghost-companion-test--batch 50)
                       (concat "Activity in Emacs, oldest first:\n\n"
                               "compilation-finished, at /:\n\n" failed
                               again failed passed)))
        ;; Both are run again by one that started after them.
        (ghost-companion-test--at 60)
        (funcall fails)
        (funcall fails)
        (let ((slow (funcall passes)))
          (write-region "" nil go)
          (ghost-companion-test--end slow))
	(should (equal (ghost-companion-test--batch 70)
                       (concat "Activity in Emacs, oldest first:\n\n"
                               again failed again failed passed)))))))

(ert-deftest ghost-companion-test-says-what-it-does-not-know-of-a-build ()
  (ghost-companion-test--with
    (with-current-buffer source
      (ghost-companion-test--summon '(compilation-finished . observe))
      (let ((silent ghost-companion-test--silent)
            (go (expand-file-name "go" bin)))
        (ghost--event (ghost-test--snapshot
                       (ghost-test--entry :id 1 :kind "user" :text "Hi" :askId "a")))
        ;; A file with changes not saved, first followed as the build
        ;; runs: what was saved of it then was never seen.
        (set-buffer-modified-p t)
        (let ((build (ghost-companion-test--start (ghost-companion-test--gated go "built"))))
          (ghost-companion-test--type 0 "one ")
          (write-region "" nil go)
          (ghost-companion-test--end build))
        (should (string-search
                 (concat "built\n```\n"
                         "What was saved of /count.c when it started is not known.\n\n"
                         "/count.c changed since summon, with changes not yet saved:\n")
		 (ghost-companion-test--batch 10)))
        ;; Nor when it was saved as the build ran, before its first change.
        (delete-file go)
        (ghost-companion-mode -1)
        (ghost-companion-mode 1)
        (let ((build (ghost-companion-test--start (ghost-companion-test--gated go "built"))))
          (save-buffer 0)
          (ghost-companion-test--type 12 "and ")
          (write-region "" nil go)
          (ghost-companion-test--end build))
        (should (string-search
                 (concat "built\n```\n"
                         "What was saved of /count.c when it started is not known.\n\n"
                         "/count.c changed since summon, with changes not yet saved:\n")
		 (ghost-companion-test--batch 22)))
        ;; A look as a build runs moves the baseline past what it found.
        (delete-file go)
        (ghost-companion-mode -1)
        (save-buffer 0)
        (ghost-companion-mode 1)
        (let ((build (ghost-companion-test--start (ghost-companion-test--gated go "built"))))
          (ghost-companion-test--type 25 "two ")
          (ghost-companion-test--wait (ghost-companion-test--look :reply silent))
          (write-region "" nil go)
          (ghost-companion-test--end build))
        (should (string-suffix-p
                 (concat "built\n```\n"
                         "What was saved of /count.c when it started is not known.\n")
		 (ghost-companion-test--batch 35)))
        ;; A reset as a build runs: nothing is known of the files it found.
        (delete-file go)
        (ghost-companion-test--type 40 "three ")
        (save-buffer 0)
        (let ((build (ghost-companion-test--start (ghost-companion-test--gated go "built"))))
          (ghost--event (ghost-test--snapshot (ghost-test--entry :id 9 :kind "reset")))
          (ghost-companion-test--type 41 "four ")
          (write-region "" nil go)
          (ghost-companion-test--end build))
        (should (string-search
                 (concat "built\n```\n"
                         "What was saved of /count.c when it started is not known.\n\n"
                         "/count.c changed since the session was reset, "
                         "with changes not yet saved:\n")
		 (ghost-companion-test--batch 51)))))))

(ert-deftest ghost-companion-test-names-a-few-files-a-build-found-otherwise ()
  (ghost-companion-test--with
    (let ((others (mapcar (lambda (name)
                            (write-region "int y;\n" nil (expand-file-name name root))
                            (find-file-noselect (expand-file-name name root)))
                          '("a.c" "b.c" "c.c")))
          (ghost-companion--otherwise-limit 2))
      (unwind-protect
          (with-current-buffer source
            (ghost-companion-test--summon '(compilation-finished . observe))
            ;; Three files with changes not saved as the build starts.
            (dolist (other others)
              (with-current-buffer other (insert "int x;\n")))
            (ghost-companion-test--build "echo built")
            (should (string-search
                     (concat "built\n```\n"
                             "When it started, /a.c was saved as before the changes below.\n"
                             "When it started, /b.c was saved as before the changes below.\n"
                             "[Omitted: 1 more files that were saved otherwise.]\n\n"
                             "/a.c changed since summon, with changes not yet saved:\n")
		     (ghost-companion-test--batch 10))))
        (dolist (other others)
          (with-current-buffer other (set-buffer-modified-p nil))
          (kill-buffer other))))))

(ert-deftest ghost-companion-test-names-no-file-that-left-the-conversation ()
  (ghost-companion-test--with
    (with-current-buffer source
      (ghost-companion-test--summon '(compilation-finished . observe))
      ;; No room for a copy of what the build finds.
      (let ((ghost-companion--baselines-limit (+ (buffer-size) 10))
            (go (expand-file-name "go" bin)))
        (ghost-companion-test--type 0 "one ")
        (save-buffer 0)
        ;; Started elsewhere in the project: whose the build is does not
        ;; turn on this buffer.
        (let ((build (with-temp-buffer
                       (setq default-directory root)
                       (ghost-companion-test--start
                        (ghost-companion-test--gated go "built")))))
          ;; The ghost sees a later text as the build runs.
          (ghost-companion-test--type 1 "two ")
          (ghost-companion-test--wait
           (ghost-companion-test--look :reply ghost-companion-test--silent))
          ;; Then `ghost-ask' answers this buffer elsewhere.
          (setq-local ghost-agent "bob")
          (write-region "" nil go)
          (ghost-companion-test--end build))
	(should (equal (ghost-companion-test--batch 11)
                       (concat "Activity in Emacs, oldest first:\n\n"
                               "compilation-finished, at /:\n\n```\n$ "
                               (ghost-companion-test--gated go "built")
                               "\nfinished\nbuilt\n```\n")))
	(should (eq (gethash (buffer-file-name) (ghost-session-files ghost-companion--session)) 'other))
        (kill-local-variable 'ghost-agent)))))

(ert-deftest ghost-companion-test-keeps-what-a-build-found-within-the-room ()
  (ghost-companion-test--with
    (with-current-buffer source
      (ghost-companion-test--summon '(compilation-finished . observe))
      ;; Room for the baseline of `count.c', and not for another copy.
      (let ((ghost-companion--baselines-limit (+ (buffer-size) 10))
            (go (expand-file-name "go" bin)))
        (ghost-companion-test--type 0 "one ")
        (save-buffer 0)
        (let ((build (ghost-companion-test--start (ghost-companion-test--gated go "built"))))
          (should-not (cdr (ghost-companion--file-built (ghost-companion--entry))))
          (ghost-companion-test--type 1 "two ")
          (write-region "" nil go)
          (ghost-companion-test--end build))
        ;; Without the copy, the build is still not said to be of the
        ;; text as it is now.
        (should (string-suffix-p
                 (concat "built\n```\n"
                         "When it started, another text of /count.c was saved.\n\n"
                         "/count.c changed since summon, with changes not yet saved:\n\n"
                         "```diff\n@@ -1,4 +1,4 @@\n-line 1\n+one two line 1\n"
                         " line 2\n line 3\n line 4\n```\n")
		 (ghost-companion-test--batch 11)))))))

(ert-deftest ghost-companion-test-consolidates-a-session-with-a-c-program ()
  (skip-unless (executable-find "cc"))
  (ghost-companion-test--with
    (let ((program (lambda (increment)
                     (concat "#include <stdio.h>\n\n"
                             "int main(int argc, char **argv) {\n"
                             "\tFILE *file = argc > 1 ? fopen(argv[1], \"r\") : NULL;\n"
                             "\tint c, lines = 0;\n\n"
                             "\tif (!file)\n\t\treturn 2;\n"
                             "\twhile ((c = getc(file)) != EOF)\n"
                             "\t\tif (c == '\\n')\n"
                             "\t\t\t" increment "\n"
                             "\tprintf(\"%d\\n\", lines);\n"
                             "\treturn 0;\n}\n")))
          (run (lambda (input)
                 (ghost-companion-test--build (concat "cc -o count count.c && ./count " input))))
          (remark (ghost-test--entry :id 2 :kind "assistant" :toolCalls []
                                     :text "Try a file containing just the letter x.")))
      (write-region "x" nil (expand-file-name "one.txt" root))
      (write-region "a\nb\nc" nil (expand-file-name "two.txt" root))
      (with-current-buffer source
        ;; A counter that does not count yet, before the ghost is summoned.
        (erase-buffer)
        (insert (funcall program ";"))
        (save-buffer 0)
        (ghost-companion-test--summon '(buffer-edit . context)
                                      '(compilation-finished . observe))
        (ghost--event (ghost-test--snapshot
                       (ghost-test--entry :id 1 :kind "user" :text "Hi" :askId "a")))
        ;; The build fails on a typo.
        (goto-char (point-min))
        (search-forward "\t\t\t;")
        (delete-char -1)
        (ghost-companion-test--type 0 "lines++")
        (save-buffer 0)
        (funcall run "one.txt")
        ;; Fixed, it runs, with a wrong answer: one line counts as none.
        (ghost-companion-test--type 4 ";")
        (save-buffer 0)
        (funcall run "one.txt")
        ;; Again unchanged, on a second input.
        (ghost-companion-test--at 8)
        (setq ghost-companion-test--input 8)
        (funcall run "two.txt")
        (ghost-companion-test--at 10.5)
        (should-not ghost-companion--process)
        ;; One observation, after the window and the pause.
        (let ((batch (ghost-companion-test--deliver 11 :reply ghost-companion-test--remark)))
          (should (equal (ghost-companion-test--file bin "observe.calls")
                         (format "observe --json --id %s\n"
                                 (cadr (split-string (ghost-companion-test--file bin "observe.calls")
                                                     "--id \\|\n")))))
          ;; The failure is short, said to have been run again and to be
          ;; of another text; nothing says its program ran.  A compiler
          ;; that colours what it says is read without the colours.
          (should (string-match
                   (concat "\\`Activity in Emacs, oldest first:\n\n"
                           "compilation-finished, at /, exited abnormally with code 1, "
                           "run again below:\n\n"
                           "```\n\\$ cc -o count count\\.c && \\./count one\\.txt\n"
                           "exited abnormally with code 1\n"
                           ;; A compiler may first say in which function.
                           "[^z-a]*count\\.c:1[12]:[^z-a]*error[^z-a]*```\n"
                           "When it started, another text of /count\\.c was saved\\.\n\n")
                   batch))
          (should (< (match-end 0) 800))
          (should-not (string-search "\e" batch))
          ;; Both runs follow, each with its input and its answer, of the
          ;; text the one diff leads to.
          (should (equal (substring batch (match-end 0))
                         (concat "compilation-finished, at /:\n\n"
                                 "```\n$ cc -o count count.c && ./count one.txt\nfinished\n0\n```\n\n"
                                 "compilation-finished, at /:\n\n"
                                 "```\n$ cc -o count count.c && ./count two.txt\nfinished\n2\n```\n\n"
                                 "/count.c changed since summon:\n\n"
                                 "```diff\n@@ -8,7 +8,7 @@\n"
                                 " \t\treturn 2;\n"
                                 " \twhile ((c = getc(file)) != EOF)\n"
                                 " \t\tif (c == '\\n')\n"
                                 "-\t\t\t;\n"
                                 "+\t\t\tlines++;\n"
                                 " \tprintf(\"%d\\n\", lines);\n"
                                 " \treturn 0;\n"
                                 " }\n```\n"))))
        (should (equal (ghost-companion-test--file bin "observe.cwd")
                       (concat (directory-file-name root) "\n")))
        ;; The remark is an ordinary answer, and "Why?" an ordinary ask
        ;; in the same conversation.
        (ghost--event `((type . "entry") (entry . ,remark)))
        (should (= (ghost-companion-test--count "ghost › Try a file containing just the letter x\\.") 1))
        (let (asked)
          (cl-letf (((symbol-function 'ghost--read-ask) (lambda (_prompt) "Why?"))
                    ((symbol-function 'ghost--ask)
                     (lambda (text _dir how &optional _context)
                       (setq asked (list text how ghost--selection)))))
            (ghost-ask))
	  (should (equal asked (list "Why?" 'ask (ghost-companion--selection)))))
        ;; The ghost saw the program: the next run has its answer alone.
        (ghost-companion-test--at 20)
        (funcall run "two.txt")
        (should (equal (ghost-companion-test--deliver 30 :reply ghost-companion-test--silent)
                       (concat "Activity in Emacs, oldest first:\n\n"
                               "compilation-finished, at /:\n\n"
                               "```\n$ cc -o count count.c && ./count two.txt\nfinished\n2\n```\n")))
        (should (= (length (split-string (ghost-companion-test--file bin "observe.calls")
                                         "\n" t))
                   2))))))

;;;; Activity log

(ert-deftest ghost-companion-test-log-scopes-entries-to-the-summoned-project ()
  (ghost-companion-test--with
    (let* ((sub (expand-file-name "sub/" root))
           (nested (expand-file-name "vendor/" root))
           (outside (file-name-as-directory (file-truename (make-temp-file "ghost-outside" t))))
           (link (expand-file-name "escape" root)))
      (make-directory sub)
      (make-directory nested)
      (make-symbolic-link outside link)
      (unwind-protect
          (progn
            ;; Nothing happens while not summoned.
            (ghost-companion-mode -1)
            (should-not (ghost-companion-log 'command root "$ echo off" t))
            (should-not (get-buffer "*ghost-activity*"))
            ;; Summon again: entries in root and subdirs are kept; outside,
            ;; remote, escaping symlink and nested project are dropped.
            (with-current-buffer source (ghost-companion-mode 1))
            (cl-letf (((symbol-function 'project-current)
                       (lambda (&rest _)
                         (cons 'transient
                               (if (file-in-directory-p default-directory nested) nested root)))))
              (ghost-companion-test--at 10)
              (should-not (ghost-companion-log 'command root "$ echo one" t))
              (ghost-companion-test--at 15)
              (let ((default-directory root))
                (should-not (ghost-companion-log 'note "sub" "relative note")))
              ;; Repeating the same text writes a new entry, never changing old ones.
              (should-not (ghost-companion-log 'command root "$ echo one" t))
              ;; Dropped entries.
              (should-not (ghost-companion-log 'command outside "outside" t))
              (should-not (ghost-companion-log 'command link "symlink escape" t))
              (should-not (ghost-companion-log 'command nested "nested project" t))
              (should-not (ghost-companion-log 'command "/ssh:host:/src/" "remote" t))
              (should-not (ghost-companion-log nil root "no kind"))
              (should-not (ghost-companion-log 'command root "   "))
              (should-not (ghost-companion-log 'command nil "no dir")))
            (let ((entries (ghost-session-log ghost-companion--session)))
              (should (= (length entries) 3))
              (pcase-let ((`(,e1 ,e2 ,e3) entries))
                (should (= (ghost-log-entry-seq e1) 1))
                (should (= (ghost-log-entry-time e1) 10))
                (should (eq (ghost-log-entry-kind e1) 'command))
                (should (equal (ghost-log-entry-dir e1) (directory-file-name root)))
                (should (equal (ghost-log-entry-place e1) "/"))
                (should (equal (ghost-log-entry-text e1) "$ echo one"))
                (should (eq (ghost-log-entry-look e1) t))
                (should (= (ghost-log-entry-seq e2) 2))
                (should (= (ghost-log-entry-time e2) 15))
                (should (eq (ghost-log-entry-kind e2) 'note))
                (should (equal (ghost-log-entry-dir e2) (directory-file-name sub)))
                (should (equal (ghost-log-entry-place e2) "/sub"))
                (should (equal (ghost-log-entry-text e2) "relative note"))
                (should-not (ghost-log-entry-look e2))
                (should (= (ghost-log-entry-seq e3) 3))
                (should (equal (ghost-log-entry-text e3) "$ echo one"))))
            ;; Dismissal drops the log and clears `*ghost-activity*'; a new summon starts clean.
            (ghost-companion-mode -1)
            (should-not ghost-companion--session)
            (should (equal (with-current-buffer "*ghost-activity*"
                             (save-restriction (widen) (buffer-string)))
                           ""))
            (should-not (ghost-companion-log 'command root "after dismiss" t))
            (with-current-buffer source (ghost-companion-mode 1))
            (should-not (ghost-session-log ghost-companion--session))
            (should (= (ghost-session-seq ghost-companion--session) 0))
            (should (= (ghost-session-position ghost-companion--session) 0))
            (should (equal (with-current-buffer "*ghost-activity*" (buffer-string)) "")))
        (delete-directory outside t)))))

(ert-deftest ghost-companion-test-log-cuts-long-text-in-the-middle ()
  (ghost-companion-test--with
    ;; Exactly 4,000 characters stays whole.
    (let ((exact (make-string 4000 ?a)))
      (ghost-companion-log 'command root exact)
      (should (equal (ghost-log-entry-text (car (ghost-session-log ghost-companion--session)))
                     exact)))
    ;; Multi-line text over 4,000 characters keeps head and tail at line
    ;; boundaries with an exact omitted count.
    (let* ((lines (cl-loop for i from 1 to 100
                           collect (format "line-%03d %s\n" i (make-string 50 ?x))))
           (whole (apply #'concat lines)))
      (should (> (length whole) 4000))
      (ghost-companion-log 'command root whole)
      (let* ((text (ghost-log-entry-text (car (last (ghost-session-log ghost-companion--session))))))
        (should (string-prefix-p "line-001 " text))
        (should (string-suffix-p (car (last lines)) text))
        (should (string-match "\\`\\([[:ascii:]\n]*?\\)\\[Omitted: \\([0-9]+\\) characters\\.\\]\n\\([[:ascii:]\n]*\\)\\'"
                              text))
        (let ((head (match-string 1 text))
              (omitted (string-to-number (match-string 2 text)))
              (tail (match-string 3 text)))
          (should (string-suffix-p "\n" head))
          (should (= (+ (length head) omitted (length tail)) (length whole)))
          (should (<= (+ (length head) (length tail)) 4000)))))
    ;; One long line with no newlines keeps head and tail directly.
    (let* ((whole (concat (make-string 3000 ?a) (make-string 2000 ?m) (make-string 3000 ?z))))
      (ghost-companion-log 'command root whole)
      (let ((text (ghost-log-entry-text (car (last (ghost-session-log ghost-companion--session))))))
        (should (equal text
                       (concat (make-string 2000 ?a)
                               "\n[Omitted: 4000 characters.]\n"
                               (make-string 2000 ?z))))))))

(ert-deftest ghost-companion-test-log-bounds-list-and-buffer ()
  (ghost-companion-test--with
    (let ((ghost-companion--log-limit 200))
      ;; First entry is sent, then later entries push both sent and unsent
      ;; oldest entries past the bound.
      (ghost-companion-log 'command root (make-string 50 ?a))
      (setf (ghost-session-position ghost-companion--session) 1)
      (ghost-companion-log 'command root (make-string 50 ?b))
      (ghost-companion-log 'command root (make-string 50 ?c))
      (ghost-companion-log 'command root (make-string 50 ?d))
      (let* ((entries (ghost-session-log ghost-companion--session))
             (seqs (mapcar #'ghost-log-entry-seq entries))
             (buf-text (with-current-buffer "*ghost-activity*"
                         (buffer-substring-no-properties (point-min) (point-max)))))
        ;; Entry 1 (sent) and entry 2 (unsent!) were dropped from both list
        ;; and buffer; only entries 3 and 4 remain.
        (should (equal seqs '(3 4)))
        (should (<= (length buf-text) ghost-companion--log-limit))
        (should-not (string-search (make-string 50 ?a) buf-text))
        (should-not (string-search (make-string 50 ?b) buf-text))
        (should (string-search (make-string 50 ?c) buf-text))
        (should (string-search (make-string 50 ?d) buf-text))
        (should-not (string-prefix-p "\n" buf-text))
        (should (equal buf-text
                       (string-join (mapcar #'ghost-companion--format-entry entries) "\n"))))
      ;; Next look notices the dropped unsent entry (seq 2) via sequence numbers.
      (let ((ghost-companion--log-limit 1000000))
        (with-current-buffer source
          (ghost-companion-test--wait
           (ghost-companion-test--look :reply ghost-companion-test--silent)))
        (let ((batch (ghost-companion-test--file bin "observe.in")))
          (should (string-prefix-p "[Omitted: 1 earlier entry.]\n\n" batch))
          (should (string-search (make-string 50 ?c) batch))
          (should (string-search (make-string 50 ?d) batch))
          (should (= (ghost-session-position ghost-companion--session) 5)))))))

(ert-deftest ghost-companion-test-activity-buffer-survives-being-killed ()
  (ghost-companion-test--with
    (let ((sub (expand-file-name "src/" root)))
      (make-directory sub)
      (cl-letf (((symbol-function 'project-current)
                 (lambda (&rest _) (cons 'transient root))))
        (ghost-companion-test--at 42)
        (ghost-companion-log 'command root "$ make")
        (ghost-companion-test--at 99)
        (ghost-companion-log 'note sub "check bounds"))
      (let* ((buf (get-buffer "*ghost-activity*"))
             (before (with-current-buffer buf
                       (should buffer-read-only)
                       (should (eq buffer-undo-list t))
                       (buffer-substring-no-properties (point-min) (point-max)))))
        (should (equal before
                       (concat (format "[%s] command /\n$ make\n\n"
                                       (format-time-string "%H:%M:%S" 42))
                               (format "[%s] note /src\ncheck bounds\n"
                                       (format-time-string "%H:%M:%S" 99)))))
        ;; Killing `*ghost-activity*' loses nothing: remade from the list.
        (kill-buffer buf)
        (should-not (get-buffer "*ghost-activity*"))
        (let ((remade (ghost-companion--activity-buffer)))
          (with-current-buffer remade
            (should buffer-read-only)
            (should (eq buffer-undo-list t))
            (should (equal (buffer-substring-no-properties (point-min) (point-max))
                           before))))
        ;; Kill again and append a third entry: buffer is remade with all three.
        (kill-buffer "*ghost-activity*")
        (ghost-companion-test--at 120)
        (ghost-companion-log 'command root "$ ./count")
        (let ((three (concat before "\n"
                             (format "[%s] command /\n$ ./count\n"
                                     (format-time-string "%H:%M:%S" 120)))))
          (with-current-buffer "*ghost-activity*"
            (should buffer-read-only)
            (should (eq buffer-undo-list t))
            (should (equal (buffer-substring-no-properties (point-min) (point-max))
                           three)))
          ;; Kill and reuse the name as an empty ordinary buffer (as `switch-to-buffer'
          ;; does): initialized in place on next update.
          (kill-buffer "*ghost-activity*")
          (let ((reopened (get-buffer-create "*ghost-activity*")))
            (ghost-companion-test--at 125)
            (ghost-companion-log 'command root "$ ./count -l")
            (let ((four (concat three "\n"
                                (format "[%s] command /\n$ ./count -l\n"
                                        (format-time-string "%H:%M:%S" 125)))))
              (should (eq (get-buffer "*ghost-activity*") reopened))
              (with-current-buffer "*ghost-activity*"
                (should (derived-mode-p 'ghost-activity-mode))
                (should buffer-read-only)
                (should (eq buffer-undo-list t))
                (should (equal (buffer-substring-no-properties (point-min) (point-max))
                               four)))
              ;; Kill and reuse the name with unsaved user content: preserve the
              ;; unrelated buffer by renaming it rather than erasing its text.
              (kill-buffer "*ghost-activity*")
              (let ((scratch (get-buffer-create "*ghost-activity*")))
                (unwind-protect
                    (progn
                      (with-current-buffer scratch
                        (insert "unsaved user notes"))
                      (ghost-companion-test--at 128)
                      (ghost-companion-log 'command root "$ ./count -w")
                      (should-not (eq (get-buffer "*ghost-activity*") scratch))
                      (with-current-buffer scratch
                        (should-not (derived-mode-p 'ghost-activity-mode))
                        (should-not buffer-read-only)
                        (should-not (eq buffer-undo-list t))
                        (should (equal (buffer-string) "unsaved user notes")))
                      (with-current-buffer "*ghost-activity*"
                        (should (derived-mode-p 'ghost-activity-mode))
                        (should buffer-read-only)
                        (should (eq buffer-undo-list t))
                        (should (equal (buffer-substring-no-properties (point-min) (point-max))
                                       (concat four "\n"
                                               (format "[%s] command /\n$ ./count -w\n"
                                                       (format-time-string "%H:%M:%S" 128)))))))
                  (when (buffer-live-p scratch) (kill-buffer scratch))))
              ;; Narrowing `*ghost-activity*' does not misplace appends or trims.
              (with-current-buffer "*ghost-activity*"
                (goto-char (point-min))
                (narrow-to-region (point-min) (line-end-position)))
              (let ((ghost-companion--log-limit 120))
                (ghost-companion-test--at 130)
                (ghost-companion-log 'command root (make-string 40 ?q))
                (with-current-buffer "*ghost-activity*"
                  (let* ((entries (ghost-session-log ghost-companion--session))
                         (full (save-restriction
                                 (widen)
                                 (buffer-substring-no-properties (point-min) (point-max)))))
                    (should (equal full
                                   (string-join (mapcar #'ghost-companion--format-entry entries)
                                                "\n")))))))))))))

(ert-deftest ghost-companion-test-log-file-appends-json-lines ()
  (should-not (eval (car (get 'ghost-companion-log-file 'standard-value)) t))
  (ghost-companion-test--with
    (let ((file (expand-file-name "activity.jsonl" bin)))
      ;; Off by default: nothing is written.
      (ghost-companion-log 'command root "$ echo quiet")
      (should-not (file-exists-p file))
      ;; Pre-existing content is never truncated or read back.
      (write-region "{\"existing\":true}\n" nil file nil 'silent)
      (let ((ghost-companion-log-file file))
        (ghost-companion-test--at 60)
        (ghost-companion-log 'command root "$ make\nok" t)
        (ghost-companion-test--at 120)
        (ghost-companion-log 'note root "plain note")
        ;; Dismiss and summon anew: file keeps growing and is never read back.
        (ghost-companion-mode -1)
        (with-current-buffer source (ghost-companion-mode 1))
        (should-not (ghost-session-log ghost-companion--session))
        (ghost-companion-test--at 180)
        (ghost-companion-log 'command root "$ test"))
      (let* ((lines (split-string (ghost-companion-test--file bin "activity.jsonl") "\n" t))
             (parsed (mapcar (lambda (line) (json-parse-string line :object-type 'alist))
                             lines)))
        (should (= (length parsed) 4))
        (should (equal (nth 0 parsed) '((existing . t))))
        (let ((e1 (nth 1 parsed))
              (e2 (nth 2 parsed))
              (e3 (nth 3 parsed)))
          (should (= (alist-get 'seq e1) 2))
          (should (equal (alist-get 'time e1) "1970-01-01T00:01:00Z"))
          (should (equal (alist-get 'kind e1) "command"))
          (should (equal (alist-get 'dir e1) (directory-file-name root)))
          (should (equal (alist-get 'text e1) "$ make\nok"))
          (should (eq (alist-get 'look e1) t))
          (should (= (alist-get 'seq e2) 3))
          (should (equal (alist-get 'time e2) "1970-01-01T00:02:00Z"))
          (should (equal (alist-get 'kind e2) "note"))
          (should (eq (alist-get 'look e2) :false))
          ;; Fresh summon started seq at 1 again, appended without truncation.
          (should (= (alist-get 'seq e3) 1))
          (should (equal (alist-get 'time e3) "1970-01-01T00:03:00Z"))
          (should (equal (alist-get 'text e3) "$ test")))))
    ;; A relative `ghost-companion-log-file' resolves against the summoned root,
    ;; regardless of the caller's `default-directory'.
    (let ((sub (expand-file-name "sub/" root))
          (ghost-companion-log-file "relative.jsonl"))
      (make-directory sub)
      (cl-letf (((symbol-function 'project-current)
                 (lambda (&rest _) (cons 'transient root))))
        (let ((default-directory sub))
          (ghost-companion-log 'command sub "$ from-sub"))
        (let ((default-directory bin))
          (ghost-companion-log 'command root "$ from-elsewhere")))
      (should-not (file-exists-p (expand-file-name "relative.jsonl" sub)))
      (should-not (file-exists-p (expand-file-name "relative.jsonl" bin)))
      (let* ((rel (expand-file-name "relative.jsonl" root))
             (lines (split-string (ghost-companion-test--file root "relative.jsonl") "\n" t)))
        (should (= (length lines) 2))
        (should (= (file-modes rel) #o600))))))

(ert-deftest ghost-companion-test-look-moves-position-by-outcome ()
  (ghost-companion-test--with
    (with-current-buffer source
      ;; 1. Remark advances position; entries logged while in flight stay unsent.
      (ghost-companion-test--at 10)
      (ghost-companion-log 'command root "$ cc count.c")
      (let* ((gate (expand-file-name "go" bin))
             (proc (ghost-companion-test--look :reply ghost-companion-test--remark :wait gate)))
        (let ((shown (with-current-buffer "*ghost-activity*"
                       (buffer-substring-no-properties (point-min) (point-max)))))
          (ghost-companion-test--at 12)
          (ghost-companion-log 'command root "$ ./a.out")
          (write-region "" nil gate)
          (ghost-companion-test--wait proc)
          ;; Sent text matches what `*ghost-activity*' showed for entries 1..2.
          (should (equal (ghost-companion-test--file bin "observe.in") shown)))
        (should (= (ghost-session-position ghost-companion--session) 2))
        (delete-file gate))
      ;; 2. Silent advances position, sending only entries after seq 2.
      (ghost-companion-test--at 20)
      (ghost-companion-test--wait
       (ghost-companion-test--look :reply ghost-companion-test--silent))
      (let ((batch (ghost-companion-test--file bin "observe.in")))
        (should-not (string-search "$ cc count.c" batch))
        (should (string-search "$ ./a.out" batch)))
      (should (= (ghost-session-position ghost-companion--session) 4))
      ;; 3. Busy leaves position unchanged.
      (ghost-companion-test--at 30)
      (ghost-companion-log 'command root "$ make busy")
      (ghost-companion-test--wait
       (ghost-companion-test--look :reply ghost-companion-test--busy :exit "3"))
      (should (= (ghost-session-position ghost-companion--session) 4))
      ;; 4. Failure leaves position unchanged; earlier unsent entries go again.
      (ghost-companion-test--at 40)
      (ghost-companion-test--wait
       (ghost-companion-test--look
        :reply "{\"type\":\"observed\",\"id\":\"o\",\"status\":\"failed\",\"failure\":{\"kind\":\"model\",\"message\":\"boom\"}}"
        :exit "1"))
      (should (string-search "$ make busy" (ghost-companion-test--file bin "observe.in")))
      (should (= (ghost-session-position ghost-companion--session) 4))
      ;; 5. Exit 2 (CLI refused) leaves position unchanged.
      (ghost-companion-test--at 50)
      (ghost-companion-test--wait
       (ghost-companion-test--look
        :reply "{\"type\":\"error\",\"message\":\"bad batch\"}"
        :exit "2"))
      (should (= (ghost-session-position ghost-companion--session) 4))
      ;; 6. Unknown outcome retries once under the same ID; succeeding moves position
      ;;    only to the retried batch, not past entries logged while waiting.
      (delete-file (expand-file-name "observe.calls" bin))
      (ghost-companion-test--at 60)
      (ghost-companion-test--wait
       (ghost-companion-test--look :exit "1" :stderr "ghost: no daemon"))
      (should (= (ghost-session-position ghost-companion--session) 4))
      (should ghost-companion--again)
      (let ((upto (ghost-session-seq ghost-companion--session)))
        (ghost-companion-test--at 62)
        (ghost-companion-log 'command root "$ after-unknown")
        (ghost-companion-test--env :reply ghost-companion-test--silent)
        (ghost-companion-test--at (+ 60 ghost-companion--retry-delay))
        (ghost-companion-test--wait ghost-companion--process)
        (let ((calls (split-string (ghost-companion-test--file bin "observe.calls") "\n" t)))
          (should (= (length calls) 2))
          (should (equal (car calls) (cadr calls))))
        (should (= (ghost-session-position ghost-companion--session) upto)))
      ;; 7. Unknown outcome whose retry also fails leaves position unchanged.
      (let ((before-pos (ghost-session-position ghost-companion--session)))
        (delete-file (expand-file-name "observe.calls" bin))
        (ghost-companion-test--at 80)
        (ghost-companion-test--wait
         (ghost-companion-test--look :exit "1" :stderr "ghost: no daemon"))
        (ghost-companion-test--env :exit "1" :stderr "ghost: no daemon")
        (ghost-companion-test--at (+ 80 ghost-companion--retry-delay))
        (ghost-companion-test--wait ghost-companion--process)
        (let ((calls (split-string (ghost-companion-test--file bin "observe.calls") "\n" t)))
          (should (= (length calls) 2))
          (should (equal (car calls) (cadr calls))))
        (should (= (ghost-session-position ghost-companion--session) before-pos)))
      ;; 8. Session reset moves position to the end while keeping buffer entries,
      ;;    and clears the old session's log references so unfinished builds don't pin it.
      (let ((buf-before (with-current-buffer "*ghost-activity*"
                          (buffer-substring-no-properties (point-min) (point-max))))
            (seq-before (ghost-session-seq ghost-companion--session))
            (old-session ghost-companion--session))
        (ghost--event (ghost-test--snapshot (ghost-test--entry :id 1 :kind "reset")))
        (ghost--event (ghost-test--snapshot (ghost-test--entry :id 9 :kind "reset")))
        (should-not (eq ghost-companion--session old-session))
        (should-not (ghost-session-log old-session))
        (should-not (ghost-session-log-tail old-session))
        (should (= (ghost-session-log-size old-session) 0))
        (should (= (ghost-session-position ghost-companion--session) seq-before))
        (should (equal (with-current-buffer "*ghost-activity*"
                         (buffer-substring-no-properties (point-min) (point-max)))
                       buf-before))
        ;; Dismissal likewise releases the session's log references.
        (let ((reset-session ghost-companion--session))
          (ghost-companion-mode -1)
          (should-not (ghost-session-log reset-session))
          (should-not (ghost-session-log-tail reset-session))
          (should (= (ghost-session-log-size reset-session) 0)))))))

(ert-deftest ghost-companion-test-look-overflow-sends-newest-and-advances-past-all ()
  (ghost-companion-test--with
    ;; Write 20 entries of ~3,900 chars each (~78,000 chars total > 65,536).
    (dotimes (i 20)
      (ghost-companion-test--at (* i 10))
      (ghost-companion-log 'command root
                           (format "entry-%02d %s" (1+ i) (make-string 3890 ?x))))
    ;; Include a non-BMP character to verify UTF-16 length counting.
    (ghost-companion-log 'command root (concat "entry-21 " (make-string 100 ?😀)))
    (with-current-buffer source
      ;; Busy on overflow keeps position at 0.
      (ghost-companion-test--wait
       (ghost-companion-test--look :reply ghost-companion-test--busy :exit "3"))
      (should (= (ghost-session-position ghost-companion--session) 0))
      ;; Silent sends newest entries that fit under the omission line and
      ;; advances position past every entry, including those omitted.
      (ghost-companion-test--wait
       (ghost-companion-test--look :reply ghost-companion-test--silent))
      (let ((batch (ghost-companion-test--file bin "observe.in")))
        (should (<= (ghost-companion--js-length batch) ghost-companion--batch-limit))
        (should (string-match "\\`\\[Omitted: \\([0-9]+\\) earlier entries\\.\\]\n\n" batch))
        (let ((omitted (string-to-number (match-string 1 batch))))
          (should (> omitted 0))
          ;; Oldest entries were omitted; newest entries and the look fit.
          (should-not (string-search "entry-01 " batch))
          (should-not (string-search (format "entry-%02d " omitted) batch))
          (should (string-search (format "entry-%02d " (1+ omitted)) batch))
          (should (string-search "entry-21 " batch))
          (should (string-search "The user invited a look in Emacs." batch))))
      (should (= (ghost-session-position ghost-companion--session) 23))
      ;; The next look starts fresh after the advanced position.
      (ghost-companion-test--wait
       (ghost-companion-test--look :reply ghost-companion-test--silent))
      (let ((next (ghost-companion-test--file bin "observe.in")))
        (should-not (string-search "[Omitted:" next))
        (should-not (string-search "entry-21 " next))
        (should (string-search "The user invited a look in Emacs." next)))
      (should (= (ghost-session-position ghost-companion--session) 24)))))

(ert-deftest ghost-companion-test-look-aborts-when-file-is-in-a-nested-project ()
  (ghost-companion-test--with
    (let ((nested (expand-file-name "vendor/" root)))
      (make-directory nested)
      (ghost-companion-log 'command root "$ echo pending")
      (cl-letf (((symbol-function 'project-current)
                 (lambda (&rest _)
                   (cons 'transient
                         (if (file-in-directory-p default-directory nested) nested root)))))
        (let ((nested-buf (find-file-noselect (expand-file-name "lib.c" nested))))
          (unwind-protect
              (with-current-buffer nested-buf
                (insert "int x;\n")
                ;; Even if default-directory was changed to root so `ghost--resolve'
                ;; reaches the summoned conversation, the file belongs to the nested project.
                (setq default-directory root)
                (should-error (ghost-companion-look) :type 'user-error))
            (with-current-buffer nested-buf (set-buffer-modified-p nil))
            (kill-buffer nested-buf)))
        ;; A file symlink in the outer root pointing to a file in the nested project
        ;; is also rejected, even when Emacs visits it under the symlink's name.
        (let* ((target (expand-file-name "lib.c" nested))
               (link (expand-file-name "link.c" root))
               (find-file-visit-truename nil))
          (write-region "int secret = 1;\n" nil target nil 'silent)
          (make-symbolic-link target link)
          (let ((link-buf (find-file-noselect link)))
            (unwind-protect
                (with-current-buffer link-buf
                  (should-error (ghost-companion-look) :type 'user-error))
              (kill-buffer link-buf)))))
      ;; Nothing was appended or flushed; earlier entry stays unsent.
      (should-not ghost-companion--process)
      (should-not (file-exists-p (expand-file-name "observe.in" bin)))
      (should (= (ghost-session-seq ghost-companion--session) 1))
      (should (= (ghost-session-position ghost-companion--session) 0)))))

(ert-deftest ghost-companion-test-log-rechecks-scope-before-sending ()
  (ghost-companion-test--with
    (let ((sub (expand-file-name "sub" root))
          (nested (expand-file-name "vendor" root))
          (outside (make-temp-file "ghost-outside" t))
          (became-nested nil))
      (make-directory sub)
      (make-directory nested)
      (unwind-protect
          (cl-letf (((symbol-function 'project-current)
                     (lambda (&rest _)
                       (cons 'transient
                             (if (and became-nested
                                      (file-in-directory-p default-directory nested))
                                 nested
                               root)))))
            (ghost-companion-log 'command root "$ make keep")
            (ghost-companion-log 'command root "$ make keep-2")
            (ghost-companion-log 'command root "$ make keep-3")
            (ghost-companion-log 'command sub "$ cat secret-link")
            (ghost-companion-log 'command sub "$ cat secret-link-2")
            (ghost-companion-log 'command nested "$ cat secret-nested")
            ;; After logging, `sub' becomes a symlink outside the project and
            ;; `nested' becomes a nested project.
            (delete-directory sub)
            (make-symbolic-link outside sub)
            (setq became-nested t)
            ;; Batch recheck calls `ghost-companion--within-p' once per distinct directory.
            (let ((checks 0)
                  (orig (symbol-function 'ghost-companion--within-p)))
              (with-current-buffer source
                (cl-letf (((symbol-function 'ghost-companion--within-p)
                           (lambda (dir)
                             (cl-incf checks)
                             (funcall orig dir))))
                  (ghost-companion-test--wait
                   (ghost-companion-test--look :reply ghost-companion-test--silent))))
              ;; 1 check for appending the look entry + 3 distinct dirs (root, sub, nested).
              (should (= checks 4)))
            (let ((batch (ghost-companion-test--file bin "observe.in")))
              (should (string-search "$ make keep" batch))
              (should (string-search "$ make keep-3" batch))
              (should-not (string-search "$ cat secret-link" batch))
              (should-not (string-search "$ cat secret-nested" batch))
              (should-not (string-search "[Omitted:" batch)))
            ;; Position advances past all entries including the excluded ones.
            (should (= (ghost-session-position ghost-companion--session) 7)))
        (delete-directory outside t)))))

(ert-deftest ghost-companion-test-fixture-preserves-existing-activity-buffer ()
  (let* ((saved (when-let* ((buf (get-buffer "*ghost-activity*")))
                  (with-current-buffer buf
                    (rename-buffer (generate-new-buffer-name " *ghost-activity-outer*")))
                  buf))
         (existing nil))
    (unwind-protect
        (progn
          (setq existing (get-buffer-create "*ghost-activity*"))
          (with-current-buffer existing
            (insert "user notes"))
          (ghost-companion-test--with
            (ghost-companion-log 'command root "$ echo inside-test")
            (should-not (eq (get-buffer "*ghost-activity*") existing)))
          (should (eq (get-buffer "*ghost-activity*") existing))
          (with-current-buffer existing
            (should (equal (buffer-string) "user notes"))))
      (when (buffer-live-p existing) (kill-buffer existing))
      (when (buffer-live-p saved)
        (with-current-buffer saved
          (rename-buffer "*ghost-activity*"))))))

(provide 'ghost-companion-test)
;;; ghost-companion-test.el ends here
