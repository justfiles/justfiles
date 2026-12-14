;;; ghost-companion-test.el --- Tests for ghost-companion.el -*- lexical-binding: t; -*-

;; Run from this directory, with ghost.el's tests too:
;;   emacs -Q --batch -L . -l ghost-companion-test.el -f ert-run-tests-batch-and-exit

;;; Code:

(require 'cl-lib)
(require 'ert)
(require 'ghost-companion)
(require 'ghost-test)

(defvar ghost-companion-test--messages nil
  "What the code under test echoed, newest first.")

(defun ghost-companion-test--program (dir)
  "A fake `ghost' in DIR.  `observe' logs its cwd, environment and stdin in DIR.
It waits for the file GHOST_TEST_WAIT names when set, then prints
GHOST_TEST_REPLY and GHOST_TEST_STDERR, and exits with GHOST_TEST_EXIT.
`watch' sleeps, or with GHOST_TEST_WATCH_EXIT fails at once."
  (let ((program (expand-file-name "ghost" dir)))
    (with-temp-file program
      (insert "#!/bin/sh\n"
              "dir=$(dirname \"$0\")\n"
              "if [ \"$1\" = watch ]; then\n"
              "  [ -n \"$GHOST_TEST_WATCH_EXIT\" ] && exit 1\n"
              "  exec sleep 30\n"
              "fi\n"
              "[ \"$1\" = observe ] || exit 0\n"
              "printf '%s\\n' \"$@\" > \"$dir/observe.args\"\n"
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

(defmacro ghost-companion-test--with (&rest body)
  "Run BODY with a fake `ghost', a project at `root' and a file of it in `source'.
The companion is summoned there, as agent ada; `bin' is the fake's directory."
  (declare (indent 0))
  `(let* ((bin (file-name-as-directory (file-truename (make-temp-file "ghost-bin" t))))
          (root (file-name-as-directory (file-truename (make-temp-file "ghost-project" t))))
          (ghost-program (ghost-companion-test--program bin))
          (ghost-root root)
          (ghost-home bin)
          (ghost-agent "ada")
          (process-environment (copy-sequence process-environment))
          (ghost-companion-mode nil)
          (ghost-companion--session nil)
          (ghost-companion--process nil)
          (ghost-selection-change-hook nil)
          (ghost-companion-test--messages nil)
          (source (find-file-noselect (expand-file-name "count.c" root))))
     (dolist (var '("GHOST_TEST_WAIT" "GHOST_TEST_REPLY" "GHOST_TEST_STDERR" "GHOST_TEST_EXIT"
                    "GHOST_TEST_WATCH_EXIT"))
       (setenv var nil))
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
                                (home . ,(getenv "GHOST_HOME")))))))))
            (with-current-buffer source
              (dotimes (i 60) (insert (format "line %d\n" (1+ i))))
              (save-buffer 0)
              (ghost-companion-mode 1))
            ;; As if the watch had connected: a look sends at once.
            (setq ghost--status '((queued . 0))
                  ghost-companion-test--messages nil)
            ,@body))
       (when (process-live-p ghost-companion--process)
         (delete-process ghost-companion--process))
       (with-current-buffer source (set-buffer-modified-p nil))
       (kill-buffer source)
       (delete-directory bin t)
       (delete-directory root t))))

(defun ghost-companion-test--look (&rest env)
  "Look from `source' with ENV, a plist of GHOST_TEST_ variables.
Return the look's process."
  (while env
    (setenv (concat "GHOST_TEST_" (upcase (substring (symbol-name (pop env)) 1)))
            (pop env)))
  (ghost-companion-look)
  ghost-companion--process)

(defun ghost-companion-test--wait (proc)
  "Wait until PROC ended and its sentinel ran."
  (let ((ended nil) (deadline (+ (float-time) 10)))
    (add-function :after (process-sentinel proc) (lambda (&rest _) (setq ended t)))
    (while (and (not ended) (< (float-time) deadline))
      (accept-process-output nil 0.05))
    (should ended)))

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
    (should (eq (car ghost-companion--session) ghost--selection))
    (should (equal (alist-get 'root ghost--selection) root))
    (should (equal (alist-get 'agent ghost--selection) "ada"))
    ;; Summoning resolved the selection, and observed nothing.
    (should-not ghost-companion--process)
    (should-not (file-exists-p (expand-file-name "observe.in" bin)))
    (should-not (get-buffer-window "*ghost*" t))
    (ghost-companion-mode -1)
    (should-not ghost-companion--session)
    (should-not (memq #'ghost-companion--selection-changed ghost-selection-change-hook))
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
                      (should-error (ghost-companion-look) :type 'user-error)
                    (kill-buffer))))))
        (delete-file outside)))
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
       (ghost-companion-test--look
        :reply "{\"type\":\"observed\",\"id\":\"o\",\"status\":\"silent\"}"))
      (should (buffer-modified-p)))
    (let ((batch (ghost-companion-test--file bin "observe.in")))
      (should (string-prefix-p
               (concat "The user invited a look in Emacs.  "
                       "From Emacs: /count.c, line 30 (unsaved changes)\n\n"
                       "The excerpt is the buffer's text, with changes not yet saved.\n\n"
                       "From /count.c, lines 10-50:\n\n```c\nline 10\n")
               batch))
      (should (string-match-p "line 29\n  n\\+\\+;\nline 30\n" batch))
      (should (string-suffix-p "line 49\n```\n" batch))
      (should-not (string-match-p "line 9\n\\|line 50" batch)))
    (should (equal (ghost-companion-test--file bin "observe.args") "observe\n--json\n"))
    (should (equal (ghost-companion-test--file bin "observe.cwd") (concat (directory-file-name root) "\n")))
    (should (equal (ghost-companion-test--file bin "observe.env") "GHOST_AGENT=ada\n"))
    (should (equal ghost-companion-test--messages '("ghost: looked, nothing to say")))
    ;; Silence shows nothing in `*ghost*', which stays hidden.
    (should-not (get-buffer-window "*ghost*" t))
    (should-not (get-buffer "*ghost*"))
    (should-not ghost--unseen)))

(ert-deftest ghost-companion-test-sends-the-region-bounded ()
  (ghost-companion-test--with
    (let ((transient-mark-mode t))
      (with-current-buffer source
        (goto-char (point-min))
        (forward-line 2)
        (push-mark (point) t t)
        (forward-line 2)
        (ghost-companion-test--wait (ghost-companion-test--look))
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
        ;; A region too long for a look is cut at a line, and says so.
        (goto-char (point-max))
        (dotimes (_ 400) (insert (make-string 79 ?x) "\n"))
        (push-mark (point-min) t t)
        (ghost-companion-test--wait (ghost-companion-test--look))
        (let ((batch (ghost-companion-test--file bin "observe.in")))
          (should (< (length batch) (+ ghost-companion--limit 400)))
          (should (string-match-p "lines 1-254:\n" batch))
          (should (string-suffix-p
                   "```\n\n[Omitted: the rest of the region, after line 254.]\n"
                   batch)))))))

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
        (ghost-companion-test--wait (ghost-companion-test--look))
        (let ((batch (ghost-companion-test--file bin "observe.in")))
          (should (string-match-p "line 51 (unsaved changes)" batch))
          (should (string-match-p "lines 43-71:\n\n```c\n\\(x\\{999\\}\n\\)\\{8\\}HERE\nline 31\n" batch))
          (should (string-suffix-p (concat "line 50\n```\n" note) batch)))
        ;; Far into one long line, the characters around point.
        (erase-buffer)
        (insert (make-string 30000 ?a) "HERE" (make-string 30000 ?b))
        (goto-char 30001)
        (ghost-companion-test--wait (ghost-companion-test--look))
        (let ((batch (ghost-companion-test--file bin "observe.in")))
          (should (string-match-p "line 1:\n\n```c\na\\{8000\\}HEREb\\{7996\\}\n```\n" batch))
          (should (string-suffix-p note batch)))))))

(ert-deftest ghost-companion-test-tells-the-outcomes-apart ()
  (ghost-companion-test--with
    (with-current-buffer source
      (pcase-dolist (`(,reply ,exit ,stderr ,said)
                     '(("{\"type\":\"observed\",\"id\":\"o\",\"status\":\"remark\",\"text\":\"Try x.\"}"
                        nil nil nil)
                       ("{\"type\":\"observed\",\"id\":\"o\",\"status\":\"silent\"}"
                        nil nil "ghost: looked, nothing to say")
                       ("{\"type\":\"observed\",\"id\":\"o\",\"status\":\"busy\"}"
                        "3" nil "ghost: busy, nothing was sent; look again when it is idle")
                       ("{\"type\":\"observed\",\"id\":\"o\",\"status\":\"failed\",\"failure\":{\"kind\":\"model\",\"message\":\"boom\"}}"
                        "1" nil "ghost: the look failed: model: boom")
                       ("{\"type\":\"error\",\"message\":\"not a request\"}"
                        "1" nil "ghost: the look failed: not a request")
                       (nil "2" "usage: ghost COMMAND"
                            "ghost: .*ghost cannot observe; upgrade the ghost CLI")
                       (nil "1" "ghost: no daemon" "ghost: the look failed: no daemon")))
        (setq ghost-companion-test--messages nil)
        (ghost-companion-test--wait
         (ghost-companion-test--look :reply reply :exit exit :stderr stderr))
        (should-not ghost-companion--process)
        ;; Nothing was drawn, so nothing is unseen.
        (should-not ghost--unseen)
        (if said
            (progn (should (= (length ghost-companion-test--messages) 1))
                   (should (string-match-p (concat "\\`" said "\\'")
                                           (car ghost-companion-test--messages))))
          (should-not ghost-companion-test--messages)))
      ;; The remark printed by `ghost observe' is not drawn: the watch draws it.
      (should-not (get-buffer "*ghost*"))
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
      (let ((proc (ghost-companion-test--look :wait (expand-file-name "go" bin))))
        (should-error (ghost-companion-look) :type 'user-error)
        (should (eq ghost-companion--process proc))
        (write-region "" nil (expand-file-name "go" bin))
        (ghost-companion-test--wait proc)))))

(ert-deftest ghost-companion-test-drops-the-outcome-of-a-dismissed-look ()
  (ghost-companion-test--with
    (with-current-buffer source
      (let* ((silent "{\"type\":\"observed\",\"id\":\"o\",\"status\":\"silent\"}")
             (first (ghost-companion-test--look :reply silent
                                                :wait (expand-file-name "one" bin)))
             (anchor (car ghost-companion--session)))
        ;; Dismissed and summoned again, with a look of its own.
        (ghost-companion-mode -1)
        (ghost-companion-mode 1)
        (should (equal (car ghost-companion--session) anchor))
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
           (proc (ghost-companion-test--look
                  :reply "{\"type\":\"observed\",\"id\":\"o\",\"status\":\"remark\",\"text\":\"Try x.\"}"
                  :wait (expand-file-name "go" bin))))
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
        (should (equal asked (list "Why?" 'ask (car ghost-companion--session))))
        (should ghost-companion-mode)))))

(ert-deftest ghost-companion-test-waits-for-the-watch-before-sending ()
  (ghost-companion-test--with
    (with-current-buffer source
      (let ((sent (expand-file-name "observe.in" bin))
            (remark "{\"type\":\"observed\",\"id\":\"o\",\"status\":\"remark\",\"text\":\"Try x.\"}"))
        ;; No watch yet: a remark in its first snapshot would go unmarked,
        ;; so the look waits for that snapshot.
        (setq ghost--status nil)
        (ghost-companion-test--look :reply remark :wait (expand-file-name "go" bin))
        (should (process-live-p ghost--watch))
        (should-not ghost-companion--process)
        (should-not (file-exists-p sent))
        (should-error (ghost-companion-look) :type 'user-error)
        (ghost--event (ghost-test--snapshot))
        (let ((proc ghost-companion--process))
          (should (process-live-p proc))
          (ghost--event `((type . "entry")
                          (entry . ,(ghost-test--entry :id 1 :kind "assistant"
                                                       :text "Try x." :toolCalls []))))
          (should ghost--unseen)
          (write-region "" nil (expand-file-name "go" bin))
          (ghost-companion-test--wait proc))
        (should (file-exists-p sent))
        (should-not ghost-companion-test--messages)
        ;; Busy by the time the watch connects: nothing is sent.
        (delete-file sent)
        (ghost--stop-watch)
        (ghost-companion-look)
        (ghost--event '((type . "snapshot") (transcript (entries . []))
                        (status (busy . t) (queued . 0))))
        (should-not ghost-companion--process)
        (should (equal ghost-companion-test--messages
                       '("ghost: busy, nothing was sent; look again when it is idle")))
        ;; Dismissed while it waits: nothing is sent.
        (ghost--stop-watch)
        (ghost-companion-look)
        (ghost-companion-mode -1)
        (ghost-companion-mode 1)
        (ghost--event (ghost-test--snapshot))
        (should-not ghost-companion--process)
        (should-not (file-exists-p sent))
        ;; Reset since the look: nothing is sent into the new session.
        (ghost--stop-watch)
        (setq ghost-companion-test--messages nil)
        (ghost-companion-look)
        (let ((at (lambda (seconds)
                    (format-time-string "%FT%T.%3NZ" (time-add nil seconds) t))))
          (ghost--event (ghost-test--snapshot
                         (ghost-test--entry :id 1 :kind "reset" :at (funcall at -60))
                         (ghost-test--entry :id 2 :kind "reset" :at (funcall at 1)))))
        (should-not ghost-companion--process)
        (should-not (file-exists-p sent))
        (should (equal ghost-companion-test--messages
                       '("ghost: a new session began; the look was not sent")))
        ;; The watch it waits for ends without a snapshot: a later watch
        ;; does not send it.
        (ghost--stop-watch)
        (setenv "GHOST_TEST_WATCH_EXIT" "1")
        (ghost-companion-look)
        (let ((watch ghost--watch))
          (while (process-live-p watch) (accept-process-output watch 0.05)))
        (setenv "GHOST_TEST_WATCH_EXIT" nil)
        (ghost--ensure-watch)
        (ghost--event (ghost-test--snapshot))
        (should-not ghost-companion--pending)
        (should-not ghost-companion--process)
        (should-not (file-exists-p sent))
        ;; A reset before the look does not hold it back.
        (ghost--stop-watch)
        (ghost-companion-look)
        (ghost--event (ghost-test--snapshot
                       (ghost-test--entry :id 1 :kind "reset"
                                          :at (format-time-string "%FT%T.%3NZ" (time-add nil -60) t))))
        (should (process-live-p ghost-companion--process))
        (ghost-companion-test--wait ghost-companion--process)
        (should (file-exists-p sent))
        ;; A watch that cannot start.
        (ghost--stop-watch)
        (setq ghost-companion-test--messages nil)
        (let ((ghost-program (expand-file-name "missing" bin)))
          (ghost-companion-look))
        (should-not ghost-companion--pending)
        (should (string-match-p "\\`ghost: cannot look: .*missing is unavailable"
                                (car ghost-companion-test--messages)))))))

(ert-deftest ghost-companion-test-keeps-a-hidden-watch-for-the-remark ()
  (ghost-companion-test--with
    (with-current-buffer source
      (let ((ghost-watch-idle-time 300))
        (ghost--ensure-watch)
        (setq ghost--status '((queued . 0)))
        ;; Its idle time nearly up as the look goes out.
        (cancel-timer ghost--idle-timer)
        (setq ghost--idle-timer (run-at-time 1 nil #'ghost--idle))
        (let ((old ghost--idle-timer)
              (proc (ghost-companion-test--look :wait (expand-file-name "go" bin))))
          (should-not (memq old timer-list))
          (should (memq ghost--idle-timer timer-list))
          (should (> (float-time (time-subtract (timer--time ghost--idle-timer) nil)) 200))
          (write-region "" nil (expand-file-name "go" bin))
          (ghost-companion-test--wait proc))))))

(ert-deftest ghost-companion-test-is-dismissed-before-a-new-watch-starts ()
  (ghost-companion-test--with
    (cl-letf (((symbol-function 'ghost--visible-p) (lambda () t))
              ((symbol-function 'ghost--ensure-watch) (lambda () (error "No watch"))))
      (should-error (ghost--activate (cons '(agent . "bob") ghost--selection))))
    (should-not ghost-companion-mode)
    (with-current-buffer source
      (should-error (ghost-companion-look) :type 'user-error))
    (should-not ghost-companion--process)))

(provide 'ghost-companion-test)
;;; ghost-companion-test.el ends here
