;;; ghost-quick.el -*- lexical-binding: t; -*-

(require 'ghost)

(defvar ghost--quick-answer nil
  "The text of the newest quick answer, for `ghost-quick-copy'.")

(defvar ghost--quick-entry 1
  "In `*ghost quick*', where the newest entry starts.")

;;;; Quick commands

;;;###autoload
(defmacro ghost-define-command (name prompt &rest options)
  "Define NAME as a command that asks the model PROMPT about some text.
The text is the active region, else a line read in the minibuffer that
defaults to the symbol at point.  The ask is a `ghost quick': one
completion outside the conversation, with PROMPT as its system prompt.
The answer shows in the echo area.  With a prefix argument, PROMPT and
the text go to the ghost itself instead, as `ghost-ask' sends them.

OPTIONS are keywords: `:model' and `:effort' name the model and the
reasoning effort, over `ghost-quick-model' and `ghost-quick-effort';
`:doc' is the docstring.

  (ghost-define-command ghost-explain
    \"Explain the word, then use it in three sentences.\"
    :effort \"low\")"
  (declare (indent defun))
  `(defun ,name (&optional to-ghost)
     ,(or (plist-get options :doc)
          (if (stringp prompt)
              (concat "Ask the model: " prompt
                      "\n\nWith TO-GHOST, ask the ghost itself.  "
                      "See `ghost-define-command'.")
            "A command of `ghost-define-command'."))
     (interactive "P")
     (ghost--quick-command ,prompt to-ghost
                           ,(plist-get options :model)
                           ,(plist-get options :effort))))

(defun ghost--quick-command (prompt to-ghost model effort)
  "Ask PROMPT about the region, or about a line read in the minibuffer.
A quick ask with MODEL and EFFORT, answered in the echo area; with
TO-GHOST, an ask to the ghost that joins PROMPT and the text."
  (ghost--select)
  (let* ((selection ghost--selection)
         (region (and (use-region-p)
                      (buffer-substring-no-properties (region-beginning)
                                                      (region-end))))
         (default (unless region (thing-at-point 'symbol t)))
         (text (string-trim
                (or region
                    (read-string (format-prompt "Ask about" default)
                                 nil 'ghost-history default)))))
    (deactivate-mark)
    (when (string-empty-p text) (user-error "Nothing to ask"))
    (ghost--restore selection)
    (if to-ghost
        (ghost--ask (ghost--join prompt text) default-directory 'ask
                    (ghost-context))
      (message "ghost: thinking…")
      (let ((name (ghost--name)))
        (ghost--quick text prompt
                      (lambda (answer html)
                        (let ((ghost--name name))
                          (ghost--quick-answer text answer html)))
                      model effort)))))

(defun ghost--quick (text system callback &optional model effort)
  "Run `ghost quick' on TEXT with the SYSTEM prompt; call CALLBACK with the answer.
CALLBACK gets the answer and, with `ghost-render-markdown', its HTML.
MODEL and EFFORT, else `ghost-quick-model' and `ghost-quick-effort', go
along when set."
  (let ((default-directory (ghost--local-dir default-directory))
        (process-environment (ghost--environment ghost--selection))
        (model (or model ghost-quick-model))
        (effort (or effort ghost-quick-effort)))
    (make-process
     :name "ghost-quick"
     :command `(,ghost-program "quick" "--json"
                               ,@(and system (list "--system" system))
                               ,@(and model (list "--model" model))
                               ,@(and effort (list "--effort" effort))
                               ,@(and (ghost--html-p) '("--html"))
                               "--" ,text)
     :connection-type 'pipe
     :coding 'utf-8
     :noquery t
     :filter (lambda (proc chunk)
               (ghost--lines proc chunk
                             (lambda (line)
                               (ghost--quick-line proc line callback))))
     :sentinel (lambda (proc _event)
                 (unless (process-live-p proc) (ghost--failed proc))))))

(defun ghost--quick-line (proc line callback)
  "Handle one LINE of the quick PROC: its answer goes to CALLBACK."
  (cond
   ((string-prefix-p "{\"type\":\"quick\"" line)
    (process-put proc 'ghost-settled t)
    (let-alist (ghost--parse line) (funcall callback .text .html)))
   ((string-prefix-p "{\"type\":\"error\"" line)
    (process-put proc 'ghost-settled t)
    (message "ghost: %s" (alist-get 'message (ghost--parse line))))
   ((not (string-prefix-p "{" line))
    (process-put proc 'ghost-stderr (string-remove-prefix "ghost: " line)))))

;;;; The quick log

(defvar-keymap ghost-quick-mode-map
  :parent special-mode-map
  "y" #'ghost-quick-copy)

(define-derived-mode ghost-quick-mode special-mode "Ghost-Quick"
  "The log of quick asks: each one's text and answer, newest at the end.
\\{ghost-quick-mode-map}"
  (visual-line-mode 1))

(defvar-keymap ghost-quick-echo-map
  :doc "Keys live right after a quick answer is echoed; others pass through."
  "M-RET" #'ghost-quick-show
  "M-w" #'ghost-quick-copy)

(defun ghost--quick-answer (text answer &optional html)
  "Log TEXT and ANSWER in `*ghost quick*'; echo ANSWER, or show a long one there.
With HTML, ANSWER is drawn from it.  After an echo, `ghost-quick-echo-map'
is live for one key."
  (setq ghost--quick-answer answer)
  (with-current-buffer (ghost--quick-buffer)
    (let ((inhibit-read-only t))
      (goto-char (point-max))
      (unless (bobp) (insert "\n"))
      (setq ghost--quick-entry (point))
      (ghost--ask-entry nil nil text)
      (ghost--label nil (ghost--name) nil)
      (ghost--text answer html)))
  (let ((shown (if html (ghost--shr html) answer)))
    (if (ghost--fits-echo-p shown)
        (progn (message "%s" shown)
               (set-transient-map ghost-quick-echo-map))
      (ghost--quick-display))))

(defun ghost--fits-echo-p (text)
  "Non-nil when TEXT fits the echo area, as `display-message-or-buffer' judges it."
  (let ((lines (with-temp-buffer
                 (insert text)
                 (count-screen-lines (point-min) (point-max) nil
                                     (minibuffer-window))))
        (height (cond ((not resize-mini-windows) 1)
                      ((floatp max-mini-window-height)
                       (* (frame-height) max-mini-window-height))
                      ((integerp max-mini-window-height) max-mini-window-height)
                      (t 1))))
    (<= lines (max 1 height))))

(defun ghost--quick-buffer ()
  "The `*ghost quick*' buffer, made when there is none."
  (or (get-buffer "*ghost quick*")
      (with-current-buffer (get-buffer-create "*ghost quick*")
        (ghost-quick-mode)
        (setq ghost--quick-entry 1)
        (current-buffer))))

(defun ghost--quick-display ()
  "Show `*ghost quick*' with its newest entry at the top of the window.
`display-buffer-alist' decides where it shows."
  (let* ((buffer (ghost--quick-buffer))
         (window (display-buffer buffer))
         (start (with-current-buffer buffer
                  (min ghost--quick-entry (point-max)))))
    (when window
      (set-window-start window start)
      (set-window-point window start))))

;;;###autoload
(defun ghost-quick-show ()
  "Show `*ghost quick*', the log of quick asks, or hide it when it shows."
  (interactive)
  (let ((windows (and (get-buffer "*ghost quick*")
                      (get-buffer-window-list "*ghost quick*" nil t))))
    (if windows
        (dolist (window windows) (quit-window nil window))
      (ghost--quick-display))))

(defun ghost-quick-copy ()
  "Copy the newest quick answer."
  (interactive)
  (unless ghost--quick-answer (user-error "No quick answer yet"))
  (kill-new ghost--quick-answer)
  (message "Copied the quick answer"))

(provide 'ghost-quick)
