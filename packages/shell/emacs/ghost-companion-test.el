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

(defvar ghost-companion-test--builds nil
  "The buffers of the builds the test started.")

(defvar ghost-companion-test--in nil
  "How an entry's header names the test's project, after \" in \".")

(defun ghost-companion-test--key (&optional dir)
  "The key of the origin of DIR, the test's project by default."
  (ghost-companion--key
   (ghost-companion--origin (or dir (alist-get 'root (ghost-companion--selection))))))

(defun ghost-companion-test--position (&optional dir)
  "The last sequence number delivered, or never to send, at DIR's origin."
  (ghost-companion--sent ghost-companion--session (ghost-companion-test--key dir)))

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
              "printf '%s %s\\n' \"$GHOST_WORKSPACE\" \"$GHOST_KB\" > \"$dir/observe.origin\"\n"
              "cat > \"$dir/observe.in\"\n"
              "if [ -n \"$GHOST_TEST_WAIT\" ]; then\n"
              "  while [ ! -e \"$GHOST_TEST_WAIT\" ]; do sleep 0.05; done\n"
              "fi\n"
              "[ -n \"$GHOST_TEST_REPLY\" ] && printf '%s\\n' \"$GHOST_TEST_REPLY\"\n"
              "[ -n \"$GHOST_TEST_STDERR\" ] && printf '%s\\n' \"$GHOST_TEST_STDERR\" >&2\n"
              "exit ${GHOST_TEST_EXIT:-0}\n"))
    (set-file-modes program #o755)
    program))

(defmacro ghost-companion-test--with (&rest body)
  "Run BODY with a fake `ghost', a project at `root' and a file of it in `source'.
The companion is summoned there, as agent ada; `bin' is the fake's
directory.  Its clock is fake: `ghost-companion-test--at' moves it."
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
          (ghost-companion-quiet-period 3)
          (ghost-companion-look-interval 10)
          (ghost-companion-log-file nil)
          (ghost-selection-change-hook nil)
          (ghost-companion-test--messages nil)
          (ghost-companion-test--now 0)
          (ghost-companion-test--input -1000)
          (ghost-companion-test--timers nil)
          (ghost-companion-test--builds nil)
          (ghost-companion-test--in (abbreviate-file-name (directory-file-name root)))
          (run-at-time (symbol-function 'run-at-time))
          (cancel-timer (symbol-function 'cancel-timer))
          (source (find-file-noselect (expand-file-name "count.c" root))))
     (ghost-companion-test--env)
     (unwind-protect
         (ghost-test--with-transcript
          (cl-letf (((symbol-function 'message)
                     (lambda (format &rest args)
                       (when format
                         (push (apply #'format-message format args)
                               ghost-companion-test--messages))))
                    ((symbol-function 'project-current)
                     (lambda (&rest _)
                       (when (file-in-directory-p default-directory root)
                         (cons 'transient root))))
                    ((symbol-function 'process-lines)
                     (lambda (_program command)
                       (if (equal command "name")
                           '("ghost")
                         (should (equal command "context"))
                         (list (json-encode
                              ;; One conversation for each home and agent.
                              `((runtime . ,(concat "/run/" (md5 (getenv "GHOST_HOME"))
                                                    "/" (getenv "GHOST_AGENT")))
                                (agent . ,(getenv "GHOST_AGENT"))
                                (root . ,(getenv "GHOST_WORKSPACE"))
                                (home . ,(getenv "GHOST_HOME"))
                                ;; A KB named in the settings, by its name.
                                ,@(let ((kb (getenv "GHOST_KB")))
                                    (and kb (not (equal kb "-"))
                                         `((kb . ,(concat "/kbs/" kb)) (kbName . ,kb))))))))))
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

(defun ghost-companion-test--ts (time)
  "TIME formatted as an activity log timestamp."
  (format-time-string "%H:%M:%S" time))

(defun ghost-companion-test--batch (time)
  (let (sent)
    (cl-letf (((symbol-function 'ghost-companion--observe)
	       (lambda (batch)
		 (should-not sent)
		 (setf (ghost-session-last-sent (plist-get batch :session))
		       (ghost-companion--now))
		 (setq sent batch))))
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

(defun ghost-companion-test--change (time file diff &optional unsaved)
  "The `change' entry written at TIME for FILE, at the root, with DIFF.
UNSAVED when it says the buffer had changes not yet saved."
  (format "[%s] change / in %s\n%s%s:\n\n```diff\n%s```\n"
          (ghost-companion-test--ts time) ghost-companion-test--in file
          (if unsaved " (includes changes not yet saved)" "")
          diff))

(defun ghost-companion-test--line1 (old new)
  "The diff of `count.c' whose first line had OLD before it, and now NEW."
  (format "@@ -1,4 +1,4 @@\n-%sline 1\n+%sline 1\n line 2\n line 3\n line 4\n" old new))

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

(ert-deftest ghost-companion-test-looks-only-at-local-files-of-the-conversation ()
  (ghost-companion-test--with
    (with-temp-buffer
      (should-error (ghost-companion-look) :type 'user-error))
    (with-current-buffer (ghost--buffer)
      (should-error (ghost-companion-look) :type 'user-error))
    ;; A remote file is skipped, and the companion stays.
    (with-temp-buffer
      (setq buffer-file-name "/ssh:example:/src/lib.c")
      (unwind-protect
          (should-error (ghost-companion-look) :type 'user-error)
        (setq buffer-file-name nil)))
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
      ;; How the file changed, then the look.
      (should (string-prefix-p
               (concat (ghost-companion-test--change
                        ghost-companion-test--now "/count.c"
                        (concat "@@ -27,6 +27,7 @@\n line 27\n line 28\n line 29\n"
                                "+  n++;\n line 30\n line 31\n line 32\n")
                        t)
                       "\n"
                       (format "[%s] look / in %s\n"
                               (ghost-companion-test--ts ghost-companion-test--now) ghost-companion-test--in)
                       "The user invited a look in Emacs.  "
                       "From Emacs: /count.c, line 30 (unsaved changes)\n\n"
                       "The excerpt is the buffer's text, with changes not yet saved.\n\n"
                       "From /count.c, lines 10-50:\n\n```c\nline 10\n")
               batch))
      (should (string-match-p "line 29\n  n\\+\\+;\nline 30\n" batch))
      (should-not (string-match-p "line 9\n\\|line 50" batch))
      (should (string-suffix-p "line 49\n```\n" batch)))
    (should (string-match-p (concat "\\`observe\n--json\n--from=Emacs\n--file="
                                    (regexp-quote (expand-file-name "count.c" root))
                                    "\n--id\n[0-9a-f]+\n\\'")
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
          (should (string-suffix-p
                   "```\n\n[Omitted: the rest of the region, after line 254.]\n" batch))
          ;; As is the diff of what was typed, which comes before the look.
          (should (string-match-p
                   "\n\\[Omitted: [0-9]+ more characters\\.\\]\n```\n\n\\[[0-9:]+\\] look / in [^\n]*\n"
                   batch))
          (should (< (length batch)
                     (+ ghost-companion--limit ghost-companion--diff-limit 800))))))))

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
          (should (string-suffix-p (concat "line 50\n```\n" note) batch)))
        ;; Far into one long line, the characters around point.
        (erase-buffer)
        (insert (make-string 30000 ?a) "HERE" (make-string 30000 ?b))
        (goto-char 30001)
        (ghost-companion-test--wait
         (ghost-companion-test--look :reply ghost-companion-test--silent))
        (let ((batch (ghost-companion-test--file bin "observe.in")))
          (should (string-match-p "line 1:\n\n```c\na\\{8000\\}HEREb\\{7996\\}\n```\n" batch))
          (should (string-suffix-p note batch)))))))

(ert-deftest ghost-companion-test-tells-the-outcomes-apart ()
  (ghost-companion-test--with
    (with-current-buffer source
      (pcase-dolist (`(,reply ,exit ,stderr ,said ,again)
                     `((,ghost-companion-test--remark nil nil nil)
                       (,ghost-companion-test--silent nil nil "ghost: looked, nothing to say")
                       (,ghost-companion-test--busy
                        "3" nil "ghost: busy; queued to send when it is idle")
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
                   (lambda (text _dir how &optional _context _file)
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
      (should-error (ghost--activate (cons '(runtime . "/run/bob") ghost--selection))))
    (should-not ghost-companion-mode)
    (should (string-empty-p (ghost--companion-indicator)))
    (with-current-buffer source
      (should-error (ghost-companion-look) :type 'user-error))
    (should-not ghost-companion--process)))

;;;; When a batch goes

(ert-deftest ghost-companion-test-sends-after-quiet-and-look-interval ()
  (should-not (boundp 'ghost-companion-sources))
  (should-not (fboundp 'ghost-companion-register-source))
  (should-not (boundp 'ghost-companion-observation-window))
  (should (= (eval (car (get 'ghost-companion-quiet-period 'standard-value)) t) 3))
  (should (= (eval (car (get 'ghost-companion-look-interval 'standard-value)) t) 10))
  (ghost-companion-test--with
    (with-current-buffer source
      ;; Asking entry at 0 s, typing until 2 s, no prior look: goes at 5 s.
      (ghost-companion-log 'command root "$ make\ncc count.c" t)
      (ghost-companion-test--type 1 "a")
      (ghost-companion-test--type 2 "b")
      (ghost-companion-test--at 4.5)
      (should-not ghost-companion--process)
      (let ((batch (ghost-companion-test--deliver 5 :reply ghost-companion-test--silent)))
        (should (equal batch
                       (concat (format "[%s] command / in %s\n$ make\ncc count.c\n\n"
                                       (ghost-companion-test--ts 0) ghost-companion-test--in)
                               ;; What was typed is written as the batch is made.
                               (ghost-companion-test--change
                                5 "/count.c" (ghost-companion-test--line1 "" "ab") t)))))
      (should (equal (ghost-companion-test--file bin "observe.cwd")
                     (concat (directory-file-name root) "\n")))
      ;; Silence says nothing, and shows nothing.
      (should-not ghost-companion-test--messages)
      (should-not (get-buffer-window "*ghost*" t))
      (should-not ghost--unseen)
      ;; Nothing is left to send.
      (should-not ghost-companion-test--timers)
      ;; Last look was at 5 s (not older than 10 s): asking entry at 7 s
      ;; and typing until 9 s waits for the 10 s interval (15 s), not 12 s.
      (ghost-companion-test--at 7)
      (ghost-companion-log 'command root "$ make two" t)
      (ghost-companion-test--type 9 "c")
      (ghost-companion-test--at 12)
      (should-not ghost-companion--process)
      (ghost-companion-test--at 14.5)
      (should-not ghost-companion--process)
      (let ((batch (ghost-companion-test--deliver 15 :reply ghost-companion-test--silent)))
        (should (string-prefix-p (format "[%s] command / in %s\n$ make two\n"
                                         (ghost-companion-test--ts 7) ghost-companion-test--in)
                                 batch)))
      ;; Last look at 15 s is older than 10 s by 30 s: asking entry at 30 s
      ;; and typing until 32 s goes at 35 s.
      (ghost-companion-test--at 30)
      (ghost-companion-log 'command root "$ make three" t)
      (ghost-companion-test--type 32 "d")
      (ghost-companion-test--at 34.5)
      (should-not ghost-companion--process)
      (let ((batch (ghost-companion-test--deliver 35 :reply ghost-companion-test--silent)))
        (should (string-prefix-p (format "[%s] command / in %s\n$ make three\n"
                                         (ghost-companion-test--ts 30) ghost-companion-test--in)
                                 batch)))
      ;; The log's own quiet clock: asking entry at 50 s, non-asking entry
      ;; at 52 s, no Emacs input -> goes at 55 s with both entries.
      (ghost-companion-test--at 50)
      (ghost-companion-log 'command root "$ make four" t)
      (ghost-companion-test--at 52)
      (ghost-companion-log 'note root "extra context")
      (ghost-companion-test--at 54.5)
      (should-not ghost-companion--process)
      (let ((batch (ghost-companion-test--deliver 55 :reply ghost-companion-test--silent)))
        (should (string-search "$ make four" batch))
        (should (string-search "extra context" batch)))
      ;; Manual look skips the two clocks (even right after a look and while
      ;; typing), while still respecting busy and in-flight checks.
      (ghost-companion-test--type 56 "e")
      (ghost-companion-test--wait
       (ghost-companion-test--look :reply ghost-companion-test--silent))
      (should (string-search "The user invited a look in Emacs."
                             (ghost-companion-test--file bin "observe.in")))
      (should-not ghost-companion-test--timers)
      (ghost-companion-test--at 100)
      (should-not ghost-companion--process))))

(ert-deftest ghost-companion-test-never-sends-while-typing-or-without-asking ()
  (ghost-companion-test--with
    (with-current-buffer source
      ;; Typing on and on holds a batch back.
      (ghost-companion-log 'command root "$ make" t)
      (dotimes (second 60)
        (ghost-companion-test--type second "x")
        (should-not ghost-companion--process))
      (ghost-companion-test--at 61.5)
      (should-not ghost-companion--process)
      (should (string-search "$ make"
                             (ghost-companion-test--deliver
                              62 :reply ghost-companion-test--silent)))
      ;; Edits, saves and entries that do not ask never send.
      (ghost-companion-test--type 100 "y")
      (save-buffer 0)
      (ghost-companion-log 'command root "$ ls")
      (ghost-companion-log 'note root "plain note")
      (should-not ghost-companion-test--timers)
      (ghost-companion-test--at 500)
      (should-not ghost-companion--process)
      ;; Only the first batch went.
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
        (ghost-companion-log 'command root "first" t)
        (ghost-companion-test--env :reply ghost-companion-test--remark :wait go)
        (ghost-companion-test--at 3)
        (let ((first ghost-companion--process))
          (should (process-live-p first))
          (ghost--event (ghost-test--snapshot))
          ;; Typing and logging go on while the ghost looks, and its remark
          ;; shows as it arrives, not after another pause.
          (ghost-companion-test--type 4 "two ")
          (ghost-companion-log 'command root "second" t)
          (ghost--event `((type . "entry") (entry . ,remark)))
          (should (= (ghost-companion-test--count "ghost › Try x\\.") 1))
          (ghost-companion-test--type 5 "three ")
          ;; The next batch waits while the first is in flight.
          (ghost-companion-test--at 20)
          (should (eq ghost-companion--process first))
          (should-not ghost-companion-test--timers)
          (write-region "" nil go)
          (ghost-companion-test--wait first))
        (let ((batch (ghost-companion-test--file bin "observe.in")))
          (should (string-search "first" batch))
          (should (string-search "\n-line 1\n+one line 1\n" batch))
          (should-not (string-search "second" batch)))
        (should (= (ghost-companion-test--count "Try x\\.") 1))
        ;; What came meanwhile goes now, each change against the one before.
        (let ((batch (ghost-companion-test--deliver 20 :reply ghost-companion-test--silent)))
          (should (equal batch
                         (concat (ghost-companion-test--change
                                  4 "/count.c" (ghost-companion-test--line1 "one " "one two ") t)
                                 "\n"
                                 (format "[%s] command / in %s\nsecond\n\n"
                                         (ghost-companion-test--ts 4) ghost-companion-test--in)
                                 (ghost-companion-test--change
                                  20 "/count.c"
                                  (ghost-companion-test--line1 "one two " "one two three ") t)))))))))

(ert-deftest ghost-companion-test-lets-an-ask-go-first-and-keeps-what-was-turned-away ()
  (ghost-companion-test--with
    (with-current-buffer source
      (ghost-companion-test--type 0 "one ")
      (ghost-companion-log 'command root "first" t)
      ;; Turned away as busy, the entries stay unsent, the change among them.
      (should (string-search "first" (ghost-companion-test--deliver
                                      3 :reply ghost-companion-test--busy :exit "3")))
      (should-not ghost-companion-test--messages)
      (should (= (ghost-companion-test--position) 0))
      (ghost-companion-test--at 8)
      (ghost-companion-log 'command root "second" t)
      ;; Waits for the 10 s interval from the 3 s send (13 s).
      (ghost-companion-test--at 12.5)
      (should-not ghost-companion--process)
      ;; An ask from Emacs is out, then the ghost is busy with it.
      (setq ghost--asks 1)
      (ghost-companion-test--at 15)
      (should-not ghost-companion--process)
      (setq ghost--asks 0 ghost--status '((busy . t)))
      (ghost-companion-test--at 30)
      (should-not ghost-companion--process)
      (should (= (length ghost-companion-test--timers) 1))
      (setq ghost--status nil)
      (let ((batch (ghost-companion-test--deliver 33 :reply ghost-companion-test--silent)))
        (should (equal batch
                       (concat (ghost-companion-test--change
                                0 "/count.c" (ghost-companion-test--line1 "" "one ") t)
                               "\n"
                               (format "[%s] command / in %s\nfirst\n\n"
                                       (ghost-companion-test--ts 0) ghost-companion-test--in)
                               (format "[%s] command / in %s\nsecond\n"
                                       (ghost-companion-test--ts 8) ghost-companion-test--in)))))
      (should (= (ghost-companion-test--position) 3))
      (should (= (length (split-string (ghost-companion-test--file bin "observe.calls") "\n" t))
                 2)))))

(ert-deftest ghost-companion-test-sends-a-batch-again-under-its-id ()
  (ghost-companion-test--with
    (let ((lost "{\"type\":\"error\",\"message\":\"lost the connection to the daemon\"}")
          (calls (lambda ()
                   (split-string (ghost-companion-test--file bin "observe.calls") "\n" t))))
      (ghost-companion-log 'command root "result" t)
      (ghost-companion-test--deliver 3 :reply lost :exit "1")
      ;; It may have arrived: nothing is said, and nothing else goes.
      (should ghost-companion--again)
      (should-not ghost-companion-test--messages)
      (ghost-companion-log 'command root "later" t)
      (ghost-companion-test--at 7)
      (should-not ghost-companion--process)
      (with-current-buffer source
        (should-error (ghost-companion-look) :type 'user-error))
      ;; An ask goes first, and typing holds it back, as any batch.
      (setq ghost--asks 1)
      (ghost-companion-test--at 8)
      (should-not ghost-companion--process)
      (setq ghost--asks 0
            ghost-companion-test--input 9)
      (ghost-companion-test--at 11.5)
      (should-not ghost-companion--process)
      (let ((batch (ghost-companion-test--deliver 12 :reply ghost-companion-test--silent)))
        (should (string-search "result" batch))
        (should-not (string-search "later" batch)))
      (should-not ghost-companion--again)
      (pcase-let ((`(,first ,second) (funcall calls)))
        (should (string-match-p "\\`observe --json --id [0-9a-f]+\\'" first))
        (should (equal first second)))
      ;; The next has an ID of its own, and waits the interval from the retry at 12 s.
      (ghost-companion-test--at 21.5)
      (should-not ghost-companion--process)
      (should (string-search "later" (ghost-companion-test--deliver
                                      22 :reply ghost-companion-test--silent)))
      (should-not (equal (nth 2 (funcall calls)) (nth 0 (funcall calls))))
      ;; Lost twice, it is reported failed and does not loop; its entry stays
      ;; unsent for the next look.
      (ghost-companion-test--at 40)
      (ghost-companion-log 'command root "gone" t)
      (ghost-companion-test--deliver 43 :reply lost :exit "1")
      (ghost-companion-test--deliver 48 :reply lost :exit "1")
      (should (equal ghost-companion-test--messages
                     '("ghost: the look failed: lost the connection to the daemon")))
      (should-not ghost-companion--again)
      (should-not ghost-companion-test--timers)
      (should (= (ghost-companion-test--position) 2))
      (should (= (length (funcall calls)) 5))
      (should (equal (nth 3 (funcall calls)) (nth 4 (funcall calls))))
      ;; The next asking entry carries the failed one along with it.
      (ghost-companion-test--at 60)
      (ghost-companion-log 'command root "after" t)
      (let ((batch (ghost-companion-test--deliver 63 :reply ghost-companion-test--silent)))
        (should (string-search "gone" batch))
        (should (string-search "after" batch))))))

;;;; Changes to files

(ert-deftest ghost-companion-test-diffs-each-file-from-what-the-log-last-showed ()
  (ghost-companion-test--with
    (make-directory (expand-file-name "sub" root))
    (write-region "int y;\n" nil (expand-file-name "opened.c" root))
    (let ((other (find-file-noselect (expand-file-name "wc.c" root)))
          (opened (find-file-noselect (expand-file-name "opened.c" root)))
	  (outside (make-temp-file "ghost-outside" nil ".c")))
      (unwind-protect
          (with-current-buffer source
            ;; A remote file is not followed, nor is one that `ghost-ask'
            ;; answers in another conversation, as of an agent of its own.
            (with-temp-buffer
              (setq buffer-file-name "/ssh:example:/src/lib.c")
              (insert "int x;\n")
              (should-not (ghost-companion--entry))
              (setq buffer-file-name nil))
            (with-current-buffer (find-file-noselect (expand-file-name "sub/lib.c" root))
              (setq-local ghost-agent "bob")
              (unwind-protect
                  (progn (insert "int x;\n")
                         (should-not (ghost-companion--entry)))
                (set-buffer-modified-p nil)
                (kill-buffer)))
            ;; Nothing is written as you type.
            (ghost-companion-test--type 0 "one ")
            (with-current-buffer other (insert "int main(void) {}\n"))
            (should-not (ghost-session-log ghost-companion--session))
            ;; Just before another entry, each changed file gets its own: a
            ;; new file whole, and a file that was only opened none.
            (ghost-companion-log 'command root "$ make" t)
	    (should (equal (ghost-companion-test--batch 3)
                           (concat (ghost-companion-test--change
                                    0 "/count.c" (ghost-companion-test--line1 "" "one ") t)
                                   "\n"
                                   (ghost-companion-test--change
                                    0 "/wc.c" "@@ -0,0 +1 @@\n+int main(void) {}\n" t)
                                   "\n"
                                   (format "[%s] command / in %s\n$ make\n"
                                           (ghost-companion-test--ts 0) ghost-companion-test--in))))
            (should-not (gethash (buffer-file-name opened)
                                 (ghost-session-files ghost-companion--session)))
            ;; What was written is the baseline; a save changes nothing.
            (save-buffer 0)
            (ghost-companion-test--type 20 "two ")
            (ghost-companion-log 'command root "$ make two" t)
            (let ((batch (ghost-companion-test--deliver 23 :reply ghost-companion-test--busy
                                                        :exit "3")))
              (should (equal batch
                             (concat (ghost-companion-test--change
                                      20 "/count.c"
                                      (ghost-companion-test--line1 "one " "one two ") t)
                                     "\n"
                                     (format "[%s] command / in %s\n$ make two\n"
                                             (ghost-companion-test--ts 20) ghost-companion-test--in))))
              ;; Turned away or failed, the entries go again as written.
              (should (equal (ghost-companion-test--deliver
                              33 :reply "{\"type\":\"observed\",\"id\":\"o\",\"status\":\"failed\",\"failure\":{\"kind\":\"quota\",\"message\":\"out\"}}"
                              :exit "1")
                             batch))
              (should (equal ghost-companion-test--messages
                             '("ghost: the look failed: quota: out")))
              ;; A failure is not sent again by itself.
              (ghost-companion-test--at 100)
              (should-not ghost-companion-test--timers)
              ;; The baseline moved when the change was written, not when
              ;; the ghost took it: the next diff has the new edit alone.
              (goto-char (point-max))
              (ghost-companion-test--type 100 "end\n")
              (ghost-companion-log 'command root "$ make three" t)
	      (should (equal (ghost-companion-test--batch 103)
                             (concat batch "\n"
                                     (ghost-companion-test--change
                                      100 "/count.c"
                                      "@@ -58,3 +58,4 @@\n line 58\n line 59\n line 60\n+end\n" t)
                                     "\n"
                                     (format "[%s] command / in %s\n$ make three\n"
                                             (ghost-companion-test--ts 100) ghost-companion-test--in)))))
            ;; An edit taken back writes nothing.
            (ghost-companion-test--type 120 "three ")
            (ghost-companion-test--at 121)
            (delete-char -6)
            (ghost-companion-log 'command root "$ make clean" t)
            (should (equal (ghost-companion-test--batch 124)
                           (format "[%s] command / in %s\n$ make clean\n"
                                   (ghost-companion-test--ts 121) ghost-companion-test--in))))
        (with-current-buffer other (set-buffer-modified-p nil))
        (kill-buffer other)
        (kill-buffer opened)
        (delete-file outside)))))

(ert-deftest ghost-companion-test-gives-an-excerpt-where-it-has-no-diff ()
  (ghost-companion-test--with
    (with-current-buffer source
      ;; `diff' is missing.
      (forward-line 29)
      (ghost-companion-test--type 0 "one ")
      (cl-letf (((symbol-function 'call-process)
                 (lambda (&rest _) (signal 'file-missing '("diff")))))
        (ghost-companion-log 'command root "$ make" t))
      (let ((batch (ghost-companion-test--batch 3)))
        (should (string-prefix-p
                 (concat (format "[%s] change / in %s\n" (ghost-companion-test--ts 0) ghost-companion-test--in)
                         "/count.c (includes changes not yet saved).  No diff, as `diff' "
                         "did not run: the text around the latest change.\n\n"
                         "From /count.c, lines 10-50:\n\n```c\nline 10\n")
                 batch))
        (should (string-search "\none line 30\n" batch)))
      ;; What it was given is the baseline all the same.
      (ghost-companion-test--type 20 "two ")
      (ghost-companion-log 'command root "$ make" t)
      (should (string-search "\n-one line 30\n+one two line 30\n"
			     (ghost-companion-test--batch 23)))
      ;; A file too long to keep a copy of.
      (ghost-companion-mode -1)
      (ghost-companion-mode 1)
      (let ((ghost-companion--baseline-limit 100))
        (ghost-companion-test--type 100 "three ")
        (ghost-companion-log 'command root "$ make" t)
	(let ((batch (ghost-companion-test--batch 103)))
          (should (string-prefix-p
                   (concat (format "[%s] change / in %s\n" (ghost-companion-test--ts 100) ghost-companion-test--in)
                           "/count.c (includes changes not yet saved).  No diff, as no "
                           "copy of its text is kept: the text around the latest "
                           "change.\n\nFrom /count.c, lines 10-50:\n\n```c\nline 10\n")
                   batch))
          (should (string-search "\none two three line 30\n" batch)))
        ;; Written, it is not written again until it changes.
        (ghost-companion-test--at 150)
        (ghost-companion-log 'command root "$ make again" t)
        (should-not (string-search "count.c" (ghost-companion-test--batch 153)))
        (ghost-companion-test--type 200 "four ")
        (ghost-companion-log 'command root "$ make more" t)
        (should (string-search "\none two three four line 30\n"
			       (ghost-companion-test--batch 203)))))))

(ert-deftest ghost-companion-test-places-a-change-where-its-file-really-is ()
  (ghost-companion-test--with
    (let* ((src (expand-file-name "src/" root))
           (nested (expand-file-name "vendor/" root))
           (find-file-visit-truename nil)
           (visit (lambda (name dir)
                    (write-region "int y;\n" nil (expand-file-name "lib.c" dir))
                    (make-symbolic-link (expand-file-name "lib.c" dir)
                                        (expand-file-name name root))
                    (find-file-noselect (expand-file-name name root))))
           inside apart)
      (make-directory src)
      (make-directory nested)
      (cl-letf (((symbol-function 'project-current)
                 (lambda (&rest _)
                   (cons 'transient
                         (if (file-in-directory-p default-directory nested) nested root)))))
        (unwind-protect
            (progn
              ;; Visited by a link at the root, each file is followed.
              (setq inside (funcall visit "here.c" src)
                    apart (funcall visit "there.c" nested))
              (dolist (buffer (list inside apart))
                (with-current-buffer buffer
                  (ghost-companion-test--type 0 "int x;\n")
                  (should (ghost-companion--entry))))
              (ghost-companion-log 'command root "$ make" t)
              ;; One leads into the project: its change is told there.  The
              ;; other leads into a project nested in it: nothing is told
              ;; of it.
              (should (equal (ghost-companion-test--batch 3)
                             (concat (format "[%s] change /src in %s\n" (ghost-companion-test--ts 0) ghost-companion-test--in)
                                     "/src/lib.c (includes changes not yet saved):\n\n"
                                     "```diff\n@@ -1 +1,2 @@\n+int x;\n int y;\n```\n\n"
                                     (format "[%s] command / in %s\n$ make\n"
                                             (ghost-companion-test--ts 0) ghost-companion-test--in)))))
          (dolist (buffer (list inside apart))
            (when buffer
              (with-current-buffer buffer (set-buffer-modified-p nil))
              (kill-buffer buffer))))))))

(ert-deftest ghost-companion-test-keeps-no-copy-of-a-file-grown-too-long ()
  (ghost-companion-test--with
    (with-current-buffer source
      (let ((ghost-companion--baseline-limit 1000)
            (entry nil)
            (no-copy (concat "/count.c (includes changes not yet saved).  No diff, as no "
                             "copy of its text is kept: the text around the latest "
                             "change.\n\n")))
        (ghost-companion-test--type 0 "one ")
        (setq entry (ghost-companion--entry))
        (should (string-prefix-p "line 1\n" (ghost-companion--file-text entry)))
        (save-excursion
          (goto-char (point-max))
          (dotimes (_ 20) (insert (make-string 79 ?x) "\n")))
        (ghost-companion-log 'command root "$ make" t)
	(should (string-search no-copy (ghost-companion-test--batch 3)))
        ;; The text from before is not what the log last showed: no diff
        ;; is made from it, and typing it back is a change.
        (should-not (ghost-companion--file-text entry))
        (ghost-companion-test--at 20)
        (setq ghost-companion-test--input 20)
        (delete-region (- (point-max) 1600) (point-max))
        (delete-region (point-min) (+ (point-min) 4))
        (ghost-companion-log 'command root "$ make" t)
	(should (string-search no-copy (ghost-companion-test--batch 23)))
        ;; Short again, there is a copy of what the log showed then.
        (should (string-prefix-p "line 1\n" (ghost-companion--file-text entry)))
        (goto-char (point-min))
        (ghost-companion-test--type 40 "two ")
        (ghost-companion-log 'command root "$ make" t)
        (should (string-search
                 "/count.c (includes changes not yet saved):\n\n```diff\n@@ -1,4 +1,4 @@\n-line 1\n+two line 1\n"
		 (ghost-companion-test--batch 43)))))))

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
            (ghost-companion-log 'command root "$ make" t)
	    (let ((batch (ghost-companion-test--batch 5)))
              (should (equal batch
                             (concat (ghost-companion-test--change
                                      2 "/count.c" (ghost-companion-test--line1 "" "one "))
                                     "\n"
                                     (ghost-companion-test--change
                                      2 "/wc.c" "@@ -0,0 +1 @@\n+int n;\n")
                                     "\n"
                                     (format "[%s] command / in %s\n$ make\n"
                                             (ghost-companion-test--ts 2) ghost-companion-test--in))))
              (should-not (string-search "secret" batch)))
            ;; Written, they have nothing more to say.
            (ghost-companion-test--at 20)
            (ghost-companion-log 'command root "$ make again" t)
	    (should (equal (ghost-companion-test--batch 23)
                           (format "[%s] command / in %s\n$ make again\n"
                                   (ghost-companion-test--ts 20) ghost-companion-test--in)))
            ;; A buffer `ghost-ask' now answers elsewhere is no longer
            ;; followed.  That is seen while it has no change to tell, so
            ;; what is typed there, saved and closed is not read back.
            (with-current-buffer (find-file-noselect (expand-file-name "wc.c" root))
              (setq-local ghost-agent "bob")
              (ghost-companion-test--at 40)
              (ghost-companion-log 'note root "elsewhere")
              (should-not (gethash (buffer-file-name)
                                   (ghost-session-files ghost-companion--session)))
              (ghost-companion-test--type 41 "int m;\n")
              (save-buffer 0)
              (kill-buffer))
            (ghost-companion-log 'command root "$ make more" t)
            (should-not (string-search "wc.c" (ghost-companion-test--batch 44))))
        (delete-file outside)))))

(ert-deftest ghost-companion-test-cuts-a-long-diff ()
  (should (= ghost-companion--diff-limit 8000))
  (ghost-companion-test--with
    (let ((other (find-file-noselect (expand-file-name "wc.c" root))))
      (unwind-protect
          (with-current-buffer source
            (ghost-companion-test--type 0 (mapconcat (lambda (_) (make-string 79 ?x))
                                                      (number-sequence 1 400) "\n"))
            (with-current-buffer other (insert "int n;\n"))
            (ghost-companion-log 'command root "$ make" t)
            (pcase-let ((`(,long ,short ,_command)
                         (mapcar #'ghost-log-entry-text
                                 (ghost-session-log ghost-companion--session))))
              ;; At the end of a line, with a count of what is left out.
              (should (string-match
                       "x\n\\[Omitted: \\([0-9]+\\) more characters\\.\\]\n```\n\\'" long))
              (should (> (string-to-number (match-string 1 long)) 24000))
              (should (< 7900 (match-beginning 0) 8100))
              ;; Each file has an entry and a bound of its own.
              (should (equal short
                             (concat "/wc.c (includes changes not yet saved):\n\n"
                                     "```diff\n@@ -0,0 +1 @@\n+int n;\n```\n")))))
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
            (ghost-companion-log 'command root "$ make" t)
	    (should (equal (ghost-companion-test--batch 3)
                           (format "[%s] command / in %s\n$ make\n"
                                   (ghost-companion-test--ts 0) ghost-companion-test--in))))
        (delete-file outside)))))

(ert-deftest ghost-companion-test-reads-back-a-closed-file-too-long-for-a-copy ()
  (ghost-companion-test--with
    (let ((ghost-companion--baseline-limit 100)
          (excerpt (concat "/wc.c%s.  No diff, as no copy of its text is kept: "
                           "the text around the latest change.\n\n")))
      (with-current-buffer (find-file-noselect (expand-file-name "wc.c" root))
        (ghost-companion-test--type 0 (make-string 300 ?x))
        (save-buffer 0)
        (kill-buffer))
      ;; Told once as it was saved, not repeated after.
      (ghost-companion-log 'command root "$ make" t)
      (should (string-prefix-p
               (concat (format "[%s] change / in %s\n" (ghost-companion-test--ts 0) ghost-companion-test--in)
                       (format excerpt ""))
	       (ghost-companion-test--batch 3)))
      (with-current-buffer source
        (ghost-companion-test--type 20 "two "))
      (ghost-companion-log 'command root "$ make two" t)
      (should-not (string-search "wc.c" (ghost-companion-test--batch 23)))
      ;; Made as it was before the first change, that is a change too.
      (with-current-buffer (find-file-noselect (expand-file-name "wc.c" root))
        (ghost-companion-test--at 40)
        (erase-buffer)
        (ghost-companion-log 'command root "$ make three" t)
        (set-buffer-modified-p nil)
        (kill-buffer))
      (should (string-search (format excerpt " (includes changes not yet saved)")
                             (ghost-companion-test--batch 43))))))

(ert-deftest ghost-companion-test-shows-where-an-edit-was-that-is-thrown-away ()
  (ghost-companion-test--with
    (let ((ghost-companion--baseline-limit 100)
          (file (expand-file-name "rows.c" root)))
      (write-region (mapconcat (lambda (n) (format "row %d\n" n)) (number-sequence 1 60) "")
                    nil file)
      ;; Told with a change far into a file too long for a copy, which
      ;; is then thrown away with the buffer.
      (with-current-buffer (find-file-noselect file)
        (forward-line 49)
        (ghost-companion-test--type 0 "edit ")
        (ghost-companion-log 'note root "typed")
        (set-buffer-modified-p nil)
        (kill-buffer))
      (ghost-companion-log 'note root "closed")
      (pcase-let ((`(,typed ,_ ,closed ,_)
                   (mapcar #'ghost-log-entry-text
                           (ghost-session-log ghost-companion--session))))
        (should (string-search "From /rows.c, lines 30-60:" typed))
        (should (string-search "\nedit row 50\n" typed))
        ;; The lines as they were saved, where the change was.
        (should (string-search "From /rows.c, lines 30-60:" closed))
        (should (string-search "\nrow 50\n" closed))))))

(ert-deftest ghost-companion-test-tells-a-closed-file-only-when-it-is-not-as-the-log-has-it ()
  (ghost-companion-test--with
    (let* ((ghost-companion--baseline-limit 100)
           (file (expand-file-name "long.c" root))
           (kinds (lambda ()
                    (mapcar #'ghost-log-entry-kind
                            (ghost-session-log ghost-companion--session))))
           (again (lambda ()
                    (ghost-companion-mode -1)
                    (with-current-buffer source (ghost-companion-mode 1))))
           (discard (lambda ()
                      (set-buffer-modified-p nil)
                      (kill-buffer))))
      ;; Too long for a copy: closed, it is read back and compared.
      (write-region (make-string 300 ?x) nil file)
      ;; An edit that is thrown away with the buffer.
      (with-current-buffer (find-file-noselect file)
        (ghost-companion-test--type 0 "one ")
        (funcall discard))
      (ghost-companion-log 'note root "closed")
      (should (equal (funcall kinds) '(note)))
      ;; An edit taken back, told of nothing, and thrown away.
      (funcall again)
      (with-current-buffer (find-file-noselect file)
        (ghost-companion-test--type 0 "x")
        (delete-char -1)
        (should (buffer-modified-p))
        (ghost-companion-log 'note root "typed")
        (funcall discard))
      (ghost-companion-log 'note root "closed")
      (should (equal (funcall kinds) '(note note)))
      ;; Saved, told as a build starts, and closed.
      (funcall again)
      (with-current-buffer (find-file-noselect file)
        (ghost-companion-test--type 0 "one ")
        (save-buffer 0)
        (ghost-companion-test--build "echo built")
        (kill-buffer))
      (ghost-companion-log 'note root "closed")
      (should (equal (funcall kinds) '(change command note)))
      ;; Told with changes not saved, then saved and closed.
      (with-current-buffer (find-file-noselect file)
        (ghost-companion-test--type 10 "two ")
        (ghost-companion-log 'note root "typed")
        (save-buffer 0)
        (kill-buffer))
      (ghost-companion-log 'note root "closed")
      (should (equal (funcall kinds) '(change command note change note note)))
      ;; Told with changes that are then thrown away: it is not as told.
      (with-current-buffer (find-file-noselect file)
        (ghost-companion-test--type 20 "three ")
        (ghost-companion-log 'note root "typed")
        (funcall discard))
      (ghost-companion-log 'note root "closed")
      (pcase-let ((`(,change ,note) (last (ghost-session-log ghost-companion--session) 2)))
        (should (string-prefix-p "/long.c.  No diff, as no copy of its text is kept"
                                 (ghost-log-entry-text change)))
        (should (string-search "\ntwo one x" (ghost-log-entry-text change)))
        (should (equal (ghost-log-entry-text note) "closed")))
      ;; Said once.
      (ghost-companion-log 'note root "later")
      (should (equal (last (funcall kinds) 3) '(change note note))))))

(ert-deftest ghost-companion-test-diffs-bytes-that-are-no-text ()
  (ghost-companion-test--with
    (with-current-buffer source
      (ghost-companion-test--type 0 "a\0b ")
      (ghost-companion-log 'command root "$ make" t)
      (should (string-search "\n-line 1\n+a\0b line 1\n"
                             (ghost-companion-test--deliver
                              3 :reply ghost-companion-test--busy :exit "3")))
      ;; What `diff' says in place of a diff is none.
      (ghost-companion-test--type 10 "c ")
      (cl-letf (((symbol-function 'call-process)
                 (lambda (&rest _)
                   (insert "Binary files a and b differ\n")
                   1)))
        (ghost-companion-log 'command root "$ make" t))
      (should (string-search
               (concat "/count.c (includes changes not yet saved).  No diff, as `diff' "
                       "did not run: the text around the latest change.\n\n")
               (ghost-companion-test--batch 13))))))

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
  ;; An entry longer than a batch holds is cut, and said to be.
  (ghost-companion-test--with
    (ghost-companion-log 'command root (make-string 300 ?x) t)
    (let ((ghost-companion--batch-limit 120))
      (should (string-suffix-p " more than one observation holds.]\n"
			       (ghost-companion-test--batch 3))))
    (should (= (ghost-companion-test--position) 1))))

(ert-deftest ghost-companion-test-reads-no-file-that-leads-out-of-the-project ()
  (ghost-companion-test--with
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
            (ghost-companion-test--at 20)
            (ghost-companion-log 'command root "$ make" t)
	    (should (equal (ghost-companion-test--batch 23)
                           (format "[%s] command / in %s\n$ make\n"
                                   (ghost-companion-test--ts 20) ghost-companion-test--in)))
	    ;; Its baseline is gone, to start again at the next edit, where it leads.
	    (should-not (gethash file (ghost-session-files ghost-companion--session)))
	    (should-not (cl-some (lambda (entry) (string-search "secret" (ghost-log-entry-text entry)))
				 (ghost-session-log ghost-companion--session)))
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
      (ghost-companion-log 'command root "$ make" t)
      (let ((batch (ghost-companion-test--batch 3)))
        (should (string-search "$ make" batch))
        (should (string-search "+one line 1" batch))
        (should-not (string-search "wc.c" batch))))))

(ert-deftest ghost-companion-test-tells-of-edits-the-log-showed-that-were-never-saved ()
  (ghost-companion-test--with
    (let ((file (expand-file-name "wc.c" root)))
      (write-region "int n;\n" nil file)
      (with-current-buffer (find-file-noselect file)
        (ghost-companion-test--type 0 "long m;\n")
        (ghost-companion-log 'command root "$ make" t)
	(should (string-search "+long m;" (ghost-companion-test--batch 3)))
        ;; Thrown away with the buffer: the file is as it was at summon.
        (set-buffer-modified-p nil)
        (kill-buffer))
      (ghost-companion-test--at 20)
      (ghost-companion-log 'command root "$ make" t)
      (should (string-prefix-p
               (ghost-companion-test--change 20 "/wc.c" "@@ -1,2 +1 @@\n-long m;\n int n;\n")
	       (ghost-companion-test--batch 23)))
      ;; Said once.
      (ghost-companion-test--at 40)
      (ghost-companion-log 'command root "$ make" t)
      (should-not (string-search "wc.c" (ghost-companion-test--batch 43))))))

(ert-deftest ghost-companion-test-tells-what-another-program-wrote-when-the-buffer-left ()
  (ghost-companion-test--with
    (let ((file (expand-file-name "wc.c" root)))
      (write-region "int n;\n" nil file)
      (with-current-buffer (find-file-noselect file)
        ;; Saved, and told as it was saved.
        (ghost-companion-test--type 0 "long m;\n")
        (save-buffer 0)
        (ghost-companion-log 'command root "$ make" t)
        (should (string-prefix-p
                 (ghost-companion-test--change 0 "/wc.c" "@@ -1 +1,2 @@\n+long m;\n int n;\n")
                 (ghost-companion-test--batch 3)))
        ;; Written by another program since, and closed as it was.
        (write-region "long m;\nint n;\nint o;\n" nil file nil 'silent)
        (should-not (buffer-modified-p))
        (kill-buffer))
      (ghost-companion-test--at 20)
      (ghost-companion-log 'command root "$ make" t)
      (should (string-prefix-p
               (ghost-companion-test--change
                20 "/wc.c" "@@ -1,2 +1,3 @@\n long m;\n int n;\n+int o;\n")
               (ghost-companion-test--batch 23))))))

(ert-deftest ghost-companion-test-tells-what-was-saved-before-an-edit-taken-back ()
  (ghost-companion-test--with
    (let ((file (expand-file-name "wc.c" root)))
      (write-region "int n;\n" nil file)
      (with-current-buffer (find-file-noselect file)
        ;; Saved with an edit that is then taken back: nothing to tell yet.
        (ghost-companion-test--type 0 "long m;\n")
        (save-buffer 0)
        (delete-region (point-min) (point))
        (ghost-companion-log 'command root "$ make" t)
        (should (equal (ghost-companion-test--batch 3)
                       (format "[%s] command / in %s\n$ make\n" (ghost-companion-test--ts 0) ghost-companion-test--in)))
        ;; Closed without another save, the file is as it was saved.
        (set-buffer-modified-p nil)
        (kill-buffer))
      (ghost-companion-test--at 20)
      (ghost-companion-log 'command root "$ make" t)
      (should (string-prefix-p
               (ghost-companion-test--change 20 "/wc.c" "@@ -1 +1,2 @@\n+long m;\n int n;\n")
               (ghost-companion-test--batch 23))))))

(ert-deftest ghost-companion-test-bounds-the-copies-it-keeps-together ()
  (ghost-companion-test--with
    ;; Room for `count.c', and not for the next file with it.
    (let ((ghost-companion--baselines-limit (+ (buffer-size source) 10)))
      (with-current-buffer source
        (ghost-companion-test--type 0 "one "))
      (with-current-buffer (find-file-noselect (expand-file-name "wc.c" root))
        (insert "int n;\nint m;\nint o;\n")
        (set-buffer-modified-p nil)
        (goto-char (point-min))
        (ghost-companion-test--type 0 "long ")
        (ghost-companion-log 'command root "$ make" t)
	(let ((batch (ghost-companion-test--batch 3)))
          (should (string-search "/count.c (includes changes not yet saved):\n\n```diff\n"
                                 batch))
          (should (string-search
                   (concat "/wc.c (includes changes not yet saved).  No diff, as no "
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
          (progn
            (ghost-companion-log 'command root "$ make" t)
            (ghost-companion-log 'command sub "$ ls" t)
            ;; A link in its place: what is reported there is from outside.
            (delete-directory sub)
            (make-symbolic-link outside sub)
            (ghost-companion-log 'command sub "$ cat secret" t)
            ;; What `sub' held before is not sent from where it leads now.
	    (should (equal (ghost-companion-test--batch 3)
                           (format "[%s] command / in %s\n$ make\n"
                                   (ghost-companion-test--ts 0) ghost-companion-test--in)))
            ;; What happened there since is of its own origin, never this one.
            (let ((batch (ghost-companion-test--batch 13)))
              (should (string-search (format "$ cat secret") batch))
              (should (string-search (concat " in " (abbreviate-file-name (file-truename outside)))
                                     batch))
              (should-not (string-search "$ ls" batch))
              (should-not (string-search "$ make" batch)))
	    (should-not ghost-companion-test--timers))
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
        (ghost-companion-log 'command root "$ make" t)
	(should (equal (ghost-companion-test--batch 3)
                       (format "[%s] command / in %s\n$ make\n"
                               (ghost-companion-test--ts 0) ghost-companion-test--in)))
	(should-not (gethash file (ghost-session-files ghost-companion--session)))))))

(ert-deftest ghost-companion-test-tells-a-link-as-the-file-it-leads-to ()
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
      ;; Told as where it leads.
      (ghost-companion-log 'command root "$ make" t)
      (should (string-prefix-p
               (concat (format "[%s] change / in %s\n" (ghost-companion-test--ts 0) ghost-companion-test--in)
                       "/long.c.  No diff, as no copy of its text is kept: "
                       "the text around the latest change.\n\nFrom /long.c, line 1:")
               (ghost-companion-test--batch 3))))))

(ert-deftest ghost-companion-test-sends-nothing-for-a-cause-that-left-the-project ()
  (ghost-companion-test--with
    (let ((sub (expand-file-name "sub" root))
          (outside (make-temp-file "ghost-outside" t)))
      (make-directory sub)
      (unwind-protect
          (progn
            ;; An edit and an asking entry in `sub'; `sub' then leaves the project.
            (with-current-buffer source
              (ghost-companion-test--type 0 "one "))
            (ghost-companion-log 'command sub "$ ls" t)
            (should ghost-companion-test--timers)
            (delete-directory sub)
            (make-symbolic-link outside sub)
            (ghost-companion-test--at 100)
            (should-not ghost-companion--process)
            (should-not ghost-companion-test--timers)
            ;; Another asking entry in a valid dir still sends.
            (ghost-companion-log 'command root "$ make" t)
            (let ((batch (ghost-companion-test--batch 103)))
              (should (string-search "$ make" batch))
              (should (string-search "/count.c (includes changes not yet saved)" batch))
              (should-not (string-search "$ ls" batch))))
        (delete-directory outside t)))))

(ert-deftest ghost-companion-test-cuts-a-long-line-itself ()
  (ghost-companion-test--with
    (with-current-buffer source
      (let ((ghost-companion--diff-limit 600))
        (ghost-companion-test--type 0 (make-string 2000 ?x))
        (ghost-companion-log 'command root "$ make" t)
        ;; Not down to the header of the diff, with nothing of the change.
        (should (string-match-p
                 (concat "```diff\n@@ -1,4 \\+1,4 @@\n-line 1\n\\+x\\{500,\\}\n"
                         "\\[Omitted: [0-9]+ more characters\\.\\]\n```\n\n\\[")
		 (ghost-companion-test--batch 3)))))))

(ert-deftest ghost-companion-test-knows-an-edit-taken-back-without-a-copy ()
  (ghost-companion-test--with
    (with-current-buffer source
      (let ((ghost-companion--baseline-limit 100))
        (ghost-companion-test--type 0 "x")
        (should-not (ghost-companion--file-text (ghost-companion--entry)))
        (delete-char -1)
        (ghost-companion-log 'command root "$ make" t)
        (should-not (string-search "count.c" (ghost-companion-test--batch 3)))
        ;; Nor after an excerpt of it was written.
        (ghost-companion-test--type 20 "one ")
        (ghost-companion-log 'command root "$ make" t)
        (should (string-search "No diff, as no copy of its text is kept"
			       (ghost-companion-test--batch 23)))
        (ghost-companion-test--type 40 "x")
        (delete-char -1)
        (ghost-companion-log 'command root "$ make" t)
        (should-not (string-search "count.c" (ghost-companion-test--batch 43)))
        (ghost-companion-test--type 60 "two ")
        (ghost-companion-log 'command root "$ make" t)
        (should (string-search "\none two line 1\n"
			       (ghost-companion-test--batch 63)))))))

(ert-deftest ghost-companion-test-dismissal-forgets-the-baselines ()
  (ghost-companion-test--with
    (with-current-buffer source
      (ghost-companion-test--type 0 "edit ")
      (let ((files (ghost-session-files ghost-companion--session)))
	(should (= (hash-table-count files) 1))
	(ghost-companion-mode -1)
	(should (hash-table-empty-p files))))))

(ert-deftest ghost-companion-test-rotation-moves-position-and-keeps-buffer ()
  (ghost-companion-test--with
    (with-current-buffer source
      (ghost--event '((type . "snapshot") (transcript (session . "0/0") (entries . []))))
      (ghost-companion-test--type 0 "one ")
      (ghost-companion-log 'command root "before" t)
      (ghost--event '((type . "snapshot") (transcript (session . "0/0") (entries . []))))
      (should (= (ghost-companion-test--position) 0))
      (should ghost-companion-test--timers)
      (let ((buf-before (with-current-buffer "*ghost-activity*" (buffer-string))))
        (ghost--event '((type . "snapshot") (transcript (session . "1/0") (entries . []))))
        (should (= (ghost-companion-test--position) 2))
        (should-not ghost-companion-test--timers)
        (should (= (hash-table-count (ghost-session-files ghost-companion--session)) 0))
        (should (equal (with-current-buffer "*ghost-activity*" (buffer-string)) buf-before))))))

(ert-deftest ghost-companion-test-forgets-what-it-collected-at-a-reset ()
  (ghost-companion-test--with
    (with-current-buffer source
      ;; A reset has no time of its own, unless it hands something over.
      (let ((reset (lambda (id)
                     (ghost-test--snapshot (ghost-test--entry :id id :kind "reset")
                                           (ghost-test--entry :id (1+ id) :kind "user"
                                                              :text "hello")))))
        (ghost-companion-test--type 0 "one ")
        (ghost-companion-log 'command root "before" t)
        ;; A reset from before the summon, in the first snapshot, changes nothing.
        (ghost--event (funcall reset 7))
	(should (= (ghost-companion-test--position) 0))
        (should (= (length ghost-companion-test--timers) 1))
        ;; One since moves position to the end and drops baselines, while
        ;; keeping the entries in `*ghost-activity*'.
        (let ((buf-before (with-current-buffer "*ghost-activity*" (buffer-string))))
          (ghost--event (funcall reset 9))
          (should (= (ghost-companion-test--position) 2))
          (should-not ghost-companion-test--timers)
          (should ghost-companion-mode)
          (should (equal (with-current-buffer "*ghost-activity*" (buffer-string)) buf-before)))
        ;; Seen again in the same snapshot, it is not a new one.
        (ghost-companion-test--type 1 "two ")
        (ghost-companion-log 'command root "after" t)
        (ghost--event (funcall reset 9))
	(should (= (ghost-companion-test--position) 2))
	;; The baseline is the text before the first edit since the reset.
	(let ((batch (ghost-companion-test--batch 4)))
          (should (equal batch
                         (concat (ghost-companion-test--change
                                  1 "/count.c" (ghost-companion-test--line1 "one " "one two ") t)
                                 "\n"
                                 (format "[%s] command / in %s\nafter\n"
                                         (ghost-companion-test--ts 1) ghost-companion-test--in)))))
        ;; `*ghost-activity*' still shows both pre-reset and post-reset entries.
        (let ((buf (with-current-buffer "*ghost-activity*" (buffer-string))))
          (should (string-search "before" buf))
          (should (string-search "after" buf)))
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
      (ghost-companion-log 'command root "before" t)
      (ghost--event (ghost-test--snapshot (ghost-test--entry :id 1 :kind "reset")))
      (should (= (ghost-companion-test--position) 2))
      (should-not ghost-companion-test--timers)
      (should (= (hash-table-count (ghost-session-files ghost-companion--session)) 0)))))

(ert-deftest ghost-companion-test-a-look-sends-unsent-log-entries-now ()
  (ghost-companion-test--with
    (with-current-buffer source
      (ghost-companion-test--type 0 "one ")
      (ghost-companion-log 'command root "$ ls")
      (should-not ghost-companion-test--timers)
      (ghost-companion-test--wait
       (ghost-companion-test--look :reply ghost-companion-test--silent))
      (let ((batch (ghost-companion-test--file bin "observe.in")))
        (should (string-prefix-p
                 (concat (ghost-companion-test--change
                          0 "/count.c" (ghost-companion-test--line1 "" "one ") t)
                         "\n"
                         (format "[%s] command / in %s\n$ ls\n\n"
                                 (ghost-companion-test--ts 0) ghost-companion-test--in)
                         (format "[%s] look / in %s\n"
                                 (ghost-companion-test--ts 0) ghost-companion-test--in)
                         "The user invited a look in Emacs.  From Emacs: /count.c, line 1 (unsaved changes)\n\n")
                 batch))
        (should (string-suffix-p "line 21\n```\n" batch)))
      (should (equal ghost-companion-test--messages '("ghost: looked, nothing to say")))
      (should (= (ghost-companion-test--position) 3))
      ;; Seen, so the next look has the excerpt alone.
      (ghost-companion-test--wait
       (ghost-companion-test--look :reply ghost-companion-test--silent))
      (should (string-prefix-p (format "[%s] look / in %s\n" (ghost-companion-test--ts 0) ghost-companion-test--in)
                               (ghost-companion-test--file bin "observe.in")))
      (should (string-suffix-p "line 21\n```\n" (ghost-companion-test--file bin "observe.in")))
      ;; A look the ghost turns away keeps the unsent entries for the next batch.
      (ghost-companion-log 'command root "$ make")
      (ghost-companion-test--wait
       (ghost-companion-test--look :reply ghost-companion-test--busy :exit "3"))
      (should (= (ghost-companion-test--position) 4))
      (should (string-search "$ make"
                             (ghost-companion-test--deliver 10 :reply ghost-companion-test--silent))))))

;;;; Builds

(ert-deftest ghost-companion-test-a-build-writes-a-command-entry-and-asks ()
  (ghost-companion-test--with
    (with-current-buffer source
      ;; Edits and saves alone never invoke the ghost.
      (ghost-companion-test--type 0 "one ")
      (save-buffer 0)
      (should-not ghost-companion-test--timers)
      (ghost-companion-test--at 100)
      (should-not ghost-companion--process)
      ;; A build writes one `command' entry asking for a look, sent after quiet.
      (setq ghost-companion-test--input 100)
      (ghost-companion-test--build "echo built")
      ;; The change it read comes before it, and does not ask.
      (pcase-let ((`(,change ,command) (ghost-session-log ghost-companion--session)))
        (should (eq (ghost-log-entry-kind change) 'change))
        (should-not (ghost-log-entry-look change))
        (should (eq (ghost-log-entry-kind command) 'command))
        (should (eq (ghost-log-entry-look command) t)))
      (ghost-companion-test--at 102)
      (should-not ghost-companion--process)
      (should (equal (ghost-companion-test--batch 103)
                     (concat (ghost-companion-test--change
                              100 "/count.c" (ghost-companion-test--line1 "" "one "))
                             "\n"
                             (format "[%s] command / in %s\n$ echo built\nfinished\nbuilt\n"
                                     (ghost-companion-test--ts 100) ghost-companion-test--in)))))))

(ert-deftest ghost-companion-test-tells-a-build-with-outcome-and-diff ()
  (ghost-companion-test--with
    (with-current-buffer source
      (ghost-companion-test--type 0 "one ")
      (save-buffer 0)
      (ghost-companion-test--at 50)
      (ghost-companion-test--build "echo built; echo more >&2; exit 3")
      (should (equal (ghost-companion-test--deliver 53 :reply ghost-companion-test--silent)
                     (concat (ghost-companion-test--change
                              50 "/count.c" (ghost-companion-test--line1 "" "one "))
                             "\n"
                             (format "[%s] command / in %s\n$ echo built; echo more >&2; exit 3\n"
                                     (ghost-companion-test--ts 50) ghost-companion-test--in)
                             "exited abnormally with code 3\nbuilt\nmore\n")))
      (should (equal (ghost-companion-test--file bin "observe.cwd")
                     (concat (directory-file-name root) "\n")))
      ;; Run again unchanged, it has its result and no diff, and
      ;; says when it printed nothing.
      (ghost-companion-test--at 100)
      (ghost-companion-test--build "true")
      (should (equal (ghost-companion-test--batch 103)
                     (format "[%s] command / in %s\n$ true\nfinished, without output\n"
                             (ghost-companion-test--ts 100) ghost-companion-test--in))))))

(ert-deftest ghost-companion-test-tells-builds-wherever-they-run-from-other-jobs ()
  (ghost-companion-test--with
    (make-directory (expand-file-name "sub" root))
    (with-current-buffer source
      ;; A search, a job of a mode made from `compilation-mode', has not
      ;; the CLI asked whose conversation it is of, nor a remote build.
      (let ((asked 0)
            (resolve (symbol-function 'ghost--resolve)))
        (cl-letf (((symbol-function 'ghost--resolve)
                   (lambda () (cl-incf asked) (funcall resolve))))
          (ghost-companion-test--build "echo count.c:1:line 1" 'grep-mode)
          (with-temp-buffer
            (setq default-directory "/ssh:example:/src/")
            (compilation-mode)
            (run-hook-with-args 'compilation-start-hook nil)
            (should-not ghost-companion--job)))
        (should (= asked 0)))
      (should-not (ghost-session-log ghost-companion--session))
      ;; A build elsewhere is of where Emacs started it, also one that
      ;; enters the project.
      (let ((default-directory temporary-file-directory))
        (ghost-companion-test--build
         (format "cd %s && echo there" (shell-quote-argument root))))
      ;; One in a project nested here is told at that project; one in a
      ;; directory of the project is told where it ran.
      (make-directory (expand-file-name "src" root))
      (cl-letf (((symbol-function 'project-current)
                 (lambda (&rest _)
                   (cons 'transient
                         (if (file-in-directory-p default-directory (expand-file-name "sub/" root))
                             (expand-file-name "sub/" root)
                           root)))))
        (let ((default-directory (expand-file-name "sub/" root)))
          (ghost-companion-test--build "echo nested"))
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
      ;; One whose buffer of origin is of another place by its end is
      ;; still told where it started.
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
	(should (= (length (ghost-session-log ghost-companion--session)) 4))
        ;; It is of the conversation of that agent: with that one
        ;; summoned it is told, run again from its own buffer too.
        (let ((ghost-companion--session
	       (make-ghost-session :selection (ghost--resolve))))
          (funcall again (lambda () (with-current-buffer build (recompile))))
	  (should (= (length (ghost-session-log ghost-companion--session)) 1))
          (should (equal (ghost-log-entry-text (car (ghost-session-log ghost-companion--session)))
                         "$ echo apart\nfinished\napart\n"))
          ;; Not once another build started there that was not seen, as
          ;; while dismissed: whose that one was is not known.
          (let ((compilation-start-hook nil))
            (funcall again (lambda () (compile "echo unseen"))))
          (funcall again (lambda () (with-current-buffer build (recompile))))
	  (should (= (length (ghost-session-log ghost-companion--session)) 1)))
        (funcall again (lambda () (compile "echo apart")))
        (funcall again (lambda () (with-current-buffer build (recompile))))
	(should (= (length (ghost-session-log ghost-companion--session)) 4))
        ;; Another command given in the buffer of the build is no build
        ;; run again: it is of the conversation of that buffer.
        (funcall again (lambda () (with-current-buffer build (compile "echo fresh"))))
	(should (= (length (ghost-session-log ghost-companion--session)) 5))
        (kill-local-variable 'ghost-agent)
        ;; Nor is one told that is started where another home is set.
        (let ((home (file-name-as-directory (make-temp-file "ghost-home" t))))
          (unwind-protect
              (progn (setq-local ghost-home home)
                     (ghost-companion-test--build "echo away"))
            (kill-local-variable 'ghost-home)
            (delete-directory home t)))
	(should (= (length (ghost-session-log ghost-companion--session)) 5))
        (funcall again (lambda () (compile "echo back")))
        (funcall again (lambda () (with-current-buffer build (recompile)))))
      ;; Nor is one started in Comint, where what is typed is in the
      ;; buffer too.
      (ghost-companion-test--build "echo typed" t)
      (should (equal (mapcar (lambda (entry)
			       (list (ghost-log-entry-kind entry)
				     (alist-get 'root (ghost-log-entry-origin entry))
				     (ghost-log-entry-dir entry)
				     (car (last (split-string (ghost-log-entry-text entry) "\n" t)))
				     (ghost-log-entry-look entry)))
			     (ghost-session-log ghost-companion--session))
                     (let ((temp (file-name-as-directory (file-truename temporary-file-directory)))
                           (sub (expand-file-name "sub/" root)))
                       `((command ,temp ,(directory-file-name (expand-file-name temporary-file-directory))
                                  "there" t)
                         (command ,sub ,(directory-file-name sub) "nested" t)
                         (command ,root ,(directory-file-name (expand-file-name "src/" root)) "here" t)
                         (command ,root ,(directory-file-name root) "moved" t)
                         (command ,root ,(directory-file-name root) "fresh" t)
                         (command ,root ,(directory-file-name root) "back" t)
                         (command ,root ,(directory-file-name root) "back" t)))))
      ;; One that started before the summon is not told, nor one that
      ;; ends after the dismissal.
      (let ((early (ghost-companion-test--start
                    (ghost-companion-test--gated (expand-file-name "go" bin) "early"))))
        (ghost-companion-mode -1)
        (ghost-companion-mode 1)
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
      (should-not (ghost-session-log ghost-companion--session))
      (should-not ghost-companion-test--timers))))

(ert-deftest ghost-companion-test-reads-change-command-change-around-a-build ()
  (ghost-companion-test--with
    (with-current-buffer source
      (let ((go (expand-file-name "go" bin)))
        ;; An edit, saved, and a build of it: the change is written as
        ;; the build starts.
        (ghost-companion-test--type 0 "one ")
        (save-buffer 0)
        (let ((build (ghost-companion-test--start (ghost-companion-test--gated go "built"))))
          (should (equal (mapcar #'ghost-log-entry-kind
                                 (ghost-session-log ghost-companion--session))
                         '(change)))
          ;; An edit while it runs is not what it read: that follows the
          ;; command, and says it is not saved.
          (ghost-companion-test--type 1 "two ")
          (write-region "" nil go)
          (ghost-companion-test--end build))
	(should (equal (ghost-companion-test--batch 4)
                       (concat (ghost-companion-test--change
                                0 "/count.c" (ghost-companion-test--line1 "" "one "))
                               "\n"
                               (format "[%s] command / in %s\n$ %s\nfinished\nbuilt\n\n"
                                       (ghost-companion-test--ts 1) ghost-companion-test--in
                                       (ghost-companion-test--gated go "built"))
                               (ghost-companion-test--change
                                4 "/count.c"
                                (ghost-companion-test--line1 "one " "one two ") t))))
        ;; An edit taken back before the next build writes nothing.
        (ghost-companion-test--type 20 "x")
        (delete-char -1)
        (ghost-companion-test--build "echo again")
	(should (equal (ghost-companion-test--batch 23)
                       (format "[%s] command / in %s\n$ echo again\nfinished\nagain\n"
                               (ghost-companion-test--ts 20) ghost-companion-test--in)))))))

(ert-deftest ghost-companion-test-reads-builds-that-overlap-in-order ()
  (ghost-companion-test--with
    (with-current-buffer source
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
        ;; Each change is where its build started, each result where it ended.
	(should (equal (ghost-companion-test--batch 4)
                       (concat (ghost-companion-test--change
                                0 "/count.c" (ghost-companion-test--line1 "" "one "))
                               "\n"
                               (ghost-companion-test--change
                                1 "/count.c" (ghost-companion-test--line1 "one " "one two "))
                               "\n"
                               (format "[%s] command / in %s\n$ %s\nfinished\nsecond\n\n"
                                       (ghost-companion-test--ts 1) ghost-companion-test--in
                                       (ghost-companion-test--gated quick "second"))
                               (format "[%s] command / in %s\n$ %s\nfinished\nfirst\n"
                                       (ghost-companion-test--ts 1) ghost-companion-test--in
                                       (ghost-companion-test--gated slow "first")))))))))

(defun ghost-companion-test--result (command output &optional code)
  (let ((outcome (if code (format "exited abnormally with code %d" code) "finished")))
    (with-temp-buffer
      (insert output)
      (ghost-companion--report-build
       (ghost-companion--origin default-directory)
       default-directory command outcome (point-min)))))

(ert-deftest ghost-companion-test-cuts-build-command-and-output-in-the-middle ()
  (ghost-companion-test--with
    (with-current-buffer source
      ;; Repeated builds each stand as their own entry (no rerun shortening,
      ;; no repeat counting); a long command is cut at 1,000 chars and a blank
      ;; line is output unlike none.
      (let ((long (concat "exit 1 #" (make-string 1200 ?x))))
	(ghost-companion-test--result (concat long "a") "" 1)
	(ghost-companion-test--result (concat long "a") "" 1)
	(ghost-companion-test--result "echo" "\n")
	(let ((batch (ghost-companion-test--batch 3))
	      (entry (concat (format "[%s] command / in %s\n$ exit 1 #"
				     (ghost-companion-test--ts 0) ghost-companion-test--in)
			     (make-string 992 ?x) "\n[Omitted: 209 more characters.]\n"
			     "exited abnormally with code 1, without output\n")))
	  (should (equal batch
			 (concat entry "\n" entry "\n"
				 (format "[%s] command / in %s\n$ echo\nfinished\n\n"
					 (ghost-companion-test--ts 0) ghost-companion-test--in))))))
      ;; Output over 4,000 characters is cut in the middle (head and tail kept)
      ;; without copying a huge compilation buffer whole.
      (ghost-companion-test--at 20)
      (let* ((copied 0)
             (substring (symbol-function 'buffer-substring-no-properties))
             (prefix (mapconcat #'number-to-string (number-sequence 1 1200) "\n"))
             (suffix (mapconcat #'number-to-string (number-sequence 199001 200000) "\n"))
             (output (concat prefix "\n"
                             (make-string (- 1288895 (length prefix) (length suffix) 2) ?x)
                             "\n" suffix "\n")))
        (cl-letf (((symbol-function 'buffer-substring-no-properties)
                   (lambda (start end)
                     (setq copied (max copied (- end start)))
                     (funcall substring start end))))
          (ghost-companion-test--result "seq 1 200000; exit 2" output 2))
        (let ((batch (ghost-companion-test--batch 23)))
          (should (string-prefix-p
                   (format "[%s] command / in %s\n$ seq 1 200000; exit 2\nexited abnormally with code 2\n1\n2\n"
                           (ghost-companion-test--ts 20) ghost-companion-test--in)
                   batch))
          (should (string-suffix-p "\n199999\n200000\n" batch))
          (should (string-match "\\[Omitted: \\([0-9]+\\) characters\\.\\]\n" batch))
          (let* ((header (format "[%s] command / in %s\n$ seq 1 200000; exit 2\nexited abnormally with code 2\n"
                                 (ghost-companion-test--ts 20) ghost-companion-test--in))
                 (head (substring batch (length header) (match-beginning 0)))
                 (omitted (string-to-number (match-string 1 batch)))
                 (tail (substring batch (match-end 0))))
            (should (= (+ (length head) omitted (length tail)) (length output)))
            (should (<= (+ (length head) (length tail)) ghost-companion--entry-limit))))
        (should (<= copied ghost-companion--entry-limit)))
      ;; Moderate output with ANSI colours (<= 4 * limit) strips colours before cutting.
      (ghost-companion-test--at 40)
      (let* ((lines (cl-loop for i from 1 to 100
                             collect (format "\e[31mline-%03d %s\e[0m\n" i (make-string 50 ?y))))
             (output (apply #'concat lines)))
        (ghost-companion-test--result "cc -Wall" output 1)
        (let ((batch (ghost-companion-test--batch 43)))
          (should-not (string-search "\e" batch))
          (should (string-search "line-001 " batch))
          (should (string-search "line-100 " batch))
          (should (string-match-p "\\[Omitted: [0-9]+ characters\\.\\]\n" batch)))))))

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
        (ghost-companion-mode -1)
        (ghost-companion-mode 1)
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
        (ghost-companion-test--type 2 ";")
        (save-buffer 0)
        (funcall run "one.txt")
        ;; Again unchanged, on a second input.
        (ghost-companion-test--at 4)
        (setq ghost-companion-test--input 4)
        (funcall run "two.txt")
        (ghost-companion-test--at 6.5)
        (should-not ghost-companion--process)
        ;; One observation, after the quiet period.
        (let ((batch (ghost-companion-test--deliver 7 :reply ghost-companion-test--remark)))
          (should (equal (ghost-companion-test--file bin "observe.calls")
                         (format "observe --json --from=Build --id %s\n"
                                 (cadr (split-string (ghost-companion-test--file bin "observe.calls")
                                                     "--id \\|\n")))))
          (let* ((change (lambda (time old new)
                           (ghost-companion-test--change
                            time "/count.c"
                            (concat "@@ -8,7 +8,7 @@\n"
                                    " \t\treturn 2;\n"
                                    " \twhile ((c = getc(file)) != EOF)\n"
                                    " \t\tif (c == '\\n')\n"
                                    "-\t\t\t" old "\n"
                                    "+\t\t\t" new "\n"
                                    " \tprintf(\"%d\\n\", lines);\n"
                                    " \treturn 0;\n"
                                    " }\n"))))
                 ;; The fix, then both runs of it, each with its input
                 ;; and its answer.
                 (rest (concat (funcall change 2 "lines++" "lines++;")
                               "\n"
                               (format "[%s] command / in %s\n$ cc -o count count.c && ./count one.txt\nfinished\n0\n\n"
                                       (ghost-companion-test--ts 2) ghost-companion-test--in)
                               (format "[%s] command / in %s\n$ cc -o count count.c && ./count two.txt\nfinished\n2\n"
                                       (ghost-companion-test--ts 4) ghost-companion-test--in))))
            (should (string-suffix-p rest batch))
            ;; Before them the typo, then the build that failed on it, as
            ;; written, without ANSI colours.
            (should (string-match-p
                     (concat "\\`" (regexp-quote (funcall change 0 ";" "lines++"))
                             "\n\\[" (regexp-quote (ghost-companion-test--ts 0))
                             "\\] command / in [^\n]*\n"
                             "\\$ cc -o count count\\.c && \\./count one\\.txt\n"
                             "exited abnormally with code 1\n"
                             "[^z-a]*count\\.c:1[12]:[^z-a]*error[^z-a]*\n\n\\'")
                     (substring batch 0 (- (length batch) (length rest)))))
            (should-not (string-search "\e" batch))))
        (should (equal (ghost-companion-test--file bin "observe.cwd")
                       (concat (directory-file-name root) "\n")))
        ;; The remark is an ordinary answer, and "Why?" an ordinary ask
        ;; in the same conversation.
        (ghost--event `((type . "entry") (entry . ,remark)))
        (should (= (ghost-companion-test--count "ghost › Try a file containing just the letter x\\.") 1))
        (let (asked)
          (cl-letf (((symbol-function 'ghost--read-ask) (lambda (_prompt) "Why?"))
                    ((symbol-function 'ghost--ask)
                     (lambda (text _dir how &optional _context _file)
                       (setq asked (list text how ghost--selection)))))
            (ghost-ask))
	  (should (equal asked (list "Why?" 'ask (ghost-companion--selection)))))
        ;; The program is as the log has it: the next run has its answer alone.
        (ghost-companion-test--at 20)
        (funcall run "two.txt")
        (should (equal (ghost-companion-test--deliver 23 :reply ghost-companion-test--silent)
                       (format "[%s] command / in %s\n$ cc -o count count.c && ./count two.txt\nfinished\n2\n"
                               (ghost-companion-test--ts 20) ghost-companion-test--in)))
        (should (= (length (split-string (ghost-companion-test--file bin "observe.calls")
                                         "\n" t))
                   2))))))

;;;; Activity log

(ert-deftest ghost-companion-test-log-places-entries-by-their-source ()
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
            ;; Summon again: entries go to the workspace of their directory,
            ;; whichever it is; remote ones are dropped.
            (with-current-buffer source (ghost-companion-mode 1))
            (cl-letf (((symbol-function 'project-current)
                       (lambda (&rest _)
                         (cond ((file-in-directory-p default-directory nested)
                                (cons 'transient nested))
                               ((file-in-directory-p default-directory root)
                                (cons 'transient root))))))
              (ghost-companion-test--at 10)
              (should-not (ghost-companion-log 'command root "$ echo one" t))
              (ghost-companion-test--at 15)
              (let ((default-directory root))
                (should-not (ghost-companion-log 'note "sub" "relative note")))
              ;; Repeating the same text writes a new entry, never changing old ones.
              (should-not (ghost-companion-log 'command root "$ echo one" t))
              ;; Of other workspaces: a loose directory, where a link leads,
              ;; and a project nested here.
              (should-not (ghost-companion-log 'command outside "outside" t))
              (should-not (ghost-companion-log 'command link "symlink escape" t))
              (should-not (ghost-companion-log 'command nested "nested project" t))
              ;; Dropped entries.
              (should-not (ghost-companion-log 'command "/ssh:host:/src/" "remote" t))
              (should-not (ghost-companion-log nil root "no kind"))
              (should-not (ghost-companion-log 'command root "   "))
              (should-not (ghost-companion-log 'command nil "no dir")))
            (let ((entries (ghost-session-log ghost-companion--session)))
              (should (= (length entries) 6))
              (pcase-let ((`(,e1 ,e2 ,e3 ,e4 ,e5 ,e6) entries))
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
                (should (equal (ghost-log-entry-text e3) "$ echo one"))
                (should (equal (mapcar (lambda (entry)
                                         (alist-get 'root (ghost-log-entry-origin entry)))
                                       entries)
                               (list root root root outside outside nested)))
                (should (equal (mapcar #'ghost-log-entry-place (list e4 e5 e6))
                               '("/" "/" "/")))
                ;; The log names the workspace of each.
                (should (string-search
                         (format "] command / in %s\n"
                                 (abbreviate-file-name (directory-file-name nested)))
                         (with-current-buffer "*ghost-activity*" (buffer-string))))))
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
            (should (= (ghost-companion-test--position) 0))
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
    ;; Room for as many entries as with a header that names no workspace.
    (let ((ghost-companion--log-limit (+ 200 (* 2 (+ 4 (length ghost-companion-test--in))))))
      ;; First entry is sent, then later entries push both sent and unsent
      ;; oldest entries past the bound.
      (ghost-companion-log 'command root (make-string 50 ?a))
      (puthash (ghost-companion-test--key) 1 (ghost-session-positions ghost-companion--session))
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
          (should (= (ghost-companion-test--position) 5)))))))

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
                       (concat (format "[%s] command / in %s\n$ make\n\n"
                                       (format-time-string "%H:%M:%S" 42) ghost-companion-test--in)
                               (format "[%s] note /src in %s\ncheck bounds\n"
                                       (format-time-string "%H:%M:%S" 99) ghost-companion-test--in))))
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
                             (format "[%s] command / in %s\n$ ./count\n"
                                     (format-time-string "%H:%M:%S" 120) ghost-companion-test--in))))
          (with-current-buffer "*ghost-activity*"
            (should (derived-mode-p 'ghost-activity-mode))
            (should buffer-read-only)
            (should (eq buffer-undo-list t))
            (should (equal (buffer-substring-no-properties (point-min) (point-max))
                           three)))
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
                                            "\n")))))))))))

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
        (should (= (ghost-companion-test--position) 2))
        (delete-file gate))
      ;; 2. Silent advances position, sending only entries after seq 2.
      (ghost-companion-test--at 20)
      (ghost-companion-test--wait
       (ghost-companion-test--look :reply ghost-companion-test--silent))
      (let ((batch (ghost-companion-test--file bin "observe.in")))
        (should-not (string-search "$ cc count.c" batch))
        (should (string-search "$ ./a.out" batch)))
      (should (= (ghost-companion-test--position) 4))
      ;; 3. Busy leaves position unchanged.
      (ghost-companion-test--at 30)
      (ghost-companion-log 'command root "$ make busy")
      (ghost-companion-test--wait
       (ghost-companion-test--look :reply ghost-companion-test--busy :exit "3"))
      (should (= (ghost-companion-test--position) 4))
      ;; 4. Failure leaves position unchanged; earlier unsent entries go again.
      (ghost-companion-test--at 35)
      (ghost-companion-test--wait
       (ghost-companion-test--look
        :reply "{\"type\":\"observed\",\"id\":\"o\",\"status\":\"failed\",\"failure\":{\"kind\":\"model\",\"message\":\"boom\"}}"
        :exit "1"))
      (should (string-search "$ make busy" (ghost-companion-test--file bin "observe.in")))
      (should (= (ghost-companion-test--position) 4))
      ;; 5. Exit 2 (CLI refused) leaves position unchanged.
      (ghost-companion-test--at 50)
      (ghost-companion-test--wait
       (ghost-companion-test--look
        :reply "{\"type\":\"error\",\"message\":\"bad batch\"}"
        :exit "2"))
      (should (= (ghost-companion-test--position) 4))
      ;; 6. Unknown outcome retries once under the same ID; succeeding moves position
      ;;    only to the retried batch, not past entries logged while waiting.
      (delete-file (expand-file-name "observe.calls" bin))
      (ghost-companion-test--at 60)
      (ghost-companion-test--wait
       (ghost-companion-test--look :exit "1" :stderr "ghost: no daemon"))
      (should (= (ghost-companion-test--position) 4))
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
        (should (= (ghost-companion-test--position) upto)))
      ;; 7. Unknown outcome whose retry also fails leaves position unchanged.
      (let ((before-pos (ghost-companion-test--position)))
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
        (should (= (ghost-companion-test--position) before-pos)))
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
        (should (= (ghost-companion-test--position) seq-before))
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
      (should (= (ghost-companion-test--position) 0))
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
      (should (= (ghost-companion-test--position) 23))
      ;; The next look starts fresh after the advanced position.
      (ghost-companion-test--wait
       (ghost-companion-test--look :reply ghost-companion-test--silent))
      (let ((next (ghost-companion-test--file bin "observe.in")))
        (should-not (string-search "[Omitted:" next))
        (should-not (string-search "entry-21 " next))
        (should (string-search "The user invited a look in Emacs." next)))
      (should (= (ghost-companion-test--position) 24)))))

(ert-deftest ghost-companion-test-looks-in-a-nested-project-with-its-own-origin ()
  (ghost-companion-test--with
    (let ((nested (expand-file-name "vendor/" root)))
      (make-directory nested)
      (ghost-companion-log 'command root "$ echo pending")
      (cl-letf (((symbol-function 'project-current)
                 (lambda (&rest _)
                   (cond ((file-in-directory-p default-directory nested)
                          (cons 'transient nested))
                         ((file-in-directory-p default-directory root)
                          (cons 'transient root))))))
        ;; A file symlink in the outer root that leads into the nested
        ;; project is of the nested project, even under the link's name.
        (let* ((target (expand-file-name "lib.c" nested))
               (link (expand-file-name "link.c" root))
               (find-file-visit-truename nil))
          (write-region "int secret = 1;\n" nil target nil 'silent)
          (make-symbolic-link target link)
          (let ((link-buf (find-file-noselect link)))
            (unwind-protect
                (with-current-buffer link-buf
                  ;; Even from the outer root's directory.
                  (setq default-directory root)
                  (ghost-companion-test--wait
                   (ghost-companion-test--look :reply ghost-companion-test--silent)))
              (kill-buffer link-buf)))
          (let ((batch (ghost-companion-test--file bin "observe.in")))
            (should (string-search "int secret = 1;" batch))
            (should (string-search (format "] look / in %s\n"
                                           (abbreviate-file-name (directory-file-name nested)))
                                   batch))
            ;; What waits in the outer root is not sent with it.
            (should-not (string-search "$ echo pending" batch)))
          (should (equal (ghost-companion-test--file bin "observe.origin")
                         (format "%s -\n" nested)))
          (should (member (concat "--file=" (file-truename target))
                          (split-string (ghost-companion-test--file bin "observe.args") "\n"))))
        ;; The outer root's entry still waits there.
        (should (= (ghost-companion-test--position) 0))
        (should (= (ghost-companion-test--position nested) 1))))))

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
                       (cond ((and became-nested (file-in-directory-p default-directory nested))
                              (cons 'transient nested))
                             ((file-in-directory-p default-directory root)
                              (cons 'transient root))))))
            (ghost-companion-log 'command root "$ make keep")
            (ghost-companion-log 'command root "$ make keep-2")
            (ghost-companion-log 'command root "$ make keep-3")
            (ghost-companion-log 'command sub "$ cat secret-link")
            (ghost-companion-log 'command sub "$ cat secret-link-2")
            (ghost-companion-log 'command nested "$ cat secret-nested")
            ;; After logging, `sub' becomes a symlink out of the project and
            ;; `nested' becomes a nested project.
            (delete-directory sub)
            (make-symbolic-link outside sub)
            (setq became-nested t)
            ;; The batch places each distinct directory once more.
            (let ((checks 0)
                  (orig (symbol-function 'ghost-companion--origin)))
              (with-current-buffer source
                (cl-letf (((symbol-function 'ghost-companion--origin)
                           (lambda (dir)
                             (cl-incf checks)
                             (funcall orig dir))))
                  (ghost-companion-test--wait
                   (ghost-companion-test--look :reply ghost-companion-test--silent))))
              ;; 1 for the file of the look + 3 distinct dirs (root, sub, nested).
              (should (= checks 4)))
            (let ((batch (ghost-companion-test--file bin "observe.in")))
              (should (string-search "$ make keep" batch))
              (should (string-search "$ make keep-3" batch))
              (should-not (string-search "$ cat secret-link" batch))
              (should-not (string-search "$ cat secret-nested" batch))
              (should-not (string-search "[Omitted:" batch)))
            ;; Position advances past all entries including the excluded ones.
            (should (= (ghost-companion-test--position) 7)))
        (delete-directory outside t)))))

(ert-deftest ghost-companion-test-counts-a-change-entry-lost-to-overflow ()
  (ghost-companion-test--with
    (with-current-buffer source
      ;; A change is written, and then more than one batch holds.
      (ghost-companion-test--type 0 "one ")
      (dotimes (i 20)
        (ghost-companion-log 'note root
                             (format "pad-%02d %s" (1+ i) (make-string 3890 ?x))))
      (should (eq (ghost-log-entry-kind (car (ghost-session-log ghost-companion--session)))
                  'change))
      (ghost-companion-log 'command root "$ make" t)
      (let ((batch (ghost-companion-test--batch 3)))
        ;; The line that says what was left out counts the change with
        ;; the entries after it.
        (should (string-match "\\`\\[Omitted: \\([0-9]+\\) earlier entries\\.\\]\n\n" batch))
        (let ((omitted (string-to-number (match-string 1 batch))))
          (should (> omitted 1))
          (should (string-prefix-p (format "[%s] note / in %s\npad-%02d "
                                           (ghost-companion-test--ts 0) ghost-companion-test--in omitted)
                                   (substring batch (match-end 0)))))
        (should-not (string-search "count.c" batch))
        (should (string-suffix-p "$ make\n" batch)))
      (should (= (ghost-companion-test--position) 22))
      ;; It is not written again: the next diff is against it.
      (ghost-companion-test--type 20 "two ")
      (ghost-companion-log 'command root "$ make two" t)
      (should (equal (ghost-companion-test--batch 23)
                     (concat (ghost-companion-test--change
                              20 "/count.c" (ghost-companion-test--line1 "one " "one two ") t)
                             "\n"
                             (format "[%s] command / in %s\n$ make two\n"
                                     (ghost-companion-test--ts 20) ghost-companion-test--in)))))))

(ert-deftest ghost-companion-test-tracks-asking-seq-incrementally-across-trims ()
  (ghost-companion-test--with
    ;; Room for as many entries as with a header that names no workspace.
    (let ((ghost-companion--log-limit (+ 200 (* 2 (+ 4 (length ghost-companion-test--in))))))
      ;; Evicting the only asking entry clears `last-ask' and cancels the timer.
      (ghost-companion-log 'command root (make-string 60 ?a) t)
      (should (= (gethash (ghost-companion-test--key) (ghost-session-asks ghost-companion--session) 0) 1))
      (should ghost-companion-test--timers)
      (ghost-companion-log 'note root (make-string 80 ?b))
      (ghost-companion-log 'note root (make-string 80 ?c))
      (should (= (gethash (ghost-companion-test--key) (ghost-session-asks ghost-companion--session) 0) 0))
      (should-not ghost-companion-test--timers)
      (ghost-companion-test--at 50)
      (should-not ghost-companion--process)
      ;; Evicting an older asking entry while a newer asking entry remains keeps `last-ask'.
      (ghost-companion-log 'command root (make-string 60 ?d) t)
      (ghost-companion-log 'command root (make-string 60 ?e) t)
      (should (= (gethash (ghost-companion-test--key) (ghost-session-asks ghost-companion--session) 0) 5))
      (ghost-companion-log 'note root (make-string 80 ?f))
      (should (= (gethash (ghost-companion-test--key) (ghost-session-asks ghost-companion--session) 0) 5))
      (should ghost-companion-test--timers)
      (should (string-search (make-string 60 ?e) (ghost-companion-test--batch 53))))))

(ert-deftest ghost-companion-test-preserves-look-interval-across-session-reset ()
  (ghost-companion-test--with
    (with-current-buffer source
      (ghost--event '((type . "snapshot") (transcript (session . "0/0") (entries . []))))
      ;; First batch goes at 3 s (`last-sent' = 3).
      (ghost-companion-log 'command root "$ make one" t)
      (should (string-search "$ make one" (ghost-companion-test--batch 3)))
      ;; Session resets at 4 s; a new asking entry at 5 s still waits until 13 s.
      (ghost-companion-test--at 4)
      (ghost--event '((type . "snapshot") (transcript (session . "1/0") (entries . []))))
      (ghost-companion-test--at 5)
      (ghost-companion-log 'command root "$ make two" t)
      (ghost-companion-test--at 12.5)
      (should-not ghost-companion--process)
      (let ((batch (ghost-companion-test--batch 13)))
        (should-not (string-search "$ make one" batch))
        (should (string-search "$ make two" batch))))))

(ert-deftest ghost-companion-test-strips-ansi-consistently-in-long-build-output ()
  (ghost-companion-test--with
    (with-current-buffer source
      ;; 2,000 individually coloured chars = 20,000 raw chars, 2,000 visible chars:
      ;; fits within the 4,000-char limit without losing any text.
      (let ((coloured (apply #'concat (make-list 2000 "\e[31mx\e[0m"))))
        (should (= (length coloured) 20000))
        (ghost-companion-test--result "cc coloured" coloured 1)
        (let ((batch (ghost-companion-test--batch 3)))
          (should-not (string-search "\e" batch))
          (should-not (string-search "[Omitted:" batch))
          (should (string-search (make-string 2000 ?x) batch))))
      ;; Long coloured output (> 4,000 visible chars) with escapes crossing chunk
      ;; boundaries strips cleanly and counts only visible omitted characters.
      (ghost-companion-test--at 20)
      (let* ((copied 0)
             (substring (symbol-function 'buffer-substring-no-properties))
             (lines (cl-loop for i from 1 to 3000
                             collect (format "\e[31mline-%04d\e[0m\n" i)))
             (plain-len (* 3000 (length "line-0001\n")))
             (raw (apply #'concat lines)))
        (cl-letf (((symbol-function 'buffer-substring-no-properties)
                   (lambda (start end)
                     (setq copied (max copied (- end start)))
                     (funcall substring start end))))
          (ghost-companion-test--result "cc many" raw 1))
        (let ((batch (ghost-companion-test--batch 23)))
          (should-not (string-search "\e" batch))
          (should-not (string-search "31m" batch))
          (should-not (string-search "0m" batch))
          (should (string-match "\\[Omitted: \\([0-9]+\\) characters\\.\\]\n" batch))
          (let* ((header (format "[%s] command / in %s\n$ cc many\nexited abnormally with code 1\n"
                                 (ghost-companion-test--ts 20) ghost-companion-test--in))
                 (head (substring batch (length header) (match-beginning 0)))
                 (omitted (string-to-number (match-string 1 batch)))
                 (tail (substring batch (match-end 0))))
            (should (string-prefix-p "line-0001\n" head))
            (should (string-suffix-p "line-3000\n" tail))
            (should (= (+ (length head) omitted (length tail)) plain-len))
            (should (<= (+ (length head) (length tail)) ghost-companion--entry-limit))))
        (should (<= copied ghost-companion--entry-limit))))))

(ert-deftest ghost-companion-test-follow-writes-added-lines-and-never-asks ()
  (ghost-companion-test--with
    (let* ((screen "$ ls\ncount.c\n$")
           (reads 0)
           (reader (lambda () (cl-incf reads) screen)))
      (should-not (ghost-companion-follow 'term root reader))
      (should (= reads 1))
      ;; Baseline is the text at the call; nothing is written yet.
      (should-not (ghost-session-log ghost-companion--session))
      ;; Following the same key again keeps its baseline without re-reading.
      (setq screen "$ ls\ncount.c\n$ cc count.c\nerror: missing ;\n$")
      (ghost-companion-follow 'term root reader)
      (should (= reads 1))
      ;; New output does not ask for a look on its own.
      (ghost-companion-test--at 30)
      (should-not ghost-companion--process)
      (should-not (ghost-session-log ghost-companion--session))
      ;; Written just before a log entry, and never asks for a look.
      (ghost-companion-log 'note root "checked terminal")
      (should (= reads 2))
      (let ((entries (ghost-session-log ghost-companion--session)))
        (should (= (length entries) 2))
        (should (eq (ghost-log-entry-kind (nth 0 entries)) 'output))
        (should-not (ghost-log-entry-look (nth 0 entries)))
        (should (equal (ghost-log-entry-place (nth 0 entries)) "/"))
        (should (equal (ghost-log-entry-text (nth 0 entries))
                       "$ cc count.c\nerror: missing ;\n$"))
        (should (eq (ghost-log-entry-kind (nth 1 entries)) 'note)))
      (ghost-companion-test--at 60)
      (should-not ghost-companion--process)
      ;; Unchanged text writes nothing on the next trigger.
      (ghost-companion-log 'note root "still unchanged")
      (should (= reads 3))
      (should (= (length (ghost-session-log ghost-companion--session)) 3))
      ;; Written at build start and before an automatic batch.
      (setq screen "$ ls\ncount.c\n$ cc count.c\nerror: missing ;\n$ ./a.out\n42\n$")
      (with-current-buffer source
        (ghost-companion-test--wait (ghost-companion-test--start "echo built")))
      (should (= reads 4))
      ;; Output arriving after the build finished is picked up before the batch goes.
      (setq screen "$ ls\ncount.c\n$ cc count.c\nerror: missing ;\n$ ./a.out\n42\n$ ./a.out x\n0\n$")
      (let ((batch (ghost-companion-test--batch 63)))
        (should (= reads 5))
        (should (string-search "$ ./a.out\n42\n$" batch))
        (should (string-search "echo built" batch))
        (should (string-search "$ ./a.out x\n0\n$" batch))
        (should (< (string-search "$ ./a.out\n42\n$" batch)
                   (string-search "echo built" batch)))
        (should (< (string-search "echo built" batch)
                   (string-search "$ ./a.out x\n0\n$" batch)))))))

(ert-deftest ghost-companion-test-follow-catches-up-after-a-trailing-read ()
  (ghost-companion-test--with
    ;; Growing text: first read trails, second read catches up.
    (let* ((growing "$ make")
           (window "L1\nL2\nL3\nL4"))
      (ghost-companion-follow 'grow root (lambda () growing))
      (ghost-companion-follow 'win root (lambda () window))
      ;; First read trails both sources.
      (setq growing "$ make\ncc a.c\ncc b.c"
            window "L2\nL3\nL4\nL5")
      (ghost-companion-log 'note root "first")
      ;; Second read catches up on both sources.
      (setq growing "$ make\ncc a.c\ncc b.c\nld -o app\ndone"
            window "L4\nL5\nL6\nL7")
      (ghost-companion-log 'note root "second")
      (let ((outputs (seq-filter (lambda (e) (eq (ghost-log-entry-kind e) 'output))
                                 (ghost-session-log ghost-companion--session))))
        (should (equal (mapcar #'ghost-log-entry-text outputs)
                       '("cc a.c\ncc b.c"
                         "L5"
                         "ld -o app\ndone"
                         "L6\nL7")))))))

(ert-deftest ghost-companion-test-follow-resets-baseline-on-redraw-and-resize ()
  (ghost-companion-test--with
    (let ((screen "$ ls\ncount.c\n$"))
      (ghost-companion-follow 'term root (lambda () screen))
      ;; Full-screen program redraws: baseline end is gone, nothing written.
      (setq screen "#include <stdio.h>\nint main(void) {\n  return 0;\n}\n~")
      (ghost-companion-log 'note root "entered vim")
      ;; Exiting full-screen program redraws back to shell: still nothing written.
      (setq screen "$ ls\ncount.c\n$ vim count.c\n$")
      (ghost-companion-log 'note root "left vim")
      (should-not (seq-filter (lambda (e) (eq (ghost-log-entry-kind e) 'output))
                              (ghost-session-log ghost-companion--session)))
      ;; Lines added after the reset baseline are written.
      (setq screen "$ ls\ncount.c\n$ vim count.c\n$ ./a.out\n42\n$")
      (ghost-companion-log 'note root "ran program")
      ;; Resize reflows lines so baseline end is no longer found: nothing written.
      (setq screen "$ ls\ncount.c\n$ vim\ncount.c\n$ ./a.out\n42\n$")
      (ghost-companion-log 'note root "resized")
      ;; Lines added after resize are written again.
      (setq screen "$ ls\ncount.c\n$ vim\ncount.c\n$ ./a.out\n42\n$ echo ok\nok\n$")
      (ghost-companion-log 'note root "after resize")
      (let ((outputs (seq-filter (lambda (e) (eq (ghost-log-entry-kind e) 'output))
                                 (ghost-session-log ghost-companion--session))))
        (should (equal (mapcar #'ghost-log-entry-text outputs)
                       '("$ ./a.out\n42\n$"
                         "$ echo ok\nok\n$")))))))

(ert-deftest ghost-companion-test-follow-resets-baseline-on-clear ()
  (ghost-companion-test--with
    (let ((screen "$ ls\ncount.c\n$"))
      (ghost-companion-follow 'term root (lambda () screen))
      ;; Clear to empty screen writes nothing and resets baseline to "".
      (setq screen "")
      (ghost-companion-log 'note root "cleared empty")
      (should-not (seq-filter (lambda (e) (eq (ghost-log-entry-kind e) 'output))
                              (ghost-session-log ghost-companion--session)))
      ;; Lines added after clearing to empty are written.
      (setq screen "$ echo hi\nhi\n$")
      (ghost-companion-log 'note root "after empty clear")
      ;; Clear leaving only the prompt writes nothing and resets baseline to "$".
      (setq screen "$")
      (ghost-companion-log 'note root "cleared to prompt")
      ;; Command after prompt-only clear is written.
      (setq screen "$ ./a.out\n7\n$")
      (ghost-companion-log 'note root "after prompt clear")
      (let ((outputs (seq-filter (lambda (e) (eq (ghost-log-entry-kind e) 'output))
                                 (ghost-session-log ghost-companion--session))))
        (should (equal (mapcar #'ghost-log-entry-text outputs)
                       '("$ echo hi\nhi\n$"
                         "$ ./a.out\n7\n$")))))))

(ert-deftest ghost-companion-test-follow-cuts-long-output-in-the-middle ()
  (ghost-companion-test--with
    (let* ((screen "start")
           (many (mapconcat (lambda (i) (format "row-%04d %s" i (make-string 20 ?x)))
                            (number-sequence 1 200)
                            "\n")))
      (should (> (length many) ghost-companion--entry-limit))
      (ghost-companion-follow 'term root (lambda () screen))
      (setq screen (concat "start\n" many))
      (ghost-companion-log 'note root "big output")
      ;; Baseline moved to the full text, so the next line matches cleanly.
      (setq screen (concat screen "\nafter long"))
      (ghost-companion-log 'note root "follow up")
      (let ((outputs (seq-filter (lambda (e) (eq (ghost-log-entry-kind e) 'output))
                                 (ghost-session-log ghost-companion--session))))
        (should (= (length outputs) 2))
        (let ((first (ghost-log-entry-text (nth 0 outputs))))
          (should (string-prefix-p "row-0001 " first))
          (should (string-suffix-p (format "row-0200 %s" (make-string 20 ?x)) first))
          (should (string-match "\\[Omitted: \\([0-9]+\\) characters\\.\\]\n" first))
          (let ((head (substring first 0 (match-beginning 0)))
                (omitted (string-to-number (match-string 1 first)))
                (tail (substring first (match-end 0))))
            (should (= (+ (length head) omitted (length tail)) (length many)))
            (should (<= (+ (length head) (length tail)) ghost-companion--entry-limit))))
        (should (equal (ghost-log-entry-text (nth 1 outputs)) "after long"))))))

(ert-deftest ghost-companion-test-follow-tracks-two-texts-independently ()
  (ghost-companion-test--with
    (let ((sub (expand-file-name "sub" root))
          (t1 "a1")
          (t2 "b1"))
      (make-directory sub)
      (cl-letf (((symbol-function 'project-current)
                 (lambda (&rest _) (cons 'transient root))))
        (ghost-companion-follow 'first root (lambda () t1))
        (ghost-companion-follow 'second sub (lambda () t2))
        (setq t1 "a1\na2"
              t2 "b1\nb2")
        (ghost-companion-log 'note root "both")
        (setq t2 "b1\nb2\nb3")
        (ghost-companion-log 'note root "only second")
        (let ((outputs (seq-filter (lambda (e) (eq (ghost-log-entry-kind e) 'output))
                                   (ghost-session-log ghost-companion--session))))
          (should (equal (mapcar (lambda (e)
                                   (list (ghost-log-entry-place e)
                                         (ghost-log-entry-text e)))
                                 outputs)
                         '(("/" "a2")
                           ("/sub" "b2")
                           ("/sub" "b3")))))))))

(ert-deftest ghost-companion-test-follow-ends-on-nil-and-survives-reader-error ()
  (ghost-companion-test--with
    ;; Reader returning nil at the initial call is not followed.
    (let ((dead-calls 0))
      (ghost-companion-follow 'dead root (lambda () (cl-incf dead-calls) nil))
      (should (= dead-calls 1))
      (ghost-companion-log 'note root "after dead")
      (should (= dead-calls 1)))
    ;; Reader returning nil later ends the following and is not called again.
    (let ((calls 0)
          (screen "one")
          (broken-first t)
          (other "x"))
      (ghost-companion-follow 'gone root (lambda () (cl-incf calls) screen))
      (ghost-companion-follow 'broken root
                              (lambda ()
                                (if broken-first
                                    (progn (setq broken-first nil) "ok")
                                  (error "transient failure"))))
      (ghost-companion-follow 'good root (lambda () other))
      (setq screen nil
            other "x\ny")
      (ghost-companion-log 'note root "gone and broken")
      (should (= calls 2))
      ;; Following `gone' ended, so later writes never call its reader again.
      (setq other "x\ny\nz")
      (ghost-companion-log 'note root "next")
      (should (= calls 2))
      ;; Following `gone' again starts fresh with a new baseline.
      (setq screen "fresh")
      (ghost-companion-follow 'gone root (lambda () (cl-incf calls) screen))
      (should (= calls 3))
      (setq screen "fresh\nagain")
      (ghost-companion-log 'note root "resumed")
      (should (= calls 4))
      (let ((outputs (seq-filter (lambda (e) (eq (ghost-log-entry-kind e) 'output))
                                 (ghost-session-log ghost-companion--session))))
        (should (equal (mapcar #'ghost-log-entry-text outputs)
                       '("y" "z" "again")))))))

(ert-deftest ghost-companion-test-follow-enforces-scope-dismissal-and-reset ()
  (ghost-companion-test--with
    (let ((outside (make-temp-file "ghost-outside" t))
          (nested (expand-file-name "nested" root))
          (sub (expand-file-name "sub" root))
          (calls 0)
          (sub-screen "s1"))
      (make-directory nested)
      (make-directory sub)
      (unwind-protect
          (cl-letf (((symbol-function 'project-current)
                     (lambda (&rest _)
                       (cond ((file-in-directory-p default-directory nested)
                              (cons 'transient nested))
                             ((file-in-directory-p default-directory root)
                              (cons 'transient root))))))
            ;; A remote text is not followed; one outside the project, or in a
            ;; project nested in it, is, at its own origin.
            (ghost-companion-follow 'remote "/ssh:host:/src/" (lambda () (cl-incf calls) "secret"))
            (should (= calls 0))
            (ghost-companion-follow 'out outside (lambda () (cl-incf calls) "o1"))
            (ghost-companion-follow 'nest nested (lambda () (cl-incf calls) "n1"))
            (should (= calls 2))
            (should (equal (mapcar (lambda (key)
                                     (alist-get 'root (ghost-companion--follow-origin
                                                       (gethash key (ghost-session-followed
                                                                     ghost-companion--session)))))
                                   '(out nest))
                           (list (file-name-as-directory (file-truename outside))
                                 (file-name-as-directory nested))))
            ;; A followed dir that later leads elsewhere is dropped without reading.
            (ghost-companion-follow 'sub sub (lambda () (cl-incf calls) sub-screen))
            (should (= calls 3))
            (delete-directory sub)
            (make-symbolic-link outside sub)
            (setq sub-screen "s1\nsecret")
            (ghost-companion-log 'note root "after symlink")
            ;; The other two were read again, and said nothing new.
            (should (= calls 5))
            (should-not (seq-filter (lambda (e) (eq (ghost-log-entry-kind e) 'output))
                                    (ghost-session-log ghost-companion--session)))
            ;; Re-following a key at another origin starts its baseline there:
            ;; never an old screen as new activity elsewhere.
            (let ((moved-calls 0)
                  (moved-text "m1"))
              (ghost-companion-follow 'moved root (lambda () (cl-incf moved-calls) moved-text))
              (should (= moved-calls 1))
              (setq moved-text "m1\nm2")
              (ghost-companion-follow 'moved outside (lambda () (cl-incf moved-calls) moved-text))
              (should (= moved-calls 2))
              (setq moved-text "m1\nm2\nm3")
              (ghost-companion-log 'note root "after move outside")
              (should (equal (mapcar (lambda (e)
                                       (cons (ghost-log-entry-text e)
                                             (alist-get 'root (ghost-log-entry-origin e))))
                                     (seq-filter (lambda (e) (eq (ghost-log-entry-kind e) 'output))
                                                 (ghost-session-log ghost-companion--session)))
                             `(("m3" . ,(file-name-as-directory (file-truename outside)))))))
            ;; Session reset forgets every followed text.
            (let ((reset-calls 0)
                  (text "r1"))
              (ghost-companion-follow 'reset root (lambda () (cl-incf reset-calls) text))
              (should (= reset-calls 1))
              (ghost--event '((type . "snapshot") (transcript (session . "0/0") (entries . []))))
              (ghost--event '((type . "snapshot") (transcript (session . "1/0") (entries . []))))
              (setq text "r1\nr2")
              (ghost-companion-log 'note root "after reset")
              (should (= reset-calls 1)))
            ;; Dismissal forgets every followed text, and follow does nothing while dismissed.
            (let ((dismiss-calls 0)
                  (text "d1"))
              (ghost-companion-follow 'dismiss root (lambda () (cl-incf dismiss-calls) text))
              (should (= dismiss-calls 1))
              (ghost-companion-mode -1)
              (ghost-companion-follow 'while-off root (lambda () (cl-incf dismiss-calls) "off"))
              (should (= dismiss-calls 1))
              (with-current-buffer source (ghost-companion-mode 1))
              (setq text "d1\nd2")
              (ghost-companion-log 'note root "after resummon")
              (should (= dismiss-calls 1))))
        (delete-directory outside t)))))

(ert-deftest ghost-companion-test-follow-ordinary-buffer-example ()
  (ghost-companion-test--with
    (let ((buf (generate-new-buffer "*scratch-output*")))
      (unwind-protect
          (progn
            (with-current-buffer buf
              (setq default-directory root)
              (insert "ready\n")
              (ghost-companion-follow
               buf default-directory
               (lambda ()
                 (when (buffer-live-p buf)
                   (with-current-buffer buf
                     (save-restriction
                       (widen)
                       (buffer-substring-no-properties (point-min) (point-max))))))))
            (with-current-buffer buf
              (goto-char (point-max))
              (insert "count: 42\ndone\n"))
            (with-current-buffer source
              (ghost-companion-test--wait
               (ghost-companion-test--look :reply ghost-companion-test--silent)))
            (let ((batch (ghost-companion-test--file bin "observe.in")))
              (should (string-search (format "output / in %s\ncount: 42\ndone\n" ghost-companion-test--in)
                                     batch))
              (should-not (string-search "ready" batch)))
            (kill-buffer buf)
            (ghost-companion-log 'note root "after kill")
            (should (= (hash-table-count (ghost-session-followed ghost-companion--session)) 0)))
        (when (buffer-live-p buf) (kill-buffer buf))))))

(ert-deftest ghost-companion-test-follow-anchors-extended-prompt-and-ignores-reflow ()
  (ghost-companion-test--with
    ;; A single-line baseline extended with a command writes the command and output.
    (let ((screen "$"))
      (ghost-companion-follow 'term root (lambda () screen))
      (setq screen "$ make\nbuild failed\n$")
      (ghost-companion-log 'note root "from bare prompt")
      ;; Scrolling window keeping at least one whole line before the extended prompt.
      (setq screen "build failed\n$ ./a.out\n42\n$")
      (ghost-companion-log 'note root "scrolled with anchor")
      ;; Narrowing a screen so every earlier line reflows writes nothing and resets.
      (setq screen "$ echo abcdef\nabcdef\n$")
      (ghost-companion-log 'note root "narrow setup")
      (setq screen "$ ech\no abc\ndef\nabcde\nf\n$")
      (ghost-companion-log 'note root "narrowed resize")
      ;; Widening a screen so the first line unwraps writes nothing and resets.
      (setq screen "$ long\ncmd\noutput\n$")
      (ghost-companion-log 'note root "wide setup")
      (setq screen "$ long cmd\noutput\n$")
      (ghost-companion-log 'note root "widened resize")
      (let ((outputs (seq-filter (lambda (e) (eq (ghost-log-entry-kind e) 'output))
                                 (ghost-session-log ghost-companion--session))))
        (should (equal (mapcar #'ghost-log-entry-text outputs)
                       '("$ make\nbuild failed\n$"
                         "$ ./a.out\n42\n$")))))))

(ert-deftest ghost-companion-test-follow-handles-repetitive-text-in-linear-time ()
  (let* ((half (make-list 5000 "same"))
         (old (mapconcat #'identity (append half '("diff") half) "\n"))
         (new (mapconcat #'identity (append half half '("tail")) "\n"))
         (no-match-old (concat old "\nend"))
         (no-match-new (mapconcat #'identity (append half half '("other")) "\n"))
         (t0 (float-time))
         (added (ghost-companion--added old new))
         (none (ghost-companion--added no-match-old no-match-new))
         (elapsed (- (float-time) t0)))
    (should (equal added (mapconcat #'identity (append half '("tail")) "\n")))
    (should-not none)
    (should (< elapsed 2.0))))

;;;; Across workspaces

(defmacro ghost-companion-test--across (&rest body)
  "Run BODY summoned in Ken, the project at `root', with Justfiles at `jf'.
`nested' is a repository nested in Justfiles, `loose' a directory of no
project, and `main' visits Justfiles' main.c, saved with one line."
  (declare (indent 0))
  `(ghost-companion-test--with
     (let* ((jf (file-name-as-directory (file-truename (make-temp-file "ghost-jf" t))))
            (nested (expand-file-name "vendor/" jf))
            (loose (file-name-as-directory (file-truename (make-temp-file "ghost-loose" t))))
            (ghost-kb nil)
            (ghost--pinned nil)
            (main nil))
       (make-directory nested)
       (unwind-protect
           (cl-letf (((symbol-function 'project-current)
                      (lambda (&rest _)
                        (seq-some (lambda (dir)
                                    (when (file-in-directory-p default-directory dir)
                                      (cons 'transient dir)))
                                  (list nested jf root)))))
             (write-region "int main(void) {}\n" nil (expand-file-name "main.c" jf))
             (setq main (find-file-noselect (expand-file-name "main.c" jf)))
             ,@body)
         (when (buffer-live-p main)
           (with-current-buffer main (set-buffer-modified-p nil))
           (kill-buffer main))
         (delete-directory jf t)
         (delete-directory loose t)))))

(defun ghost-companion-test--origin ()
  "The workspace and KB the last `ghost observe' was sent from, as a list."
  (split-string (ghost-companion-test--file ghost-companion-test--bin "observe.origin")))

(defun ghost-companion-test--in-dir (dir)
  "How an entry's header names the workspace DIR."
  (concat " in " (abbreviate-file-name (directory-file-name dir)) "\n"))

(ert-deftest ghost-companion-test-origin-build-uses-the-invoking-buffers-kb ()
  (ghost-companion-test--across
    (with-current-buffer main
      (setq-local ghost-kb "work")
      (ghost-companion-test--type 0 "edit ")
      (ghost-companion-test--build "echo built"))
    (let ((batch (ghost-companion-test--deliver 3 :reply ghost-companion-test--silent)))
      (should (equal (ghost-companion-test--origin) (list jf "/kbs/work")))
      (should (string-search "+edit int main" batch))
      (should (string-search "echo built" batch)))))

(ert-deftest ghost-companion-test-origin-respects-environment-detachment ()
  (ghost-companion-test--across
    (with-current-buffer main
      (setenv "GHOST_KB" "work")
      (should (equal (alist-get 'kb (ghost-companion--origin jf)) "/kbs/work"))
      (setenv "GHOST_KB" "-")
      (should-not (alist-get 'kb (ghost--resolve)))
      (ghost-companion-test--wait
       (ghost-companion-test--look :reply ghost-companion-test--silent))
      (should (equal (ghost-companion-test--origin) (list jf "-"))))))

(ert-deftest ghost-companion-test-origin-recovers-after-context-fails-on-first-edit ()
  (ghost-companion-test--across
    (with-current-buffer main
      (cl-letf (((symbol-function 'process-lines) (lambda (&rest _) (error "CLI unavailable"))))
	(ghost-companion-test--type 0 "first "))
      ;; Both the workspace lookup and the file baseline must be retried.
      (should (ghost-companion--origin jf))
      (ghost-companion-test--type 1 "second ")
      (ghost-companion-test--build "echo recovered"))
    (let ((batch (ghost-companion-test--deliver 4 :reply ghost-companion-test--silent)))
      (should (string-search "+first second int main" batch))
      (should (string-search "echo recovered" batch)))))

(ert-deftest ghost-companion-test-origin-labels-automatic-builds ()
  (ghost-companion-test--with
    (with-current-buffer source (ghost-companion-test--build "echo built"))
    (ghost-companion-test--deliver 3 :reply ghost-companion-test--silent)
    (should (member "--from=Build" (split-string (ghost-companion-test--file bin "observe.args") "\n")))))

(ert-deftest ghost-companion-test-origin-keeps-a-busy-looks-file-after-switch ()
  (ghost-companion-test--across
    (with-current-buffer main
      ;; A manual look takes the pending build along, even after busy.
      (ghost-companion-test--build "echo pending")
      (ghost-companion-test--wait
       (ghost-companion-test--look :reply ghost-companion-test--busy :exit "3")))
    (with-current-buffer source
      (ghost-companion-test--deliver 10 :reply ghost-companion-test--silent))
    (let ((args (split-string (ghost-companion-test--file bin "observe.args") "\n")))
      (should (member "--from=Emacs" args))
      (should (member (concat "--file=" jf "main.c") args))
      (should (equal (ghost-companion-test--origin) (list jf "-"))))))

(ert-deftest ghost-companion-test-follows-ken-to-justfiles-and-back-on-one-summon ()
  (ghost-companion-test--across
    (switch-to-buffer source)
    (delete-other-windows)
    (let ((window (selected-window))
          (session ghost-companion--session)
          (go (expand-file-name "go" bin))
          (context-calls 0))
      ;; In Ken: an edit, and a build that ends late.
      (ghost-companion-test--type 0 "ken ")
      (let ((ken-build (ghost-companion-test--start (ghost-companion-test--gated go "ken-built"))))
        ;; To Justfiles, as `ghost-ask' selects it: the summon stays, and
        ;; nothing is scanned, sent or asked of the model.
        (switch-to-buffer main)
        (let ((lines (symbol-function 'process-lines)))
          (cl-letf (((symbol-function 'process-lines)
                     (lambda (program command)
                       (cl-incf context-calls)
                       (funcall lines program command))))
            (ghost--select)))
        (should (= context-calls 1))
        (should (equal (alist-get 'root ghost--selection) jf))
        (should ghost-companion-mode)
        (should (eq ghost-companion--session session))
        (should-not ghost-companion--process)
        ;; Only what Ken's build started with.
        (should (= (length (ghost-session-log ghost-companion--session)) 1))
        ;; An edit and a build there, which ends first.
        (ghost-companion-test--type 1 "jf ")
        (ghost-companion-test--build "echo jf-built")
        (write-region "" nil go)
        (ghost-companion-test--end ken-build))
      ;; Each entry is where it happened, whichever finished first.
      (should (equal (mapcar (lambda (entry)
                               (list (ghost-log-entry-kind entry)
                                     (alist-get 'root (ghost-log-entry-origin entry))))
                             (ghost-session-log ghost-companion--session))
                     `((change ,root) (change ,jf) (command ,jf) (command ,root))))
      (let ((log (with-current-buffer "*ghost-activity*" (buffer-string))))
        (should (string-search (ghost-companion-test--in-dir root) log))
        (should (string-search (ghost-companion-test--in-dir jf) log)))
      ;; The oldest request goes first, with Justfiles' workspace and its
      ;; entries alone; Ken's waits for its own batch.
      (let ((batch (ghost-companion-test--deliver 4 :reply ghost-companion-test--silent)))
        (should (equal (ghost-companion-test--origin) (list jf "-")))
        (should (equal (ghost-companion-test--file bin "observe.cwd")
                       (concat (directory-file-name jf) "\n")))
        (should (string-search "/main.c (includes changes not yet saved)" batch))
        (should (string-search "+jf int main(void) {}" batch))
        (should (string-search "jf-built" batch))
        (should-not (string-search "ken" batch)))
      (should (= (ghost-companion-test--position jf) 2))
      (should (= (ghost-companion-test--position) 0))
      ;; Ken's goes after the interval, and its remark shows without
      ;; taking focus.
      (switch-to-buffer main)
      (ghost-companion-test--at 13.5)
      (should-not ghost-companion--process)
      (let ((batch (ghost-companion-test--deliver 14 :reply ghost-companion-test--remark)))
        (should (equal (ghost-companion-test--origin) (list root "-")))
        (should (string-search (ghost-companion-test--line1 "" "ken ") batch))
        (should (string-search "ken-built" batch))
        (should-not (string-search "jf" batch)))
      (ghost--event `((type . "entry")
                      (entry . ,(ghost-test--entry :id 2 :kind "assistant" :text "Try x."
                                                   :toolCalls [] :workspace root))))
      (should (eq (selected-window) window))
      (should (eq (window-buffer window) main))
      (should-not (get-buffer-window "*ghost*" t))
      (should ghost--unseen)
      (should (= (ghost-companion-test--position) 2))
      ;; Back in Ken: its baseline is where the log left it.
      (switch-to-buffer source)
      (ghost--select)
      (should (equal (alist-get 'root ghost--selection) root))
      (should ghost--unseen)
      (should (eq ghost-companion--session session))
      (ghost-companion-test--type 20 "more ")
      (ghost-companion-log 'command root "$ make" t)
      (should (equal (ghost-companion-test--deliver 24 :reply ghost-companion-test--silent)
                     (concat (ghost-companion-test--change
                              20 "/count.c" (ghost-companion-test--line1 "ken " "ken more ") t)
                             "\n"
                             (format "[%s] command / in %s\n$ make\n"
                                     (ghost-companion-test--ts 20) ghost-companion-test--in)))))))

(ert-deftest ghost-companion-test-keeps-each-origin-apart-through-retries-and-trims ()
  (ghost-companion-test--across
    (let ((lost "{\"type\":\"error\",\"message\":\"lost the connection to the daemon\"}")
          (calls (lambda ()
                   (split-string (ghost-companion-test--file bin "observe.calls") "\n" t))))
      ;; Ken's batch may or may not have arrived; Justfiles asks meanwhile.
      (ghost-companion-log 'command root "ken result" t)
      (ghost-companion-test--deliver 3 :reply lost :exit "1")
      (should ghost-companion--again)
      (ghost-companion-test--at 4)
      (ghost-companion-log 'command jf "jf result" t)
      ;; The retry goes first, under its ID, from Ken, as it was.
      (let ((batch (ghost-companion-test--deliver 8 :reply ghost-companion-test--silent)))
        (should (equal batch (format "[%s] command / in %s\nken result\n"
                                     (ghost-companion-test--ts 0) ghost-companion-test--in)))
        (should (equal (ghost-companion-test--origin) (list root "-"))))
      (pcase-let ((`(,first ,second) (funcall calls)))
        (should (equal first second)))
      (should (= (ghost-companion-test--position) 1))
      (should (= (ghost-companion-test--position jf) 0))
      ;; Then Justfiles', with an ID of its own.
      (should (string-search "jf result"
                             (ghost-companion-test--deliver 18 :reply ghost-companion-test--silent)))
      (should (equal (ghost-companion-test--origin) (list jf "-")))
      (should-not (equal (nth 2 (funcall calls)) (nth 0 (funcall calls))))
      (should (= (ghost-companion-test--position jf) 1))
      ;; A failure in Ken holds nothing up in Justfiles, and Justfiles'
      ;; turned away stays for later.
      (ghost-companion-test--at 30)
      (ghost-companion-log 'command root "ken fails" t)
      (ghost-companion-test--deliver
       33 :reply "{\"type\":\"observed\",\"id\":\"o\",\"status\":\"failed\",\"failure\":{\"kind\":\"quota\",\"message\":\"out\"}}"
       :exit "1")
      (ghost-companion-log 'command jf "jf two" t)
      (should (equal (ghost-companion-test--deliver 43 :reply ghost-companion-test--busy :exit "3")
                     (format "[%s] command /%sjf two\n" (ghost-companion-test--ts 33)
                             (ghost-companion-test--in-dir jf))))
      (should (string-search "jf two" (ghost-companion-test--deliver
                                       53 :reply ghost-companion-test--silent)))
      (should-not ghost-companion-test--timers)
      (should (= (ghost-companion-test--position) 1))
      ;; Entries the log drops are counted for their own origin alone.
      (let ((ghost-companion--log-limit
             (* 3 (length (ghost-companion--format-entry
                           (car (last (ghost-session-log ghost-companion--session))))))))
        (ghost-companion-test--at 70)
        (ghost-companion-log 'note jf "jf one")
        (ghost-companion-log 'note jf "jf two")
        (ghost-companion-log 'note jf "jf three")
        (ghost-companion-log 'note jf "jf four"))
      (ghost-companion-log 'command root "ken asks" t)
      ;; Of what the log dropped, Ken's one unsent entry, its failed one, is
      ;; told to Ken; Justfiles' unsent one to Justfiles.
      (let ((batch (ghost-companion-test--deliver 73 :reply ghost-companion-test--silent)))
        (should (string-prefix-p "[Omitted: 1 earlier entry.]\n\n" batch))
        (should (string-search "ken asks" batch))
        (should-not (string-search "jf" batch)))
      (ghost-companion-log 'command jf "jf asks" t)
      (let ((batch (ghost-companion-test--deliver 83 :reply ghost-companion-test--silent)))
        (should (string-prefix-p "[Omitted: 1 earlier entry.]\n\n" batch))
        (should (string-search "jf four" batch))
        (should (string-search "jf asks" batch))
        (should-not (string-search "ken" batch))))))

(ert-deftest ghost-companion-test-looks-from-a-nested-repo-a-terminal-and-loose-files ()
  (ghost-companion-test--across
    (let* ((screen "$ ")
           (lib (progn (write-region "int lib;\n" nil (expand-file-name "lib.c" nested))
                       (find-file-noselect (expand-file-name "lib.c" nested))))
           (notes (find-file-noselect (expand-file-name "notes.txt" loose))))
      (unwind-protect
          (progn
            ;; A terminal of Justfiles, followed from its first focus.
            (ghost-companion-follow 'term jf (lambda () screen))
            (setq screen "$ make\nok\n$ ")
            ;; A look in the nested repository is of it alone: neither
            ;; Justfiles' terminal nor anything of Ken goes with it.
            (with-current-buffer lib
              (ghost-companion-test--wait
               (ghost-companion-test--look :reply ghost-companion-test--silent)))
            (should (equal (ghost-companion-test--origin) (list nested "-")))
            (let ((batch (ghost-companion-test--file bin "observe.in")))
              (should (string-search (concat "] look /" (ghost-companion-test--in-dir nested))
                                     batch))
              (should (string-search "int lib;" batch))
              (should-not (string-search "$ make" batch)))
            (should (member (concat "--file=" (expand-file-name "lib.c" nested))
                            (split-string (ghost-companion-test--file bin "observe.args") "\n")))
            ;; A look in Justfiles takes its terminal's new lines along.
            (with-current-buffer main
              (ghost-companion-test--wait
               (ghost-companion-test--look :reply ghost-companion-test--silent)))
            (should (equal (ghost-companion-test--origin) (list jf "-")))
            (let ((batch (ghost-companion-test--file bin "observe.in")))
              (should (string-search (concat "] output /" (ghost-companion-test--in-dir jf)
                                             "$ make\nok\n$ ")
                                     batch))
              (should (string-search "int main(void) {}" batch)))
            ;; A loose file is of its own directory, followed from its edit.
            (with-current-buffer notes
              (ghost-companion-test--type 20 "try x\n")
              (ghost-companion-test--wait
               (ghost-companion-test--look :reply ghost-companion-test--silent)))
            (should (equal (ghost-companion-test--origin) (list loose "-")))
            (let ((batch (ghost-companion-test--file bin "observe.in")))
              (should (string-search (concat "] change /" (ghost-companion-test--in-dir loose)
                                             "/notes.txt (includes changes not yet saved)")
                                     batch))
              (should-not (string-search "int main" batch)))
            (should (equal (mapcar (lambda (dir) (ghost-companion-test--position dir))
                                   (list nested jf loose root))
                           '(1 2 2 0))))
        (dolist (buffer (list lib notes))
          (with-current-buffer buffer (set-buffer-modified-p nil))
          (kill-buffer buffer))))))

(ert-deftest ghost-companion-test-keeps-the-summon-across-a-pin-a-kb-and-a-draft ()
  (ghost-companion-test--across
    (let (asks)
      (cl-letf (((symbol-function 'ghost--read-ask) (lambda (_prompt) "Why?"))
                ((symbol-function 'ghost--ask)
                 (lambda (&rest _)
                   (push (list (alist-get 'root ghost--selection)
                               (alist-get 'kb ghost--selection))
                         asks))))
        (with-current-buffer source
          ;; A pin for asks: asks act in Justfiles, Ken's activity stays Ken's.
          (ghost-pin-workspace jf)
          (should ghost-companion-mode)
          (ghost-ask)
          (should (equal (pop asks) (list jf nil)))
          (ghost-companion-test--type 0 "ken ")
          (ghost-companion-log 'command root "$ make" t)
          (should (equal (mapcar (lambda (entry) (alist-get 'root (ghost-log-entry-origin entry)))
                                 (ghost-session-log ghost-companion--session))
                         (list root root)))
          (ghost-pin-workspace nil)
          ;; A draft started in Justfiles is sent from there, whatever is
          ;; selected by then.
          (let ((draft (with-current-buffer main
                         (ghost-ask t)
                         (current-buffer))))
            (should (buffer-local-value 'ghost-compose-mode draft))
            (with-current-buffer draft (insert "Could that happen here?"))
            (with-current-buffer source (ghost--select))
            (should (equal (alist-get 'root ghost--selection) root))
            (with-current-buffer draft (ghost-compose-send)))
          (should (equal (pop asks) (list jf nil)))
          (should ghost-companion-mode)
          ;; Another KB: the summon stays; what waits keeps its KB, and new
          ;; activity is of the new one, sent apart.
          (ghost-switch-kb "work")
          (should ghost-companion-mode)
          (ghost-ask)
          (should (equal (pop asks) (list root "/kbs/work")))
          (ghost-companion-test--type 0 "work ")
          (ghost-companion-log 'command root "$ make work" t)
          (let ((batch (ghost-companion-test--deliver 3 :reply ghost-companion-test--silent)))
            (should (equal (ghost-companion-test--origin) (list root "-")))
            (should (string-search "$ make\n" batch))
            (should-not (string-search "$ make work" batch)))
          (let ((batch (ghost-companion-test--deliver 13 :reply ghost-companion-test--silent)))
            (should (equal (ghost-companion-test--origin) (list root "/kbs/work")))
            (should (string-search "$ make work" batch))
            ;; A file's baseline stays, and its change goes with the KB now.
            (should (string-search (ghost-companion-test--line1 "ken " "ken work ") batch))
            (should-not (string-search "+ken line 1" batch)))
          (should-not ghost-companion-test--timers))))))

(ert-deftest ghost-companion-test-keeps-progress-on-reconnect-and-skips-it-at-a-reset ()
  (ghost-companion-test--across
    (let ((go (expand-file-name "go" bin))
          (session-snapshot (lambda (id)
                              (if id
                                  (ghost-test--snapshot (ghost-test--entry :id id :kind "reset"))
                                (ghost-test--snapshot)))))
      (ghost--event (funcall session-snapshot nil))
      ;; Pending in both, and a baseline in each.
      (with-current-buffer source (ghost-companion-test--type 0 "ken "))
      (with-current-buffer main (ghost-companion-test--type 0 "jf "))
      (ghost-companion-log 'note root "ken waits")
      (ghost-companion-log 'note jf "jf waits")
      ;; Reconnecting to the same session keeps all of it.
      (let ((session ghost-companion--session))
        (kill-buffer "*ghost*")
        (accept-process-output nil 0.05)
        (should (process-live-p ghost--watch))
        (ghost--event (funcall session-snapshot nil))
        (should (eq ghost-companion--session session)))
      (with-current-buffer source (ghost-companion-test--type 1 "more "))
      (ghost-companion-log 'command root "$ make" t)
      (let ((batch (ghost-companion-test--deliver 4 :reply ghost-companion-test--silent)))
        (should (string-search "ken waits" batch))
        (should (string-search (ghost-companion-test--line1 "" "ken ") batch))
        (should (string-search (ghost-companion-test--line1 "ken " "ken more ") batch))
        (should-not (string-search "jf waits" batch)))
      ;; Builds in both, one to end after a reset.
      (let ((ken-build (with-current-buffer source
                         (ghost-companion-test--start (ghost-companion-test--gated go "ken-late"))))
            (log (with-current-buffer "*ghost-activity*" (buffer-string))))
        ;; A reset skips what waits, in every origin, and forgets every
        ;; baseline; the log shows what it showed.
        (ghost--event (funcall session-snapshot 9))
        (should ghost-companion-mode)
        (should (equal (with-current-buffer "*ghost-activity*" (buffer-string)) log))
        (should (= (hash-table-count (ghost-session-files ghost-companion--session)) 0))
        (should-not ghost-companion-test--timers)
        (should (= (ghost-companion-test--position jf)
                   (gethash (ghost-companion-test--key jf) (ghost-session-counts ghost-companion--session))))
        ;; A build of the session before is not told when it ends.
        (write-region "" nil go)
        (ghost-companion-test--end ken-build)
        (delete-file go)
        (should-not (string-search "ken-late" (with-current-buffer "*ghost-activity*"
                                                (buffer-string)))))
      ;; Next in Justfiles: a diff from the text as it was at the reset.
      (with-current-buffer main
        (ghost-companion-test--type 20 "again ")
        (ghost-companion-test--build "echo jf-built"))
      (let ((batch (ghost-companion-test--deliver 23 :reply ghost-companion-test--silent)))
        (should (equal (ghost-companion-test--origin) (list jf "-")))
        (should (string-search "-jf int main(void) {}\n+jf again int main(void) {}" batch))
        (should-not (string-search "jf waits" batch)))
      ;; Dismissed, a build that ends is not told, nor is anything followed.
      (let ((jf-build (with-current-buffer main
                        (ghost-companion-test--start (ghost-companion-test--gated go "jf-late")))))
        (ghost-companion-mode -1)
        (should-not (ghost-companion-follow 'term jf (lambda () "x")))
        (write-region "" nil go)
        (ghost-companion-test--end jf-build)
        (delete-file go)
        (should-not ghost-companion--session)
        (should-not ghost-companion-test--timers)))))

(ert-deftest ghost-companion-test-sends-from-an-ask-still-where-it-was ()
  (ghost-companion-test--across
    (let ((sub (expand-file-name "sub/" root))
          (src (expand-file-name "src/" root))
          (repos nil))
      (make-directory sub)
      (make-directory src)
      (cl-letf (((symbol-function 'project-current)
                 (lambda (&rest _)
                   (seq-some (lambda (dir)
                               (when (file-in-directory-p default-directory dir)
                                 (cons 'transient dir)))
                             (append repos (list jf root))))))
        (ghost-companion-log 'command sub "$ make in sub" t)
        (ghost-companion-log 'command src "$ make in src" t)
        ;; Since, sub became a repository of its own: its ask is not
        ;; Ken's any more, and the batch goes from where the other was.
        (push sub repos)
        (let ((batch (ghost-companion-test--deliver 3 :reply ghost-companion-test--silent)))
          (should (equal (ghost-companion-test--origin) (list root "-")))
          (should (equal (ghost-companion-test--file bin "observe.cwd")
                         (concat (directory-file-name src) "\n")))
          (should (string-search "$ make in src" batch))
          (should-not (string-search "$ make in sub" batch)))))))

(ert-deftest ghost-companion-test-sends-the-next-origin-when-a-batch-cannot-start ()
  (ghost-companion-test--across
    (let ((spawn (symbol-function 'make-process))
          (refused 0))
      (ghost-companion-log 'command root "ken asks" t)
      (ghost-companion-log 'command jf "jf asks" t)
      (cl-letf (((symbol-function 'make-process)
                 (lambda (&rest args)
                   (if (and (equal (plist-get args :name) "ghost-observe")
                            (= (cl-incf refused) 1))
                       (signal 'file-error '("Searching for program" "No such file"))
                     (apply spawn args)))))
        ;; Ken's cannot start; Justfiles' goes in the same turn.
        (let ((batch (ghost-companion-test--deliver 3 :reply ghost-companion-test--silent)))
          (should (= refused 2))
          (should (equal (ghost-companion-test--origin) (list jf "-")))
          (should (string-search "jf asks" batch))))
      ;; Ken's waits for a new ask, and goes with it.
      (should-not ghost-companion-test--timers)
      (ghost-companion-log 'command root "ken again" t)
      (let ((batch (ghost-companion-test--deliver 13 :reply ghost-companion-test--silent)))
        (should (string-search "ken asks" batch))
        (should (string-search "ken again" batch))))))

(ert-deftest ghost-companion-test-tells-a-file-with-the-kb-of-its-buffer ()
  (ghost-companion-test--across
    (with-current-buffer main
      (setq-local ghost-kb "work")
      (ghost-companion-test--type 0 "jf "))
    ;; Written when Ken asks, from a buffer of the default KB.
    (with-current-buffer source
      (ghost-companion-log 'command root "$ make" t))
    (should (equal (mapcar (lambda (entry)
                             (list (alist-get 'root (ghost-log-entry-origin entry))
                                   (alist-get 'kb (ghost-log-entry-origin entry))))
                           (ghost-session-log ghost-companion--session))
                   `((,jf "/kbs/work") (,root nil))))))

(ert-deftest ghost-companion-test-keeps-other-origins-due-when-a-look-cannot-start ()
  (ghost-companion-test--across
    (let ((spawn (symbol-function 'make-process)))
      (ghost-companion-log 'command root "ken asks" t)
      (with-current-buffer main
        (cl-letf (((symbol-function 'make-process)
                   (lambda (&rest args)
                     (if (equal (plist-get args :name) "ghost-observe")
                         (signal 'file-error '("Searching for program" "No such file"))
                       (apply spawn args)))))
          (ghost-companion-look)))
      (should-not ghost-companion--process)
      ;; Ken's still goes when its time comes.
      (let ((batch (ghost-companion-test--deliver 3 :reply ghost-companion-test--silent)))
        (should (equal (ghost-companion-test--origin) (list root "-")))
        (should (string-search "ken asks" batch))
        (should-not (string-search "look" batch))))))

(provide 'ghost-companion-test)
;;; ghost-companion-test.el ends here
