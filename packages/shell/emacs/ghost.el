;;; ghost.el --- Talk to the ghost from Emacs -*- lexical-binding: t; -*-

;; Package-Requires: ((emacs "29.1"))
;; Keywords: tools

;;; Commentary:

;; A thin wrapper over the `ghost' CLI.  Every ask is a `ghost ask --json --reply-only'
;; process run from `default-directory', and `*ghost*' is drawn from one
;; `ghost watch --json'.  Starting the daemon, retrying a lost connection and
;; mapping the cwd to the Volume are the CLI's.
;;
;; Each home and agent has one conversation, shared with the CLI.  The
;; workspace and KB of the buffer an ask comes from are only where it acts:
;; switching project or KB keeps `*ghost*', its watch and its unseen mark.
;; The buffer is a view and the minibuffer is the input:
;;
;;   `ghost-switch-agent' choose a persona, retained across projects.
;;   `ghost-switch-kb'    choose a KB or detach it with -.
;;   `ghost-pin-workspace' override the current project or directory.
;;   `ghost-open-agent', `ghost-open-workspace', `ghost-open-kb' visit each.
;;   `ghost-open-history' browse this shell's transcripts in Dired.
;;   `ghost-journal'      read the selected agent's diary across shells.
;;   `ghost-ask'          ask from any buffer; with an active region, the ask
;;                        carries it.  With C-u, compose it in a buffer.
;;   `ghost-ask-insert'   the same, with the answer inserted at point.
;;   `ghost-steer'        send to the turn in progress instead of queueing.
;;   `ghost-abort'        stop the turn in progress.
;;   `ghost-new'          start a new session with a handoff.
;;   `ghost-transcript'   show or hide `*ghost*'.
;;   `ghost-voice-mode'   play soft blips as visible replies stream (macOS).
;;   `ghost-context-usage' show starting token counts and model capacity.
;;   `ghost-clear'        hide what `*ghost*' shows so far, also after a
;;                        restart; the ghost keeps it.  With C-u, show it.
;;
;; Every ask carries, beside its text, a line about where it was asked
;; from: `ghost-context', which says the file and line, or the buffer.  The
;; region follows it, when there is one.  Methods for other modes say more,
;; dispatched on the major mode; this one, built in, names the repository:
;;
;;   (cl-defmethod ghost-context (&context (major-mode magit-mode))
;;     (format "From Emacs: magit, the git repository %s, branch %s"
;;             (ghost--where (directory-file-name (magit-toplevel)))
;;             (magit-get-current-branch)))
;;
;; `*ghost*' draws the context dimmed under the ask, the region folded:
;; TAB unfolds it.  The highlighted time marks the newest message.
;; The mode line shows whether the companion is on.
;;
;; With `ghost-render-markdown', answers are drawn from their Markdown: the
;; CLI turns it into HTML, and shr draws that.
;;
;; An optional animated room fills the tab line, with live status in the header below.
;; In a graphical sidebar, asks use a temporary minibuffer-only child
;; frame under the transcript.  At full width the usual minibuffer fits.
;;
;; ghost-companion.el, beside this file, summons the ghost to a project
;; and invites it to look; see its commentary.
;;
;; `ghost-define-command' defines commands that use the model as a function,
;; through `ghost quick': one completion outside the conversation, with the
;; command's prompt as the system prompt.  The answer is echoed, and kept in
;; `*ghost quick*', which `ghost-quick-show' shows; a long one shows there
;; at once.

;;; Code:

(require 'cl-lib)
(require 'face-remap)
(require 'project)
(require 'iso8601)
(require 'seq)
(require 'ghost-render)
(require 'ghost-sprite)
(require 'ghost-appearance)
(require 'subr-x)
(require 'svg)
(require 'text-property-search)

(defgroup ghost nil
  "The ghost, through its CLI."
  :group 'tools
  :prefix "ghost-")

(defcustom ghost-program "ghost"
  "The `ghost' program."
  :type 'string)

(defcustom ghost-root "~/files"
  "Current workspace for transcript paths.  Use `ghost-pin-workspace' to override."
  :type 'directory)

(defcustom ghost-watch-idle-time 300
  "Seconds `*ghost*' stays hidden and quiet before Emacs ends its watch.
The watch is a client and keeps the daemon up; once it ends, the daemon
exits after its own idle period, and the next ask starts both again.
`ghost-keep-watch-functions' may keep it for longer."
  :type 'number)

(defcustom ghost-window-side 'right
  "The side of the frame `*ghost*' shows on, as a sidebar or at the bottom.
An entry for it in `display-buffer-alist' takes precedence."
  :type '(choice (const right) (const left) (const bottom)))

(defcustom ghost-window-size 0.35
  "The size of the `*ghost*' side window, as a fraction of the frame.
Its width as a sidebar, its height at the bottom; a whole number is
columns or lines instead."
  :type 'number)

(defcustom ghost-quick-model nil
  "The model of quick commands, an id on the ghost's provider; nil for the ghost's.
A command's `:model' takes precedence; see `ghost-define-command'."
  :type '(choice (const :tag "The ghost's model" nil) string))

(defcustom ghost-quick-effort nil
  "The reasoning effort of quick commands; nil for the ghost's setting.
A command's `:effort' takes precedence; see `ghost-define-command'."
  :type '(choice (const :tag "The ghost's setting" nil)
                 (const "minimal") (const "low") (const "medium")
                 (const "high") (const "xhigh") (const "max")))

(defcustom ghost-render-markdown t
  "Non-nil draws answers from their Markdown, as HTML through shr.
It needs Emacs built with libxml2.  A change shows in the next watch:
kill `*ghost*' to draw it again."
  :type 'boolean)

(defcustom ghost-clear-file (locate-user-emacs-file "ghost-clear")
  "The file that keeps the id of the newest entry `ghost-clear' hid."
  :type 'file)

(defcustom ghost-notify-functions nil
  "Functions called with an answer that arrived while `*ghost*' was hidden.
Each gets the transcript entry as an alist, with `text' holding the
answer; use it for a system notification."
  :type 'hook)

(defcustom ghost-voice-volume 0.5
  "Playback volume for `ghost-voice-mode', from zero to one."
  :type 'number)

(defcustom ghost-spinner "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"
  "The frames of the spinner on the activity line, one per character.
Nil keeps the line still, with only its time counting."
  :type '(choice (string :tag "Frames") (const :tag "None" nil)))

(defcustom ghost-avatar 'scene
  "How `*ghost*' shows the agent's avatar.
`scene' shows the agent's configured character and room in graphical
Emacs, falling back to `portrait'.  Use `ghost-select-scene' to save
a room per agent.
`portrait' shares a large image between the tab and header lines.
`compact' and `banner' keep a single row with a small or larger
image on the right.  Nil keeps a single row without an image.
In the selected agent directory, portrait falls back to `sprites.png' with
`sprites.json' when available.  Otherwise it uses `avatar.png', as
do compact and banner.  Use `ghost-reload-appearance' to reload the files."
  :type '(choice (const scene) (const portrait) (const compact) (const banner) (const :tag "None" nil))
  :set #'set-default)

(defface ghost-agent-name '((t :inherit ghost-label :height 1.26))
  "The name beside the portrait.")

(defface ghost-model '((t :inherit font-lock-doc-face))
  "The model in the transcript header.")

(defface ghost-token-count '((t :inherit font-lock-variable-name-face :weight bold))
  "The input token count in the transcript header.")

(defface ghost-time '((t :inherit shadow))
  "The time of a transcript entry.")

(defface ghost-you '((t :inherit font-lock-keyword-face :weight bold))
  "The `you ›' label.")

(defface ghost-ask
  '((((background dark)) :background "gray15" :extend t)
    (t :background "gray93" :extend t))
  "An ask in the transcript, its label and text, to set it off from answers.")

(defface ghost-label '((t :inherit font-lock-function-name-face :weight bold))
  "The `ghost ›' label.")

(defface ghost-latest-time '((t :inherit ghost-label :inverse-video t))
  "The time of the newest message in the transcript.")

(defface ghost-dialogue
  '((((background light)) :foreground "#fff8e1" :background "#16244d" :extend t)
    (t :background "#16244d" :extend t))
  "The latest reply in the transcript.")

(defface ghost-dialogue-edge '((t :foreground "#fff8e1"))
  "The sides of the latest reply.")

(defface ghost-mark '((t :inherit warning))
  "The mark on an entry that is not an answer to an ask.")

(defface ghost-call '((t :inherit shadow))
  "A folded tool call.")

(defface ghost-error '((t :inherit error))
  "A failed answer or tool call.")

(defface ghost-rule '((t :inherit shadow :strike-through t))
  "The rule where the session changed.")

(defface ghost-reply-rule '((t :inherit vertical-border :strike-through t))
  "The thin rule between consecutive replies.")

(defface ghost-busy '((t :inherit warning))
  "The mode-line lighter while the ghost is busy.")

(defface ghost-activity '((t :inherit shadow))
  "The activity line: what the ghost is doing, at the end of `*ghost*'.")

(defface ghost-done '((t :inherit success))
  "The line at the end of `*ghost*' that says the turn is done.")

(defface ghost-unseen '((t :inherit success :weight bold))
  "The mode-line lighter when an answer arrived while `*ghost*' was hidden.")

(defvar ghost-history nil
  "Asks read in the minibuffer.")

(defvar ghost--watch nil
  "The `ghost watch --json' process.")

(defvar ghost--status nil
  "The latest status from the watch, an alist; nil without a watch.")

(defvar ghost--unseen nil
  "Non-nil when an answer arrived while `*ghost*' was hidden.")

(defvar ghost--idle-timer nil
  "Ends the watch once `*ghost*' was hidden for `ghost-watch-idle-time'.")

(defvar ghost--restart-timer nil
  "Starts the watch again after it lost its daemon.")

(defvar ghost--asks 0
  "How many `ghost ask' processes are running.")

(defvar ghost--partial nil
  "In `*ghost*', where the answer being written starts; nil when none is.")

(defvar ghost--calls (make-hash-table :test #'equal)
  "In `*ghost*', the overlay of each shown tool call's body, by call id.")

(defvar ghost--answering nil
  "Non-nil while the entries coming in answer an ask.")

(defvar ghost--last-answer nil
  "The text of the newest answer, for `ghost-copy-answer'.")

(defvar-local ghost--latest-time nil
  "Overlay highlighting the newest visible message's timestamp.")

(defvar-local ghost--dialogue nil
  "Overlay framing the latest reply, including one still streaming.")

(defvar ghost--prompting nil
  "The frame where Ghost is reading an ask, or nil.")

(defvar ghost--sending nil
  "Non-nil from an ask until the ghost takes it up or the ask ends.")

(defvar ghost--running nil
  "The tools running in the turn, as (CALL-ID . NAME), newest first.")

(defvar ghost--activity nil
  "What the ghost is doing, as (LABEL . SINCE); nil when it is not.")

(defvar ghost--activity-overlay nil
  "In `*ghost*', the overlay at the end that shows `ghost--activity'.")

(defvar ghost--activity-timer nil
  "Redraws the activity line while there is a `ghost--activity'.")

(defvar ghost--turn nil
  "The ghost's turn as (START . END), END nil while it goes on; nil before one.")

(defvar ghost--name nil
  "The agent's name, from `ghost name'; nil until asked.")

(defvar ghost--avatar nil
  "The header line's avatar as (MODE . IMAGE), IMAGE nil without the file.
Built for the `ghost-avatar' MODE, and again after the watch starts.")

(defvar ghost--sprite nil
  "Optional sprite sheet for the cached portrait or scene.")

(defvar ghost--sprite-timer nil
  "One-shot timer for the next sprite frame, independent of the spinner.")

(defvar ghost--sprite-cue nil
  "Last expression name in the current reply, or nil.")

(defvar ghost--sprite-reply nil
  "The foreground turn that delivered a final answer, for the done pose.")

(defconst ghost--portrait-size 96
  "Width and height in pixels of the two equal portrait slices together.")

(defvar ghost--mark nil
  "The id of the newest entry `ghost-clear' hid; nil when none is hidden.
Read from `ghost-clear-file' when the watch starts.")

(defvar ghost--last-id nil
  "The id of the newest entry `*ghost*' was drawn from; nil before one.")

;;;; Selection

(defcustom ghost-home (or (getenv "GHOST_HOME") "~/.ghost")
  "Directory containing the user profile, agents and settings."
  :type 'directory)

(defcustom ghost-agent nil
  "Selected agent ID, or nil for the shell default."
  :type '(choice string (const nil)))

(defcustom ghost-kb nil
  "KB name, directory, \"-\" to detach, or nil for the workspace default."
  :type '(choice string (const nil)))

(defvar ghost--pinned nil)
(defvar ghost--selection nil
  "The selection last resolved: the conversation `*ghost*' shows, of its
home and agent, and the workspace and KB the last command acted in.")
(defvar ghost-selection-change-hook nil
  "Run when `*ghost*' switches to another conversation, of `ghost--selection'.
Not for another workspace or KB alone.  It runs before the new watch
starts, which may fail.")
(defvar ghost--selection-key nil)
(defvar ghost--session-id nil)
(defvar ghost-keep-watch-functions nil
  "Called without arguments when a hidden, quiet `*ghost*' would end its watch.
The watch stays while one of them returns non-nil.")
(defvar ghost-snapshot-functions nil
  "Run with the transcript of each snapshot the watch brings, once drawn.
One comes as a watch connects, and after a reset or a compaction.")
(defvar-local ghost--draft-selection nil)

(defun ghost--workspace ()
  "Resolve the source project, keeping transcript and compose buffers anchored."
  (cond (ghost--draft-selection (alist-get 'root ghost--draft-selection))
        ((and (derived-mode-p 'ghost-transcript-mode) ghost--selection)
         (alist-get 'root ghost--selection))
        (ghost--pinned ghost--pinned)
        ((file-remote-p default-directory) (user-error "Pin a local Ghost workspace first"))
        (t (or (when-let* ((project (project-current nil)))
                 (project-root project))
               default-directory))))

(defun ghost--environment (&optional selection)
  "Give every subprocess the same SELECTION, including its resolved KB."
  (let ((process-environment (copy-sequence process-environment)))
    (setenv "GHOST_HOME" (expand-file-name (or (alist-get 'home selection) ghost-home)))
    (when-let* ((base (alist-get 'base selection))) (setenv "GHOST_SHELL_DIR" base))
    (when-let* ((agent (or (alist-get 'agent selection) ghost-agent)))
      (setenv "GHOST_AGENT" agent))
    (when (or selection ghost-kb)
      (setenv "GHOST_KB" (if selection (or (alist-get 'kb selection) "-") ghost-kb)))
    (setenv "GHOST_KB_ID" (alist-get 'kbName selection))
    (setenv "GHOST_WORKSPACE" (or (alist-get 'root selection) (expand-file-name ghost-root)))
    process-environment))

(defun ghost--context-key ()
  "Cache key for `ghost context' in the effective subprocess environment."
  (let* ((home (getenv "GHOST_HOME"))
	 (attrs (file-attributes (expand-file-name "settings.json" home))))
    ;; Reading the settings can change their access time.
    (list (getenv "GHOST_WORKSPACE") home (getenv "GHOST_AGENT") (getenv "GHOST_KB")
	  (getenv "GHOST_SHELL_DIR") (file-attribute-modification-time attrs)
	  (file-attribute-status-change-time attrs))))

(defun ghost--context ()
  "Read the selection for the current subprocess environment."
  (let ((selection (ghost--parse (car (process-lines ghost-program "context")))))
    (unless (alist-get 'runtime selection)
      (user-error "Upgrade the ghost CLI for workspace support"))
    selection))

(defun ghost--resolve-with-key ()
  "Ask the CLI for canonical paths when the selection or settings change."
  (if ghost--draft-selection
      (cons nil ghost--draft-selection)
    (let* ((ghost-root (file-truename (ghost--workspace)))
	   (default-directory (file-name-as-directory ghost-root))
	   (process-environment (ghost--environment))
	   (key (ghost--context-key)))
      (cons key (if (and ghost--selection (equal key ghost--selection-key))
		    ghost--selection
		  (ghost--context))))))

(defun ghost--resolve ()
  (cdr (ghost--resolve-with-key)))

(defun ghost--conversation (selection)
  "The conversation SELECTION addresses, of its home and agent, or nil."
  (alist-get 'runtime selection))

(defun ghost--same-conversation-p (selection)
  "Non-nil when SELECTION addresses the conversation `*ghost*' shows."
  (equal (ghost--conversation selection) (ghost--conversation ghost--selection)))

(defun ghost--select-resolved (resolved)
  (setq ghost--selection-key (car resolved))
  (ghost--activate (cdr resolved)))

(defun ghost--activate (selection)
  "Act in SELECTION, switching views when it is another conversation.
Another workspace or KB of the same conversation keeps the view.
Outstanding asks are never aborted."
  (cond
   ((equal ghost--selection selection))
   ((ghost--same-conversation-p selection)
    (setq ghost--selection selection
          ghost-root (file-name-as-directory (alist-get 'root selection)))
    (force-mode-line-update t))
   (t
    (let ((visible (ghost--visible-p)))
      (setq ghost--asks 0 ghost--sending nil ghost--unseen nil)
      (ghost--killed)
      (ghost--seen)
      (setq ghost--selection selection
            ghost--name nil ghost--mark nil ghost--activity-overlay nil
            ghost-root (file-name-as-directory (alist-get 'root selection)))
      (run-hooks 'ghost-selection-change-hook)
      (when-let* ((buffer (get-buffer "*ghost*")))
        (with-current-buffer buffer
	  (setq default-directory ghost-root)
          (let ((inhibit-read-only t)) (erase-buffer))
          (remove-overlays)))
      (ghost--install-lighter)
      (when visible (ghost--ensure-watch))
      (force-mode-line-update t)))))

(defun ghost--restore (selection)
  "Return to a draft's original SELECTION without changing the user's defaults."
  (unless (equal selection ghost--selection)
    (setq ghost--selection-key nil)
    (ghost--activate selection)))

(defun ghost--select ()
  "Follow the source buffer before starting a command."
  (unless (and ghost--selection (derived-mode-p 'ghost-transcript-mode))
    (ghost--select-resolved (ghost--resolve-with-key))))

(defun ghost--selection-label ()
  (let-alist ghost--selection
    (string-join (list .agent (file-name-nondirectory (directory-file-name .root))
                       (or .kbName (and .kb (file-name-nondirectory .kb)) "no KB"))
                 " · ")))

(defun ghost--switch (symbol value)
  "Validate VALUE for SYMBOL before switching the active view."
  (let ((resolved (cl-progv (list symbol) (list value)
                     (let ((ghost--draft-selection nil)
                           (ghost--selection (unless (eq symbol 'ghost--pinned)
                                              ghost--selection)))
		       (ghost--resolve-with-key)))))
    (set symbol value)
    (ghost--select-resolved resolved)
    (message "Ghost: %s" (ghost--selection-label))))

;;;###autoload
(defun ghost-switch-agent (agent)
  "Choose AGENT from the directories under Ghost home."
  (interactive
   (let ((dir (expand-file-name "agents" ghost-home)))
     (list (completing-read "Agent: "
                            (when (file-directory-p dir)
                              (seq-filter (lambda (id) (file-directory-p (expand-file-name id dir)))
                                          (directory-files dir nil "^[^.]")))))))
  (ghost--switch 'ghost-agent agent))

;;;###autoload
(defun ghost-switch-kb (kb)
  "Select KB by name or directory, - for none, empty for the default."
  (interactive
   (let* ((file (expand-file-name "settings.json" ghost-home))
          (settings (when (file-readable-p file)
                      (with-temp-buffer
                        (insert-file-contents file)
                        (json-parse-buffer :object-type 'alist))))
          (names (mapcar (lambda (pair) (symbol-name (car pair))) (alist-get 'kbs settings))))
     (list (completing-read "KB (name, directory, - for none, empty for default): "
                            (cons "-" names)))))
  (ghost--switch 'ghost-kb
                 (cond ((string-empty-p kb) nil)
                       ((string-match-p "/" kb) (expand-file-name kb))
                       (t kb))))

;;;###autoload
(defun ghost-pin-workspace (dir)
  "Pin Ghost to DIR.  With a prefix, follow projects again."
  (interactive (list (unless current-prefix-arg (read-directory-name "Pin workspace: "))))
  (ghost--switch 'ghost--pinned (and dir (expand-file-name dir))))

;;;###autoload
(defun ghost-open-agent ()
  "Open the selected agent's directory in Dired."
  (interactive)
  (ghost--select)
  (let-alist ghost--selection
    (let ((dir (expand-file-name (concat "agents/" .agent) .home)))
      (make-directory dir t)
      (dired dir))))

(defun ghost--inspect (&rest args)
  "Read fresh CLI output for ARGS without switching the live conversation."
  (let* ((selection (or ghost--draft-selection
			(and (derived-mode-p 'ghost-transcript-mode) ghost--selection)))
	 (ghost-root (file-truename (ghost--workspace)))
	 (default-directory (file-name-as-directory ghost-root))
	 (process-environment (ghost--environment selection)))
    (with-temp-buffer
      (unless (equal 0 (apply #'call-process ghost-program nil t nil args))
	(user-error "%s" (string-trim (buffer-string))))
      (buffer-string))))

;;;###autoload
(defun ghost-open-history ()
  "Open this shell's transcripts for the selected agent in Dired."
  (interactive)
  ;; A shell may have been set up since the last selection.
  (let ((dir (alist-get 'historyDir (ghost--parse (ghost--inspect "context")))))
    (unless dir (user-error "Ghost shell is not initialized. Run `ghost init' first"))
    (unless (file-directory-p dir) (user-error "No Ghost history directory yet at %s" dir))
    (dired dir)))

;;;###autoload
(defun ghost-journal (&rest dates)
  "Show the selected agent's diary across shells, by default for today.
With a prefix, read one or two YYYY-MM-DD DATES separated by a space.
With two dates, show the inclusive range."
  (interactive
   (when current-prefix-arg
     (split-string (read-string "Journal dates (YYYY-MM-DD [YYYY-MM-DD]): "))))
  (let ((text (apply #'ghost--inspect "journal" "--" dates)))
    (with-current-buffer (get-buffer-create "*Ghost journal*")
      (special-mode)
      (buffer-disable-undo)
      (let ((inhibit-read-only t))
	(erase-buffer)
	(insert text)
	(set-buffer-modified-p nil)
	(goto-char (point-min)))
      (display-buffer (current-buffer)))))

;;;###autoload
(defun ghost-open-kb ()
  "Open the active knowledge base in Dired."
  (interactive)
  (ghost--select)
  (dired (or (alist-get 'kb ghost--selection) (user-error "No KB attached"))))

;;;###autoload
(defun ghost-open-workspace ()
  "Open the working root in Dired."
  (interactive)
  (dired (ghost--workspace)))

(defun ghost--clear-path ()
  (if ghost--selection
      (concat ghost-clear-file "-" (file-name-nondirectory (alist-get 'runtime ghost--selection)))
    ghost-clear-file))


;;;; Asking

;;;###autoload
(defun ghost-ask (&optional compose)
  "Ask the ghost a line read in the minibuffer, from `default-directory'.
With an active region, the ask carries it under its file's Volume path
and lines.  With COMPOSE, write the ask in a buffer instead."
  (interactive "P")
  (ghost--start compose 'ask))

;;;###autoload
(defun ghost-ask-insert (&optional compose)
  "Ask as `ghost-ask' does, and insert the answer at point.
With COMPOSE, write the ask in a buffer instead."
  (interactive "P")
  (ghost--start compose (let ((marker (point-marker)))
                          (lambda (text) (ghost--insert-answer marker text)))))

;;;###autoload
(defun ghost-steer (&optional compose)
  "Ask as `ghost-ask' does, steering the turn in progress, not queueing.
With COMPOSE, write the ask in a buffer instead."
  (interactive "P")
  (ghost--start compose 'steer))

;;;###autoload
(defun ghost-abort ()
  "Stop the turn in progress."
  (interactive)
  (ghost--select)
  (ghost--run '("abort") "aborted"))

;;;###autoload
(defun ghost-new (handoff)
  "Start a new session that opens with HANDOFF; empty lets the ghost write it."
  (interactive (list (read-string "Handoff (empty: the ghost writes it): ")))
  (ghost--select)
  (ghost--run (if (string-blank-p handoff)
                  '("new")
                (list "new" (concat "--handoff=" handoff)))
              "new session"))

(defun ghost--start (compose how)
  "Read an ask, in a compose buffer when COMPOSE, and send it as HOW says.
HOW is `ask', `steer', or a function called with the answer."
  (ghost--select)
  (let* ((selection ghost--selection)
         (region (and (use-region-p) (ghost--region-context)))
         (context (ghost--join (ghost-context) (cdr region)))
         (dir default-directory)
         (file (ghost--source-file)))
    (deactivate-mark)
    (ghost--ensure-watch)
    (if compose
        (ghost--compose (car region) context dir how file)
      (let ((text (ghost--read-ask (ghost--prompt (car region) how))))
        (when (string-blank-p text) (user-error "Nothing to ask"))
        (ghost--restore selection)
        (ghost--ask text dir how context file)))))

(defun ghost--source-file ()
  "The file this buffer visits, when it is in the workspace, else nil.
An ask names it so the ghost reads where it was asked from."
  (when-let* ((file (buffer-file-name))
              ((ghost--volume-path file)))
    (file-truename file)))

(defun ghost--prompt-window ()
  "Return the narrow transcript window on the selected graphical frame."
  (when-let* ((window (get-buffer-window "*ghost*" (selected-frame)))
	      (mini (minibuffer-window)))
    (and (display-graphic-p)
	 (not (active-minibuffer-window))
	 (eq (window-frame mini) (selected-frame))
	 (< (window-pixel-width window) (window-pixel-width mini))
	 window)))

(defconst ghost--prompt-max-lines 3
  "Maximum number of visible lines in the sidebar minibuffer.")

(defconst ghost--lite-columns 52
  "Below this many text columns, use the short header and prompt.")

(defun ghost--fit-prompt (child window)
  "Grow CHILD upward at the foot of WINDOW, then scroll at the cap."
  (when (and (frame-live-p child) (window-live-p window))
    (let* ((mini (window-pixel-edges (minibuffer-window (window-frame window))))
	   (edges (window-pixel-edges window))
	   ;; Share the echo area only when it directly borders the transcript.
	   (bottom (if (= (nth 3 edges) (cadr mini)) (nth 3 mini) (nth 3 edges)))
	   (prompt (minibuffer-window child))
	   (line (frame-char-height child))
	   (width (window-pixel-width window))
	   (frame-resize-pixelwise t)
	   (rows 1))
      ;; Measure wrapping at the new width, including a final empty row.
      (unless (= width (frame-pixel-width child))
	(set-frame-size child width (frame-pixel-height child) t))
      (when (eq prompt (active-minibuffer-window))
	(with-selected-window prompt
	  (save-excursion
	    (goto-char (point-min))
	    (setq rows (1+ (vertical-motion (1- ghost--prompt-max-lines) prompt))))
	  (save-excursion
	    (vertical-motion (- 1 rows) prompt)
	    (set-window-start prompt (point) t))))
      (let* ((height (* rows line))
	     (x (car edges))
	     (y (- bottom height)))
	(unless (= height (frame-pixel-height child))
	  (set-frame-size child width height t))
	(unless (equal (frame-position child) (cons x y))
	  (set-frame-position child x y))))))

(defun ghost--make-prompt-frame (parent)
  "Create an initially hidden minibuffer-only child of PARENT."
  (make-frame
   `((parent-frame . ,parent) (minibuffer . only)
     (visibility . nil) (undecorated . t)
     (background-color . ,(face-background 'header-line parent t))
     (font . ,(frame-parameter parent 'font))
     (height . 1) (internal-border-width . 0) (child-frame-border-width . 0)
     (left-fringe . 0) (right-fringe . 0) (vertical-scroll-bars . nil))))

(defun ghost--read-ask (prompt)
  "Read PROMPT in a real minibuffer, matching the transcript when narrow."
  (let* ((parent (selected-frame))
	 (ghost--prompting parent)
	 (window (ghost--prompt-window))
	 (child nil)
	 (resize (lambda (frame)
		   (when (eq frame parent) (ghost--fit-prompt child window)))))
    (force-mode-line-update t)
    (unwind-protect
	(progn
	  (when window
	    ;; Some graphical backends don't support minibuffer-only children.
	    (condition-case nil
		(progn
		  (setq child (ghost--make-prompt-frame parent))
		  (ghost--fit-prompt child window)
		  (make-frame-visible child)
		  (select-frame-set-input-focus child t)
		  (add-hook 'window-size-change-functions resize))
	      (error
	       (when (frame-live-p child) (delete-frame child t))
	       (setq child nil)
	       (select-frame parent 'norecord))))
	  (if child
	      (let ((minibuffer-follows-selected-frame nil)
		    (resize-mini-frames nil)
		    ;; Otherwise redisplay resets the start to the prompt and
		    ;; can move point backwards when more than three rows wrap.
		    (redisplay-adhoc-scroll-in-resize-mini-windows nil)
		    (fit (lambda () (ghost--fit-prompt child window))))
		(minibuffer-with-setup-hook
		    (lambda ()
		      (setq-local truncate-lines nil word-wrap t)
		      (add-hook 'post-command-hook fit nil t)
		      (funcall fit))
		  (read-string prompt nil 'ghost-history)))
	    (read-string prompt nil 'ghost-history)))
      (when child
	(remove-hook 'window-size-change-functions resize)
	(when (frame-live-p child) (delete-frame child t))
	(when (frame-live-p parent) (select-frame-set-input-focus parent t)))
      (force-mode-line-update t))))

(defun ghost--prompt (label how)
  "The minibuffer prompt for an ask sent as HOW, about LABEL when non-nil."
  (let* ((queue (and (not (eq how 'steer))
		     (or (ghost--working-p)
			 (> (or (alist-get 'queued ghost--status) 0) 0))))
	 (short (and-let* (queue (window (ghost--prompt-window)))
		  (< (window-body-width window) ghost--lite-columns))))
    (concat (cond ((eq how 'steer) "Steer ") (short "Queue for ") (t "Ask "))
	    (ghost--name)
	    (when (and queue (not short)) " (busy: it will queue)")
	    (when label (format " about %s" label))
	    ": ")))

(defun ghost--join (text more)
  "TEXT, followed by MORE when there is one; either may be nil."
  (if (and text more)
      (concat (string-trim-right text) "\n\n" (string-trim-right more))
    (or text more)))

(cl-defgeneric ghost-context ()
  "One line about where an ask from this buffer is asked from, or nil.
Every ask carries it beside its text.  A method for a mode says more:
`&context (major-mode MODE)' takes the modes derived from MODE too.")

(cl-defmethod ghost-context ()
  "The file and line of point, or the buffer when it visits no file."
  (let ((file (buffer-file-name)))
    (format "From Emacs: %s, line %d%s"
            (if file (ghost--where file) (format "the buffer %s" (buffer-name)))
            (line-number-at-pos nil t)
            (if (and file (buffer-modified-p)) " (unsaved changes)" ""))))

(declare-function magit-toplevel "magit-git")
(declare-function magit-get-current-branch "magit-git")

(cl-defmethod ghost-context (&context (major-mode magit-mode))
  "The repository of a magit buffer and its branch.  Git knows what is staged."
  (let ((top (magit-toplevel))
        (branch (magit-get-current-branch)))
    (if (not top)
        (cl-call-next-method)
      (format "From Emacs: magit, the git repository %s, %s"
              (ghost--where (directory-file-name top))
              (if branch (format "branch %s" branch) "detached HEAD")))))

(defun ghost--where (file)
  "FILE as the ghost reaches it: its Volume path, else its path on this machine."
  (or (ghost--volume-path file)
      (format "%s (on this machine, outside the Volume)" (expand-file-name file))))

(defun ghost--region-context (&optional beg end)
  "The text from BEG to END, by default the region, as (LABEL . TEXT).
TEXT is a header line and a fenced block."
  (let* ((beg (or beg (region-beginning)))
         (end (or end (region-end)))
         (file (buffer-file-name))
         (path (and file (ghost--volume-path file)))
         (name (cond (path path)
                     (file (abbreviate-file-name file))
                     (t (buffer-name))))
         (where (if file (ghost--where file) (format "the buffer %s" name)))
         ;; Lines of the file, also in a narrowed buffer.
         (first (line-number-at-pos beg t))
         ;; A region that ends at the start of a line ends on the line before.
         (last (line-number-at-pos
                (if (and (> end beg)
                         (save-excursion (goto-char end) (bolp)))
                    (1- end)
                  end)
                t))
         (lines (if (= first last)
                    (format "line %d" first)
                  (format "lines %d-%d" first last)))
         (text (string-trim-right (buffer-substring-no-properties beg end)
                                  "\n"))
         (fence (ghost--fence text))
         (lang (or (and file (file-name-extension file)) "")))
    (cons (format "%s:%d-%d" name first last)
          (format "From %s, %s:\n\n%s%s\n%s\n%s\n"
                  where lines fence lang text fence))))

(defun ghost--fence (text)
  "A code fence longer than any run of backticks in TEXT."
  (let ((longest 2) (start 0))
    (while (string-match "`+" text start)
      (setq longest (max longest (- (match-end 0) (match-beginning 0)))
            start (match-end 0)))
    (make-string (1+ longest) ?`)))

(defun ghost--volume-path (file)
  "FILE as a Volume path, or nil when it is outside `ghost-root'."
  (let ((root (file-name-as-directory (file-truename ghost-root)))
        (true (file-truename file)))
    (cond ((equal (file-name-as-directory true) root) "/")
          ((string-prefix-p root true)
           (concat "/" (substring true (length root)))))))

(defun ghost--ask (text dir how &optional context file)
  "Send TEXT from DIR as HOW says, with CONTEXT beside it; see `ghost--start'.
FILE, when non-nil, is the file in the workspace it was asked about.
Only the answer's `settled' and errors are read here: `*ghost*' draws the
rest from the watch, which may have ended while the ask was written."
  (ghost--ensure-watch)
  (when (memq how '(ask steer)) (ghost--show))
  (let ((default-directory (ghost--local-dir dir))
        (selection ghost--selection)
        (process-environment (ghost--environment ghost--selection)))
    (make-process
     :name "ghost-ask"
     :command `(,ghost-program "ask" "--json" "--reply-only" "--from=Emacs"
                               ,@(and file (list (concat "--file=" file)))
                               ,@(and (eq how 'steer) '("--steer"))
                               ,@(and context (list (concat "--context=" context)))
                               "--" ,text)
     :connection-type 'pipe
     :coding 'utf-8
     :noquery t
     :filter (lambda (proc chunk)
               (ghost--lines proc chunk
                             (lambda (line) (ghost--ask-line proc line how))))
     :sentinel (lambda (proc event)
                 (if (ghost--same-conversation-p selection)
                     (ghost--ask-ended proc event)
                   (unless (process-live-p proc) (ghost--failed proc))))))
  (setq ghost--asks (1+ ghost--asks)
        ghost--sending t)
  (ghost--update-activity))

(defun ghost--ask-ended (proc _event)
  "Count the ask PROC out, and say why it failed when nothing else did."
  (unless (process-live-p proc)
    (setq ghost--asks (max 0 (1- ghost--asks)))
    (when (zerop ghost--asks) (setq ghost--sending nil))
    (ghost--update-activity)
    (ghost--arm-idle)
    (ghost--failed proc)))

(defun ghost--failed (proc)
  "Say why the ended PROC failed, when nothing else did."
  (unless (or (process-get proc 'ghost-settled)
              (zerop (process-exit-status proc)))
    (message "ghost: %s" (or (process-get proc 'ghost-stderr) "the ask failed"))))

(defun ghost--ask-line (proc line how)
  (if (not (string-prefix-p "{" line))
      (process-put proc 'ghost-stderr (string-remove-prefix "ghost: " line))
    (let-alist (ghost--parse line)
      (pcase .type
	("error"
	 (process-put proc 'ghost-settled t)
	 (message "ghost: %s" .message))
	("settled"
	 (process-put proc 'ghost-settled t)
	 (if (equal .status "done")
	     (unless (memq how '(ask steer)) (funcall how .text))
	   (message "ghost: %s: %s%s" .failure.kind .failure.message
		    (if (equal .failure.kind "auth")
			"; sign in with `ghost login'" ""))))))))

(defun ghost--insert-answer (marker text)
  "Insert TEXT at MARKER, in its buffer."
  (when (buffer-live-p (marker-buffer marker))
    (with-current-buffer (marker-buffer marker)
      (save-excursion
        (goto-char marker)
        (insert text)))))

(defun ghost--local-dir (dir)
  "DIR when it is a local directory, else `ghost-root'."
  (if (and dir (not (file-remote-p dir)) (file-directory-p dir))
      dir
    (file-name-as-directory (expand-file-name ghost-root))))

(defun ghost--run (args done)
  "Run the CLI with ARGS.  On success call DONE with its output or echo DONE."
  (let ((buffer (generate-new-buffer " *ghost-run*"))
        (default-directory (ghost--local-dir nil))
        (process-environment (ghost--environment ghost--selection)))
    (make-process
     :name "ghost" :buffer buffer :command (cons ghost-program args)
     :connection-type 'pipe :coding 'utf-8 :noquery t
     :sentinel (lambda (proc _event)
                 (unless (process-live-p proc)
                   (let ((out (with-current-buffer buffer
                                (string-trim (buffer-string)))))
                     (kill-buffer buffer)
		     (cond ((not (zerop (process-exit-status proc))) (message "%s" out))
			   ((functionp done) (funcall done out))
			   (t (message "ghost: %s" done)))))))))

(defun ghost--name ()
  "The agent's name, as `ghost name' reads it from the soul.
\"ghost\" when that fails.  Asked once, and again after the watch starts."
  (or ghost--name
      (setq ghost--name
            (or (let ((default-directory (ghost--local-dir nil))
                      (process-environment (ghost--environment ghost--selection)))
                  (condition-case nil
                      (car (process-lines ghost-program "name"))
                    (error nil)))
                "ghost"))))

(defun ghost--lines (proc chunk fn)
  "Call FN on each whole line PROC wrote, CHUNK being the newest part.
An error in FN is reported and skips only its line."
  (let ((lines (split-string (concat (process-get proc 'ghost-pending) chunk)
                             "\n")))
    ;; Kept before FN runs: a line it fails on must not be read again.
    (process-put proc 'ghost-pending (car (last lines)))
    (dolist (line (butlast lines))
      (with-demoted-errors "ghost: %S" (funcall fn line)))))

(defun ghost--parse (line)
  "LINE as JSON: objects as alists, arrays as vectors, false and null nil."
  (json-parse-string line :object-type 'alist :array-type 'array
                     :null-object nil :false-object nil))

(autoload 'ghost-define-command "ghost-quick" nil nil 'macro)
(autoload 'ghost--quick-command "ghost-quick")
(autoload 'ghost-quick-show "ghost-quick" nil t)
(autoload 'ghost-quick-copy "ghost-quick" nil t)
(autoload 'ghost-quick-mode "ghost-quick" nil t)

;;;; Composing

(defvar-local ghost--compose-args nil
  "In a compose buffer, the directory it asks from, how it sends, the context and file.")

(defvar-keymap ghost-compose-mode-map
  "C-c C-c" #'ghost-compose-send
  "C-c C-k" #'ghost-compose-cancel)

(define-minor-mode ghost-compose-mode
  "Writing an ask for the ghost.
\\[ghost-compose-send] sends it, \\[ghost-compose-cancel] throws it away."
  :lighter " Ghost-Compose")

(defun ghost--compose (label context dir how &optional file)
  "Open a buffer to write an ask in, sent from DIR as HOW says, with CONTEXT.
FILE is the file it is about.  The header line names LABEL, the region,
when non-nil."
  (let ((buffer (generate-new-buffer "*ghost compose*")))
    (with-current-buffer buffer
      (if (fboundp 'markdown-mode) (markdown-mode) (text-mode))
      (ghost-compose-mode)
      (setq ghost--draft-selection ghost--selection
            ghost--compose-args (list dir how context file))
      (setq header-line-format
            (substitute-command-keys
             (concat (if (eq how 'steer) "Steer " "Ask ") (ghost--selection-label)
                     (when label (format " about %s" label))
                     ": \\[ghost-compose-send] sends, "
                     "\\[ghost-compose-cancel] cancels"))))
    (pop-to-buffer buffer)))

(defun ghost-compose-send ()
  "Send the ask in this buffer."
  (interactive)
  (let ((text (string-trim (buffer-string)))
        (args ghost--compose-args)
        (selection ghost--draft-selection))
    (when (string-empty-p text) (user-error "Nothing to ask"))
    (quit-window t)
    (ghost--restore selection)
    (apply #'ghost--ask text args)))

(defun ghost-compose-cancel ()
  "Throw away the ask in this buffer."
  (interactive)
  (quit-window t))

;;;; The watch

(defvar ghost-mode-line '(:eval (ghost--lighter))
  "The ghost's part of the mode line: idle, busy, or an unseen answer.")
(put 'ghost-mode-line 'risky-local-variable t)

(defun ghost--install-lighter ()
  (unless (listp global-mode-string)
    (setq global-mode-string (list global-mode-string)))
  (add-to-list 'global-mode-string 'ghost-mode-line t))

(defun ghost--ensure-watch ()
  "Start the watch unless it runs."
  (unless (process-live-p ghost--watch)
    (ghost--install-lighter)
    (add-hook 'window-buffer-change-functions #'ghost--windows-changed)
    (ghost--buffer)
    ;; A new watch may follow an edit of the soul.
    (setq ghost--name nil
          ghost--mark (ghost--read-mark))
    (ghost--drop-avatar)
    (setq ghost--watch
          (let ((default-directory (ghost--local-dir nil))
                (process-environment (ghost--environment ghost--selection)))
            (make-process
             :name "ghost-watch"
             :command `(,ghost-program "watch" "--json"
                                       ,@(and (ghost--html-p) '("--html")))
             :connection-type 'pipe
             :coding 'utf-8
             :noquery t
             :filter (lambda (proc chunk)
                       (ghost--lines proc chunk
                                     (lambda (line)
                                       (when (eq proc ghost--watch)
                                         (ghost--watch-line proc line)))))
             :sentinel #'ghost--watch-ended)))
    (ghost--arm-idle)))

(defun ghost--stop-watch ()
  "End the watch, which lets the daemon go idle, and do not start it again."
  (when ghost--restart-timer
    (cancel-timer ghost--restart-timer)
    (setq ghost--restart-timer nil))
  (when (process-live-p ghost--watch)
    (process-put ghost--watch 'ghost-stopping t)
    (delete-process ghost--watch))
  (ghost--stop-voice)
  (setq ghost--watch nil ghost--status nil ghost--running nil)
  (ghost--update-activity)
  (force-mode-line-update t))

(defun ghost--watch-line (proc line)
  "Handle one LINE of the watch PROC."
  (if (not (string-prefix-p "{" line))
      (process-put proc 'ghost-stderr (string-remove-prefix "ghost: " line))
    (process-put proc 'ghost-connected t)
    (ghost--event (ghost--parse line))))

(defun ghost--watch-ended (proc _event)
  "Start the watch PROC again when it lost a daemon it was connected to."
  (unless (or (not (eq proc ghost--watch)) (process-live-p proc)
              (process-get proc 'ghost-stopping))
    (ghost--stop-voice)
    (setq ghost--watch nil ghost--status nil ghost--running nil)
    (ghost--update-activity)
    (force-mode-line-update t)
    (if (process-get proc 'ghost-connected)
        ;; The daemon went away, killed or restarting after a login; the CLI
        ;; starts the next one.
        (setq ghost--restart-timer
              (run-at-time 1 nil (lambda ()
                                   (setq ghost--restart-timer nil)
                                   (ghost--ensure-watch))))
      (message "ghost watch: %s"
               (or (process-get proc 'ghost-stderr) "exited")))))

(defun ghost--visible-p ()
  "Non-nil when `*ghost*' is shown in some window."
  (let ((buffer (get-buffer "*ghost*")))
    (and buffer (get-buffer-window buffer t))))

(defun ghost--windows-changed (_frame)
  "Clear the unseen mark when `*ghost*' shows; count idle time when hidden."
  (if (ghost--visible-p)
      (ghost--seen)
    (ghost--stop-voice)
    (when ghost--sprite (ghost--drop-avatar))
    (unless ghost--idle-timer (ghost--arm-idle))))

(defun ghost--seen ()
  "Clear the unseen mark, and stop counting idle time."
  (when ghost--unseen
    (setq ghost--unseen nil)
    (force-mode-line-update t))
  (when ghost--idle-timer
    (cancel-timer ghost--idle-timer)
    (setq ghost--idle-timer nil)))

(defun ghost--arm-idle ()
  "Count `ghost-watch-idle-time' from now, while `*ghost*' is hidden."
  (when ghost--idle-timer (cancel-timer ghost--idle-timer))
  (setq ghost--idle-timer
        (and (process-live-p ghost--watch)
             (not (ghost--visible-p))
             (run-at-time ghost-watch-idle-time nil #'ghost--idle))))

(defun ghost--idle ()
  "End the watch unless `*ghost*' shows or something is going on."
  (setq ghost--idle-timer nil)
  (cond ((ghost--visible-p))
        ((or (> ghost--asks 0) (alist-get 'busy ghost--status)
             (run-hook-with-args-until-success 'ghost-keep-watch-functions))
         (ghost--arm-idle))
        (t (ghost--stop-watch))))

(defun ghost--lighter ()
  "The mode-line lighter: idle, busy, or an unseen answer."
  (when (or ghost--selection ghost--watch ghost--unseen)
    (let ((busy (ghost--working-p)))
      (propertize (concat " " (ghost--name)
                          (cond (ghost--unseen "●") (busy "…")))
                  'face (cond (ghost--unseen 'ghost-unseen) (busy 'ghost-busy))
                  'help-echo "mouse-1: show or hide *ghost*"
                  'mouse-face 'mode-line-highlight
                  'local-map (make-mode-line-mouse-map
                              'mouse-1 #'ghost-transcript)))))

;;;; The transcript

(defvar-keymap ghost-transcript-mode-map
  :parent special-mode-map
  "RET" #'ghost-ask
  "TAB" #'ghost-toggle-call
  "C-c C-n" #'ghost-next-turn
  "C-c C-p" #'ghost-previous-turn
  "C-c C-y" #'ghost-copy-answer
  "C-c C-i" #'ghost-context-usage
  "C-c M-o" #'ghost-clear)

(define-derived-mode ghost-transcript-mode special-mode "Ghost"
  "The ghost's conversation, drawn from `ghost watch'.
It keeps its end on the bottom line, as a chat does.  Scrolling up or
moving point away lets go of the end; going back to it, sending an ask,
or the reply being done takes hold again.  Selecting text pauses this.
A line at the end says when a turn is done.
`ghost-clear' hides what it shows so far, from this view only: the
ghost keeps it in its context.
\\{ghost-transcript-mode-map}"
  (ghost--setup-header ghost-avatar)
  (setq-local mode-line-format
	      '("  " (:eval (string-replace "%" "%%" (ghost--mode-line)))
		mode-line-format-right-align (:eval (ghost--companion-indicator)) "  %p  "))
  (add-hook 'kill-buffer-hook #'ghost--killed nil t)
  (add-hook 'window-size-change-functions #'ghost--resized nil t)
  (add-hook 'pre-redisplay-functions #'ghost--fit-dialogue nil t)
  (visual-line-mode 1))

(defun ghost--killed ()
  "Forget what `*ghost*' showed, and end the watch that drew it.
The next watch starts with a snapshot, which draws a new `*ghost*'."
  (ghost--stop-watch)
  (ghost--drop-avatar)
  (when-let* ((buffer (get-buffer "*ghost*")))
    (dolist (window (get-buffer-window-list buffer nil t))
      (set-window-parameter window 'ghost-view nil)))
  (when ghost--partial (set-marker ghost--partial nil))
  (setq ghost--partial nil ghost--answering nil ghost--last-answer nil
	ghost--last-id nil ghost--session-id nil ghost--turn nil)
  (clrhash ghost--calls))

;;;###autoload
(defun ghost-transcript ()
  "Show `*ghost*' in a side window, or hide it when it shows."
  (interactive)
  (let ((previous ghost--selection))
    (ghost--select)
    (if (and (ghost--same-conversation-p previous) (ghost--visible-p))
        (progn
          (dolist (window (get-buffer-window-list "*ghost*" nil t))
            (quit-window nil window))
          (ghost--arm-idle))
      (ghost--ensure-watch)
      (ghost--show))))

(defun ghost--buffer ()
  "The `*ghost*' buffer, made when there is none."
  (or (get-buffer "*ghost*")
      (with-current-buffer (get-buffer-create "*ghost*")
        (ghost-transcript-mode)
        (setq default-directory (ghost--local-dir nil))
        (current-buffer))))

(defun ghost--show ()
  "Show the end of `*ghost*' in its side window, without selecting it.
The window stays through `delete-other-windows', as a sidebar does."
  (let ((buffer (ghost--buffer)))
    (unless (get-buffer-window buffer t)
      (display-buffer buffer
                      `((display-buffer-reuse-window
                         display-buffer-in-side-window)
                        (side . ,ghost-window-side)
                        (,(if (eq ghost-window-side 'bottom)
                              'window-height
                            'window-width)
                         . ,ghost-window-size)
                        (window-parameters
                         . ((no-delete-other-windows . t))))))
    (with-current-buffer buffer
      (ghost--follow (get-buffer-window-list nil nil t)))
    (ghost--seen)))

(defun ghost--companion-indicator ()
  "Show the companion only while summoned, even when busy."
  (if (not (bound-and-true-p ghost-companion-mode)) ""
    (let ((width (window-body-width)))
      (propertize (cond ((>= width 45) "● Companion on")
			((>= width 40) "● Companion")
			(t "●"))
		  'face 'success
		  'help-echo "Companion on (M-x ghost-companion-mode)"))))

(defun ghost--mode-line ()
  "Hints for the current transcript action, or progress while busy."
  ;; Reserve the margins, a gap and the longest position string (Bottom).
  (let ((room (max 1 (- (window-body-width) 13 (string-width (ghost--companion-indicator))))))
    (truncate-string-to-width
     (cond
      ((eq ghost--prompting (selected-frame))
       (if (< room 22) "RET Send  C-g" "RET Send    C-g Cancel"))
      (ghost--activity
       (let ((label (car ghost--activity)))
	 (propertize (format "%s · %s" (if (eq label 'writing) "Writing" label)
			     (ghost--duration (cdr ghost--activity)))
		     'face 'ghost-busy)))
      ((< room 19) "RET Ask")
      ((and (>= room 30) (< (or (window-end) (point-max)) (point-max)))
       "C-c C-n Next  C-c C-p Previous")
      ((< room 38) "RET Ask  TAB Toggle")
      (t "RET Ask  TAB Toggle  C-c C-y Copy last"))
     room nil nil "…")))

(defun ghost--setup-header (style)
  "Install the transcript header for avatar STYLE."
  ;; A nil result from :eval would still reserve a blank tab line.
  (if (memq style '(scene portrait))
      (progn
	(setq-local tab-line-format '(:eval (ghost--portrait-row t))
		    header-line-format '(:eval (ghost--portrait-row nil)))
	(face-remap-set-base 'tab-line 'header-line))
    (when (equal tab-line-format '(:eval (ghost--portrait-row t)))
      (face-remap-reset-base 'tab-line)
      (kill-local-variable 'tab-line-format))
    (setq-local header-line-format '(:eval (string-replace "%" "%%" (ghost--header-line))))))

(defun ghost--avatar-changed (_symbol style operation where)
  "Update an open transcript when `ghost-avatar' changes to STYLE."
  ;; Watchers run before assignment, so pass the new style explicitly.
  (when-let* ((buffer (get-buffer "*ghost*"))
	      ((or (null where) (eq where buffer)))
	      ((memq operation '(set let unlet))))
    (with-current-buffer buffer
      (when (derived-mode-p 'ghost-transcript-mode)
	(when ghost--sprite (ghost--drop-avatar))
	(ghost--setup-header style)
	(force-mode-line-update)))))

(add-variable-watcher 'ghost-avatar #'ghost--avatar-changed)

(defun ghost--tokens (n)
  "Show N tokens to the nearest tenth of a thousand."
  (if (< n 1000) (number-to-string n)
    (concat (string-remove-suffix ".0" (format "%.1f" (/ n 1000.0))) "k")))

(defun ghost--input-count (&optional short)
  "Prefer the provider's latest input to the estimated starting load."
  (let-alist ghost--status
    (when-let* ((tokens (or .lastInputTokens .context.injectedTokens)))
      (propertize
       (concat (propertize (cond ((not .lastInputTokens) "Base ~")
				 (short "In ")
				 (t "Last input "))
			   'face 'shadow)
	       (propertize (ghost--tokens tokens) 'face 'ghost-token-count)
	       (when (and .context.windowTokens (> .context.windowTokens 0))
		 (concat (if short "/" " / ") (ghost--tokens .context.windowTokens))))
       'help-echo (format "%d tokens.  C-c C-i shows the breakdown." tokens)))))

(defun ghost--state (&optional short)
  "Current availability, with the queue only when nonempty."
  (let-alist ghost--status
    (concat (cond ((null ghost--status) (propertize "Not watching" 'face 'shadow))
		  ((ghost--working-p) (propertize "● Busy" 'face 'ghost-busy))
		  (ghost--sending (propertize "Sending" 'face 'ghost-busy))
		  (.consolidation.running (propertize "Updating memory" 'face 'ghost-busy))
		  (t (propertize "● Ready" 'face 'success)))
	    (when (and .queued (> .queued 0))
	      (propertize (format (if short " +%d" " · %d queued") .queued)
			  'face 'ghost-busy 'help-echo (format "%d queued" .queued))))))

(defun ghost--fit-header-text (text pixels)
  "Fit styled TEXT into PIXELS without changing windows during redisplay."
  (cond
   ((<= pixels 0) "")
   ((<= (string-pixel-width text) pixels) text)
   ((not (display-graphic-p)) (truncate-string-to-width text pixels nil nil "…"))
   (t
    ;; `truncate-string-pixelwise' temporarily replaces the window buffer.
    (let ((low 0) (high (length text))
	  (budget (- pixels (string-pixel-width "…"))))
      (while (< low high)
	(let ((mid (/ (+ low high 1) 2)))
	  (if (<= (string-pixel-width (substring text 0 mid)) budget)
	      (setq low mid)
	    (setq high (1- mid)))))
      (if (< budget 0) "" (concat (substring text 0 low) "…"))))))

(defun ghost--model ()
  "Return the model label for the agent header."
  (propertize (or (let-alist ghost--status .context.model) "") 'face 'ghost-model))

(defun ghost--scene-status ()
  "Keep availability visible as the room narrows."
  (let* ((cell (frame-char-width))
	 (space (- (window-body-width nil t) (* 3 cell)))
	 (state (ghost--state t))
	 (name (propertize (ghost--name) 'face 'ghost-label))
	 (count (ghost--input-count t))
	 (full (if count (concat count "  " state) state))
	 (name-width (string-pixel-width name))
	 (right (if (<= (+ name-width (string-pixel-width full)) space) full state))
	 (reserved (+ cell (string-pixel-width right)))
	 (pixels (- (+ space cell) reserved))
	 (budget (- pixels name-width (* 2 cell)))
	 (model (ghost--model))
	 (left (if (and (not (string-empty-p model)) (<= (string-pixel-width model) budget))
		   (concat name "  " model)
		 name)))
    (string-replace
     "%" "%%"
     (concat " " (ghost--fit-header-text left pixels)
	     (when (> pixels 0)
	       (propertize " " 'display `(space :align-to (- right (,reserved)))))
	     (ghost--fit-header-text right (max 0 (+ space cell)))))))

(defun ghost--portrait-row (top)
  "Show the room above status or share a portrait between both rows."
  (if (and (eq ghost-avatar 'scene) (ghost--avatar) (ghost-scene-p ghost--sprite))
      (if top
	  (ghost-scene-row ghost--sprite (- (window-pixel-width) (window-right-divider-width)))
	(ghost--scene-status))
    (ghost--portrait-slice top)))

(defun ghost--portrait-slice (top)
  "Build the TOP or bottom row, keeping status and input visible on the right."
  (let* ((columns (window-body-width))
	 (lite (< columns ghost--lite-columns))
	 (half (max (/ ghost--portrait-size 2) (frame-char-height)))
	 (size (* 2 half))
	 (cell (frame-char-width))
	 (image (and (>= (- columns (ceiling size cell)) 22) (ghost--avatar)))
	 (right (if top (ghost--state lite) (ghost--input-count lite)))
	 (margin (if lite 1 2))
	 (reserved (+ (* margin cell) (if right (string-pixel-width right) 0)))
	 (pixels (- (* columns cell) reserved (* (1+ margin) cell) (if image size 0)))
	 (left (if top
		   (propertize (ghost--name) 'face (if (or lite (> (frame-char-height) 36))
						       'ghost-label 'ghost-agent-name))
		 (ghost--model))))
    (when (and image (not ghost--sprite) (> size ghost--portrait-size))
      (setq image (copy-sequence image))
      (setf (image-property image :height) size))
    ;; Both lines use the same image.  Only the slice differs.
    (string-replace
     "%" "%%"
     (concat (when image
	       (propertize " " 'display
			   (if ghost--sprite
			       (ghost-sprite-slice ghost--sprite size (if top 0 half))
			     `((slice 0 ,(if top 0 half) ,size ,half) ,image))))
	     (make-string margin ?\s)
	     (ghost--fit-header-text left pixels)
	     (when right
	       (propertize " " 'display `(space :align-to (- right (,reserved)))))
	     right))))

(defun ghost--header-line ()
  "Build the single-row header, reserving space for status and avatar."
  (let* ((status (ghost--status-line))
	 (avatar (ghost--avatar))
	 (name (when (or ghost--selection (eq ghost-avatar 'banner))
		 (ghost--fit-header-text
		  (propertize (ghost--name) 'face 'ghost-label)
		  (- (window-body-width nil t) (string-pixel-width status)
		     (if (and avatar (display-graphic-p)) (car (image-size avatar t)) 0)
		     (* 3 (frame-char-width))))))
	 (left (if (string-empty-p (or name "")) status (concat name "  " status))))
    (if (null avatar)
        left
      (concat left
              ;; Redisplay measures the image's width, in the window's frame.
              (propertize " " 'display `(space :align-to (- right ,avatar)))
              (propertize " " 'display avatar)))))

(defun ghost--context-indicator (context)
  "Compact estimate of the injected prompt and its share of the model window."
  (let-alist context
    (when (numberp .injectedTokens)
      (propertize
       (if (and (numberp .windowTokens) (> .windowTokens 0) (numberp .percent))
	   (format "base ~%d/%s (%.2f%%)" .injectedTokens
		   (if (= 0 (% .windowTokens 1000))
		       (format "%dk" (/ .windowTokens 1000))
		     (number-to-string .windowTokens))
		   .percent)
	 (format "base ~%d" .injectedTokens))
       'help-echo "Estimated system prompt and tools. C-c C-i shows the breakdown."))))

(defun ghost--context-report (status)
  "Summarize STATUS without including any actual prompt content."
  (let-alist status
    (unless .context (user-error "No context estimate available"))
    (let ((window .context.windowTokens)
	  (sections .context.sections))
      (with-help-window "*Ghost context*"
	(princ (format "%s  ·  %s\n\n" (or .context.model "Ghost")
		       (if (and window (> window 0))
			   (format "%d token window" window)
			 "window size unknown")))
	(dolist (item '((soul . "Agent soul") (user . "User profile")
			(shared . "Shared memory") (memory . "Agent memory")
			(skills . "Skill catalogue") (recent . "Recent notes")
			(filesystem . "Workspace instructions") (time . "Time")
			(expression . "Expression instructions")))
	  (princ (format "%-26s %8d\n" (cdr item) (or (alist-get (car item) sections) 0))))
	(princ (format "%-26s %8d\n\n" "Tool definitions" .context.toolTokens))
	(cl-flet ((row (label tokens percent)
		    (princ (format "%-26s %8d%s\n" label tokens
				   (if percent (format "  (%.2f%%)" percent) "")))))
	  (row "Estimated starting load" .context.injectedTokens .context.percent)
	  (when .lastInputTokens
	    (row "Last request input" .lastInputTokens
		 (and window (> window 0) (/ (* 100.0 .lastInputTokens) window)))))
	(princ "\nStarting load estimates the rendered system prompt and tool definitions.\n")
	(princ "It excludes conversation history, your ask, selections and tool results.\n")
	(princ "Last request input includes those and any cached input reported by the model.\n")))))

;;;###autoload
(defun ghost-context-usage ()
  "Show prompt sizes and model capacity, even before the first ask."
  (interactive)
  (ghost--select)
  (if (and ghost--watch ghost--status)
      (ghost--context-report ghost--status)
    (let ((selection ghost--selection))
      (ghost--run '("status")
		  (lambda (out)
		    (when (ghost--same-conversation-p selection)
		      (ghost--context-report (ghost--parse out))))))))

(defun ghost--status-line ()
  "The status snapshot, in a line."
  (if (null ghost--status)
      "not watching"
    (let-alist ghost--status
      (string-join
       (delq nil
             (list (if (ghost--working-p) "busy" "idle")
		   (ghost--context-indicator .context)
                   (and .queued (> .queued 0) (format "%d queued" .queued))
                   (and .consolidation
                        (if .consolidation.running
                            "consolidating memory"
                          (format "notes since %s to consolidate"
                                  .consolidation.from)))))
       " · "))))

(defun ghost--sprite-state ()
  "Select a pose from the same foreground activity as the spinner."
  (cond ((eq (car ghost--activity) 'writing) 'writing)
	((and ghost--activity ghost--running) 'working)
	(ghost--activity 'thinking)
	((and ghost--sprite-reply (eq ghost--sprite-reply ghost--turn)
	      (cdr ghost--turn)) 'done)
	(t 'idle)))

;;;; Expression markup

;; These are the Ghost prompt's cues, even on a character without those
;; drawings. A character may also supply its own talk.NAME performances.
(defcustom ghost-expression-cues
  '("thinking" "pleased" "curious" "concerned" "apologetic")
  "Sentence cues understood in Ghost replies, including unillustrated ones."
  :group 'ghost :type '(repeat string))

(cl-defstruct ghost--dialogue cue tail code previous)

(defun ghost--dialogue-text (text names &optional stream html)
  "Return (VISIBLE . CUE) for assistant TEXT, recognizing only NAMES.
STREAM retains unfinished delimiters between deltas.  HTML is the
CLI's escaped Markdown rendering, where code and links are literal."
  (let* ((case-fold-search nil)
         (text (if stream (concat (ghost--dialogue-tail stream) text) text))
         (n (length text))
         (code (and stream (ghost--dialogue-code stream)))
         (cue (and stream (ghost--dialogue-cue stream)))
         ;; Consume a possible cue in one scan, including a prefix split
         ;; across two events. A full link label is still ordinary Markdown.
         (pattern (if html
                      (rx (or (seq "<" (group (or "code" "pre" "a")) (or " " ">")
                                   (*? anything) "</" (backref 1) ">")
                              (seq "<" (* (not (any ">"))) ">")
                              (seq "[" (* (any "a-z0-9_-")) (? "]"))))
                    (rx (or (+ "`") (+ "~") (seq "[" (* (any "a-z0-9_-")) (? "]"))))))
         (pos 0) (start 0) (end n) parts)
    (save-match-data
      (while (and (< pos end) (string-match pattern text pos))
        (let* ((i (match-beginning 0))
               (token (match-string 0 text))
               (prev (if (> i 0) (aref text (1- i))
                       (and stream (ghost--dialogue-previous stream)))))
          (setq pos (match-end 0))
          (cond
           ((and stream (= pos n) (memq (aref token 0) '(?` ?~)))
            (setq end i))
           ((/= (aref token 0) ?\[)
            (unless (or html (eq prev ?\\)
                        (and (= (aref token 0) ?~) (< (length token) 3)))
              (cond ((null code) (setq code token))
                    ((equal token code) (setq code nil)))))
           ((or code (and prev (not (memq prev '(?\s ?\n ?\r ?\t ?. ?? ?! ?。 ?？ ?！)))
                          (not (and html (= prev ?>))))))
           ((not (string-suffix-p "]" token))
            (when (and stream (= pos n)
                       (seq-some (lambda (name) (string-prefix-p (substring token 1) name)) names))
              (setq end i)))
           ((member (substring token 1 -1) names)
            (cond
             ((and stream (= pos n)) (setq end i))
             ((or (= pos n) (not (memq (aref text pos) '(?\( ?\[ ?: ?/))))
              (setq cue (substring token 1 -1))
              (push (substring text start i) parts)
              (when (and (< pos n) (= (aref text pos) ?\s)) (cl-incf pos))
              (setq start pos)))))))
      (when stream
        (setf (ghost--dialogue-tail stream) (substring text end)
              (ghost--dialogue-code stream) code
              (ghost--dialogue-cue stream) cue)
        (when (> end 0) (setf (ghost--dialogue-previous stream) (aref text (1- end)))))
      (push (substring text start end) parts)
      (cons (apply #'concat (nreverse parts)) cue))))

(defvar-local ghost--stream-dialogue nil
  "Parser for the current partial answer in this transcript.")

(defun ghost--cue-names ()
  (let ((names ghost-expression-cues))
    (when ghost--sprite
      (dolist (state (ghost-sprite-sheet-states ghost--sprite))
        (let ((key (symbol-name (car state))))
          (when (string-prefix-p "talk." key)
            (push (substring key 5) names)))))
    names))

(defun ghost--reply (text html)
  "Return display Markdown, display HTML and the last cue in TEXT."
  (if (not (string-search "[" text))
      (list text html nil)
    (let* ((names (ghost--cue-names))
           (parsed (ghost--dialogue-text text names)))
      (list (car parsed)
            (if (and html (cdr parsed)) (car (ghost--dialogue-text html names nil t)) html)
            (cdr parsed)))))

(defun ghost--speech-pose (state)
  "Follow the last cue during portrait speech and on scene completion."
  (let* ((scene (ghost-scene-p ghost--sprite))
         (states (ghost-sprite-sheet-states ghost--sprite))
         (talk (and ghost--sprite-cue (intern-soft (concat "talk." ghost--sprite-cue)))))
    (cond
     ((or (null talk) (not (assq talk states))) state)
     ((eq state (if scene 'done 'writing)) talk)
     ((and (not scene) (eq state 'done))
      (let ((listen (intern-soft (concat "listen." ghost--sprite-cue))))
        (if (assq listen states) listen state)))
     (t state))))

(defun ghost--sprite-step (&optional state)
  "Sample the avatar once for both header rows.
Wake on frame boundaries, including strokes shorter than the activity tick."
  (when ghost--sprite-timer
    (cancel-timer ghost--sprite-timer)
    (setq ghost--sprite-timer nil))
  (when ghost--sprite
    (let* ((state (ghost--speech-pose state))
           (delay (if (ghost-scene-p ghost--sprite)
		      (ghost-scene-step ghost--sprite state)
		    (ghost-sprite-step ghost--sprite state))))
      (when delay
	(setq ghost--sprite-timer (run-at-time delay nil #'ghost--sprite-tick))))))

(defun ghost--sprite-tick ()
  "Refresh the animation without touching the transcript."
  (setq ghost--sprite-timer nil)
  (when (and ghost--sprite (ghost--visible-p))
    (with-current-buffer "*ghost*"
      (ghost--sprite-step)
      (force-mode-line-update))))

(defvar ghost--scene-preview nil
  "Scene being previewed until a reload or conversation change.")

(defun ghost--end-scene-preview ()
  (setq ghost--scene-preview nil))

(add-hook 'ghost-selection-change-hook #'ghost--end-scene-preview)

(defun ghost--agent-directory ()
  "Return the selected agent directory in its own home."
  (if ghost--selection
      (let-alist ghost--selection
        (expand-file-name (concat "agents/" .agent "/") .home))
    (expand-file-name ".ghost/agents/main/" ghost-root)))

(defun ghost--scene-agent ()
  (unless ghost--selection (user-error "Open a Ghost conversation first"))
  (ghost--agent-directory))

(defun ghost--refresh-appearance ()
  (ghost--drop-avatar)
  (force-mode-line-update t))

;;;###autoload
(defun ghost-reload-appearance ()
  "End any scene preview and read the saved appearance on redisplay."
  (interactive)
  (ghost--end-scene-preview)
  (ghost--refresh-appearance))

;;;###autoload
(defun ghost-select-scene (name)
  "Set NAME as the current agent's default scene and reload its artwork."
  (interactive (list (ghost-appearance-read-scene (ghost--scene-agent) "Select scene: ")))
  (ghost-appearance-select (ghost--scene-agent) name nil)
  (ghost-reload-appearance)
  (unless (eq ghost-avatar 'scene)
    (message "Saved %s. Set ghost-avatar to scene to show the room" name)))

;;;###autoload
(defun ghost-preview-scene (name)
  "Try NAME until switching agent or running `ghost-reload-appearance'."
  (interactive (list (ghost-appearance-read-scene (ghost--scene-agent) "Preview scene: ")))
  (unless (eq ghost-avatar 'scene) (user-error "Set ghost-avatar to scene to preview a room"))
  (ghost-appearance-select (ghost--scene-agent) name t)
  (setq ghost--scene-preview name)
  (ghost--refresh-appearance))

(defun ghost--avatar ()
  "Return the cached image for the selected agent and header style."
  (when (and ghost-avatar (display-images-p))
    (unless (eq (car ghost--avatar) ghost-avatar)
      (ghost--drop-avatar)
      (let ((dir (ghost--agent-directory)))
	(when (memq ghost-avatar '(scene portrait))
	  (setq ghost--sprite
		(let ((preview ghost--scene-preview))
                  (ghost-appearance-open
                   dir ghost--portrait-size (eq ghost-avatar 'scene)
                   (lambda ()
                     (when (and (eq ghost-avatar 'scene)
                                (equal dir (ghost--agent-directory))
                                (equal preview ghost--scene-preview) (ghost--visible-p))
                       (ghost--refresh-appearance))) preview)))
	  (when ghost--sprite (ghost--sprite-step (ghost--sprite-state))))
	(setq ghost--avatar
	      (cons ghost-avatar
		    (cond (ghost--sprite (ghost-sprite-sheet-image ghost--sprite))
			  ((image-type-available-p 'svg)
			   (ghost--avatar-image
			    (expand-file-name "avatar.png" dir)
			    (pcase ghost-avatar ((or 'scene 'portrait) nil) ('banner 3) (_ 1.5)))))))))
    (when (or ghost--sprite (image-type-available-p 'svg)) (cdr ghost--avatar))))

(defun ghost--avatar-image (file height)
  "Render FILE at HEIGHT ems, or as a 96px portrait when HEIGHT is nil."
  (when (file-readable-p file)
    (let* ((size ghost--portrait-size)
	   (svg (svg-create size size)))
      (if height
	  (let ((clip (svg-clip-path svg :id "ghost-avatar")))
	    (svg-rectangle clip 0 0 size size :rx (/ size 5))
	    (svg-embed svg file "image/png" nil :width size :height size
		       :clip-path "url(#ghost-avatar)")
	    (svg-image svg :height (cons height 'em) :scale 1 :ascent 'center))
	(svg-embed svg file "image/png" nil :width size :height size)
	;; The two slices use pixel coordinates.  Automatic font-based
	;; scaling would enlarge the source without changing those bounds.
	(svg-image svg :scale 1 :ascent 'center)))))

(defun ghost--drop-avatar ()
  "Forget the avatar, and flush it from the image cache so a new one shows."
  (when (cdr ghost--avatar) (image-flush (cdr ghost--avatar) t))
  (when ghost--sprite-timer (cancel-timer ghost--sprite-timer))
  (setq ghost--avatar nil ghost--sprite nil ghost--sprite-timer nil ghost--sprite-reply nil))

;;;; Voice

;; The clip repeats a 20 ms pulse at 440 Hz, 28 times a second with gaps.
;; Keep one player going while text arrives, without queuing sounds.
(defconst ghost--voice-file
  (expand-file-name "ghost-voice.wav" (file-name-directory (or load-file-name buffer-file-name))))
(defconst ghost--voice-script
  (expand-file-name "ghost-voice.js" (file-name-directory ghost--voice-file)))
(defvar ghost--voice-player nil)
(defvar ghost--voice-timer nil
  "Pause timer, `starting' until playback begins, or nil while silent.")

(defun ghost--stop-voice ()
  (when (timerp ghost--voice-timer) (cancel-timer ghost--voice-timer))
  (when (process-live-p ghost--voice-player) (delete-process ghost--voice-player))
  (setq ghost--voice-timer nil ghost--voice-player nil))

;;;###autoload
(define-minor-mode ghost-voice-mode
  "Play blips while a reply streams into a visible `*ghost*' window.
Scrolling up keeps the sound on.  Hiding the window stops it.
Uses macOS AVFoundation.  Adjust the level with `ghost-voice-volume'."
  :global t :group 'ghost
  (cond ((not ghost-voice-mode) (ghost--stop-voice))
	((not (and (executable-find "osascript") (file-readable-p ghost--voice-file)
		   (file-readable-p ghost--voice-script)))
	 (setq ghost-voice-mode nil)
	 (user-error "Ghost voice needs macOS, ghost-voice.js and ghost-voice.wav"))))

(defun ghost--pause-voice ()
  "Keep the player ready across pauses in the same reply."
  (setq ghost--voice-timer nil)
  (if (and ghost--partial (process-live-p ghost--voice-player))
      (process-send-string ghost--voice-player "0")
    (ghost--stop-voice)))

(defun ghost--extend-voice ()
  "Count the pause from the start of playback or the latest text."
  (when (timerp ghost--voice-timer) (cancel-timer ghost--voice-timer))
  (setq ghost--voice-timer (run-at-time 0.18 nil #'ghost--pause-voice)))

(defun ghost--voice-output (player output)
  "Handle PLAYER's start acknowledgement or an error from osascript."
  (when (eq player ghost--voice-player)
    (if (equal output "1")
	(ghost--extend-voice)
      (ghost--stop-voice)
      (message "Ghost voice: %s" (string-trim output)))))

(defun ghost--voice (text)
  (when (and ghost-voice-mode (> ghost-voice-volume 0)
	     (ghost--visible-p) (string-match-p "[^[:space:]]" text))
    (with-demoted-errors "Ghost voice: %S"
      (unless (process-live-p ghost--voice-player)
	(ghost--stop-voice)
	(let ((default-directory temporary-file-directory)
	      (volume (number-to-string (min 1 ghost-voice-volume))))
	  (setq ghost--voice-player
		(make-process :name "ghost-voice" :connection-type 'pipe
			      :noquery t :sentinel #'ignore :filter #'ghost--voice-output
			      :command (list "osascript" "-l" "JavaScript" ghost--voice-script
					     ghost--voice-file volume)))))
      (cond ((timerp ghost--voice-timer) (ghost--extend-voice))
	    ((not ghost--voice-timer)
	     (process-send-string ghost--voice-player "1")
	     (setq ghost--voice-timer 'starting))))))

;;;; Transcript events

(defun ghost--working-p (&optional status)
  "Whether STATUS, by default the ghost's, shows a turn being answered.
An observation is background work: busy, which keeps the watch, but
nothing to show until its remark."
  (let ((status (or status ghost--status)))
    (and (alist-get 'busy status) (not (alist-get 'observing status)))))

(defun ghost--event (event)
  "Apply one watch EVENT to `*ghost*' and the status."
  (let-alist event
    (pcase .type
      ("snapshot"
       (ghost--stop-voice)
       (setq ghost--status .status ghost--running nil
	     ghost--session-id .transcript.session
             ghost--turn (and (ghost--working-p) (list (current-time))))
       (ghost--render-snapshot .transcript)
       (run-hook-with-args 'ghost-snapshot-functions .transcript))
      ("entry"
       (when (equal .entry.kind "tool")
         (setf (alist-get .entry.callId ghost--running nil t #'equal) nil))
       (ghost--write (lambda () (ghost--entry .entry)))
       ;; The reply is done: show it, even to a window scrolled up meanwhile.
       (when (and (equal .entry.kind "assistant") (seq-empty-p .entry.toolCalls))
	 (with-current-buffer (ghost--buffer)
	   (unless (region-active-p)
	     (ghost--follow (get-buffer-window-list nil nil t)))))
       (ghost--arrived .entry))
      ("text" (ghost--write (lambda () (ghost--voice (ghost--delta .delta))) ghost--partial))
      ("tool" (push (cons .callId .name) ghost--running))
      ("status"
       (ghost--set-status .status)
       (unless (alist-get 'busy .status) (setq ghost--running nil))
       (unless (ghost--visible-p) (ghost--arm-idle)))
      ("error" (message "ghost: %s" .message)))
    (when (ghost--working-p) (setq ghost--sending nil)))
  (ghost--update-activity)
  (force-mode-line-update t))

(defun ghost--set-status (status)
  "Take STATUS as the ghost's, timing its turn from busy to idle."
  (let ((was (ghost--working-p))
        (busy (ghost--working-p status)))
    (cond ((and busy (not was)) (setq ghost--sprite-cue nil ghost--turn (list (current-time))))
          ((and was (not busy) ghost--turn) (setcdr ghost--turn (current-time)))))
  (setq ghost--status status))

(defun ghost--arrived (entry)
  "Mark ENTRY and pass it to `ghost-notify-functions' if it is a hidden answer."
  (when ghost--sprite
    (setq ghost--sprite-reply
	  (let-alist entry
	    (and (ghost--working-p) (equal .kind "assistant")
		 (not .error) (not (string-empty-p .text)) (zerop (length .toolCalls))
		 ghost--turn))))
  (unless (ghost--visible-p)
    (let-alist entry
      (when (and (equal .kind "assistant")
                 (or (not (string-empty-p .text)) .error))
        (setq ghost--unseen t)
        (run-hook-with-args 'ghost-notify-functions entry)))
    (ghost--arm-idle)))

(defun ghost--write (fn &optional continuation)
  "Call FN in `*ghost*', writable; windows at its end follow it.
The others stay where they are, also when FN replaces the text they show.
A CONTINUATION appends text to an already highlighted streaming reply."
  (with-current-buffer (ghost--buffer)
    (let* ((inhibit-read-only t)
	   (windows (ghost--followers))
	   (others (mapcar (lambda (window)
			     (list window (window-start window) (window-point window)))
			   (seq-difference (get-buffer-window-list nil nil t) windows))))
      (save-excursion
	(funcall fn)
	(unless continuation (ghost--highlight-latest)))
      (unless (or windows others) (goto-char (point-max)))
      (pcase-dolist (`(,window ,start ,point) others)
	(unless (= start (window-start window))
	  (set-window-start window (min start (point-max)) t)
	  (set-window-point window (min point (point-max))))
	;; A selection only pauses following.
	(unless (region-active-p) (ghost--note-view window nil)))
      (ghost--follow windows))))

;; Repeat four pixels down each fringe, including on wrapped lines.
(when (fboundp 'define-fringe-bitmap)
  (define-fringe-bitmap 'ghost-left [#x0f] nil 8 '(center t))
  (define-fringe-bitmap 'ghost-right [#xf0] nil 8 '(center t)))

(defconst ghost--dialogue-sides
  (concat (propertize " " 'display '(left-fringe ghost-left ghost-dialogue-edge))
	  (propertize " " 'display '(right-fringe ghost-right ghost-dialogue-edge))))

(defconst ghost--dialogue-band
  (propertize (concat ghost--dialogue-sides
		      (propertize " " 'display '(space :width (1) :height (4)))
		      (propertize "\n" 'line-height t))
	      'face '(:extend t :foreground "#fff8e1" :background "#fff8e1")))

(defun ghost--highlight-reply ()
  "Frame the last reply without adding anything to the transcript text."
  (when ghost--dialogue (delete-overlay ghost--dialogue))
  (goto-char (point-max))
  (when-let* ((end (if ghost--partial (point-max)
		     (when (text-property-search-backward 'ghost-answer-end)
		       (1+ (point)))))
	      ((text-property-search-backward 'ghost-turn)))
    ;; Only the streaming overlay grows as more text arrives.
    (setq ghost--dialogue (make-overlay (point) end nil nil ghost--partial))
    (overlay-put ghost--dialogue 'face 'ghost-dialogue)
    (when (display-graphic-p)
      (overlay-put ghost--dialogue 'line-prefix ghost--dialogue-sides)
      (overlay-put ghost--dialogue 'wrap-prefix ghost--dialogue-sides)
      (overlay-put ghost--dialogue 'before-string ghost--dialogue-band)
      (overlay-put ghost--dialogue 'after-string
		   (if ghost--partial
		       (concat (propertize "\n" 'face 'ghost-dialogue) ghost--dialogue-band)
		     ghost--dialogue-band)))))

(defun ghost--fit-dialogue (window)
  "Drop the band above the last reply while WINDOW starts below it.
It is out of sight then, but redisplay, looking for the screen line to
start WINDOW at, stops at the band and goes to the top of the reply."
  (when (and ghost--dialogue (overlay-buffer ghost--dialogue) (display-graphic-p))
    (let ((band (and (<= (window-start window) (overlay-start ghost--dialogue))
		     ghost--dialogue-band)))
      (unless (eq band (overlay-get ghost--dialogue 'before-string))
	(overlay-put ghost--dialogue 'before-string band)))))

(defun ghost--highlight-latest ()
  "Highlight the newest timestamp and frame the last reply."
  (ghost--highlight-reply)
  (goto-char (point-max))
  (if (text-property-search-backward 'ghost-turn)
      (progn
	(unless ghost--latest-time
	  (setq ghost--latest-time (make-overlay (point) (point)))
	  (overlay-put ghost--latest-time 'face 'ghost-latest-time))
	(move-overlay ghost--latest-time (point) (next-single-property-change (point) 'face)))
    (when ghost--latest-time (delete-overlay ghost--latest-time))))

(defun ghost--note-view (window following)
  "Remember what WINDOW shows, and whether it is FOLLOWING the end."
  (set-window-parameter window 'ghost-view
			(list following (window-start window) (window-vscroll window t)
			      (window-point window))))

(defun ghost--following-p (window)
  "Whether WINDOW follows the end of `*ghost*', the current buffer.
Any move up since `ghost--note-view' lets go of the end, be it a pixel:
of the view, or in the selected window of point.  Only a move back down
to the end takes hold of it again, not that the end still shows."
  (cl-flet ((end-visible-p ()
	      ;; Unless selected, the header would be measured at the width of
	      ;; another window, and its picture at the wrong height.
	      (with-selected-window window (pos-visible-in-window-p (point-max)))))
    (pcase (window-parameter window 'ghost-view)
      ('nil (end-visible-p))
      (`(,following ,start ,vscroll ,point)
       (let* ((now (window-start window))
	      (moved (if (= now start) (- (window-vscroll window t) vscroll) (- now start)))
	      (selected (eq window (selected-window)))
	      ;; Evil steps back from the end of a line.
	      (at-end (>= (window-point window) (1- (point-max)))))
	 (if following
	     (and (>= moved 0) (or (not selected) at-end))
	   (or (and selected at-end (> (window-point window) point))
	       (and (> moved 0) (end-visible-p)))))))))

(defun ghost--followers ()
  "The windows of `*ghost*', the current buffer, that follow its end.
None do while text is selected."
  (unless (region-active-p)
    (seq-filter #'ghost--following-p (get-buffer-window-list nil nil t))))

(defun ghost--follow (windows)
  "Show the end of `*ghost*' on the bottom line of WINDOWS, with point there."
  (dolist (window windows)
    (with-selected-window window
      (goto-char (point-max))
      (recenter -1)
      ;; The frame of a reply is not a whole number of lines high, which can
      ;; leave the last line cut off, and redisplay would then center it.
      (when (display-graphic-p)
	(let ((tries 5))
	  (while (and (> tries 0) (not (pos-visible-in-window-p (point-max))))
	    (setq tries (1- tries))
	    (set-window-start nil (save-excursion
				    (goto-char (window-start))
				    (vertical-motion 1)
				    (point))
			      t))))
      (ghost--note-view window t))))

(defun ghost--resized (window)
  "Keep the end in view when WINDOW changes size."
  (with-current-buffer (window-buffer window)
    (when (memq window (ghost--followers))
      (ghost--follow (list window)))))

(defun ghost--render-snapshot (transcript)
  "Draw TRANSCRIPT in `*ghost*', replacing what was there.
The entries `ghost-clear' hid are left out, under a line that says so."
  (ghost--write
   (lambda ()
     (remove-overlays)
     (erase-buffer)
     (clrhash ghost--calls)
     (when ghost--partial (set-marker ghost--partial nil))
     (setq ghost--partial nil ghost--answering nil ghost--last-answer nil
           ghost--last-id nil)
     (let-alist transcript
       (ghost--drop-stale-mark .entries)
       (let ((hidden (seq-count #'ghost--hidden-p .entries)))
         (when (> hidden 0) (ghost--hidden-line hidden)))
       (seq-do (lambda (entry)
                 (if (ghost--hidden-p entry) (ghost--skip entry) (ghost--entry entry)))
               .entries)
       (when .partial (ghost--delta .partial))))))

(defun ghost--entry (entry)
  "Insert ENTRY where entries go: at the end, before an answer being written.
Its paths lead into the workspace of the input it answers, when known."
  (let-alist entry
    (setq ghost--last-id (max .id (or ghost--last-id .id)))
    ;; An answer replaces the text it was written as.
    (when (and (equal .kind "assistant") ghost--partial)
      (delete-region ghost--partial (point-max))
      (set-marker ghost--partial nil)
      (setq ghost--partial nil)
      (unless ghost--voice-timer (ghost--stop-voice)))
    (goto-char (or ghost--partial (point-max)))
    (pcase .kind
      ("user"
       ;; A new ask can come between two replies while the second streams.
       (when (and ghost--partial (get-text-property (point) 'line-prefix))
	 (delete-char 1))
       (unless (bobp) (insert "\n"))
       (let ((ghost-root (or .workspace ghost-root)))
	 (ghost--ask-entry .at (not .askId) .text .context))
       (setq ghost--answering (and .askId t)))
      ("assistant"
       (unless (string-empty-p .text)
	 (ghost--answer-label .at)
         (pcase-let ((`(,text ,html ,cue) (ghost--reply .text .html))
                     (ghost-root (or .workspace ghost-root)))
           (setq ghost--sprite-cue cue)
           (ghost--text text html)
           (put-text-property (1- (point)) (point) 'ghost-answer-end t)
           (setq ghost--last-answer text)))
       (when .error
         (insert (propertize (format "  %s\n" .error) 'face 'ghost-error)))
       (seq-do #'ghost--call .toolCalls))
      ("tool" (ghost--result entry))
      ("reset"
       (ghost--rule "new session")
       (when (and .handoff (not (string-empty-p .handoff)))
         (insert (propertize (string-trim-right .handoff) 'face 'shadow) "\n"))
       (setq ghost--answering nil))
      ("compaction" (ghost--rule "compacted")))))

(defun ghost--delta (delta)
  "Append DELTA to the answer and return the text shown after parsing cues."
  (goto-char (point-max))
  (unless ghost--partial
    (setq ghost--sprite-cue nil ghost--stream-dialogue (make-ghost--dialogue))
    (let ((start (point)))
      (ghost--answer-label nil)
      ;; Entries that come in meanwhile go before it: the marker moves past.
      (setq ghost--partial (copy-marker start t))))
  (let* ((previous (and ghost--sprite (ghost--speech-pose 'writing)))
         (parsed (ghost--dialogue-text delta (ghost--cue-names) ghost--stream-dialogue)))
    (setq ghost--sprite-cue (cdr parsed))
    (when (and previous (eq (car ghost--activity) 'writing)
               (not (eq previous (ghost--speech-pose 'writing))))
      (ghost--sprite-step 'writing))
    (insert (car parsed))
    (car parsed)))

(defun ghost--answer-label (at)
  "Start an answer at AT, drawing a rule between consecutive replies."
  (when (and (not (bobp)) (get-text-property (1- (point)) 'ghost-answer-end))
    ;; Stretch with the window and leave only a blank line in copied text.
    (insert (propertize "\n" 'line-prefix
			(propertize " " 'face 'ghost-reply-rule
				    'display '(space :align-to (- right 1))))))
  (ghost--label at (ghost--name) (not ghost--answering)))

(defun ghost--label (at who mark)
  "Insert the time AT and the label of WHO, with the MARK of an unasked entry."
  (insert (propertize
           (concat (propertize (ghost--time at) 'face 'ghost-time) " "
                   (if mark (propertize "◆ " 'face 'ghost-mark) "")
                   (propertize (concat who " ›")
                               'face (if (equal who "you")
                                         'ghost-you
                                       'ghost-label))
                   " ")
           'ghost-turn t)))

(defun ghost--ask-entry (at mark text &optional context)
  "Insert an ask of TEXT at AT, with the MARK of an unasked entry, on `ghost-ask'.
Its CONTEXT goes under it, dimmed: the first line, the rest folded."
  (let ((start (point)))
    (ghost--label at "you" mark)
    (ghost--text text)
    (when context
      (let* ((lines (split-string (string-trim context) "\n"))
             (rest (string-trim (string-join (cdr lines) "\n")))
             (key (unless (string-empty-p rest) (make-symbol "context"))))
        (insert (propertize (concat (if key "  ▸ " "    ") (car lines) "\n")
                            'face 'ghost-call 'ghost-call key))
        (when key (ghost--fold key rest))))
    (add-face-text-property start (point) 'ghost-ask t)))

(defun ghost--time (at)
  "The ISO time AT as HH:MM; now when there is none."
  (format-time-string
   "%H:%M" (and at (ignore-errors (encode-time (iso8601-parse at))))))

(defun ghost--text (text &optional html)
  "Insert TEXT and a newline, with buttons on its paths.
With HTML, TEXT is drawn from it; one that does not open with a
paragraph starts on a line of its own."
  (let ((start (point)))
    (if (not html)
        (insert (string-trim-right text) "\n")
      (unless (string-prefix-p "<p>" html) (insert "\n"))
      (insert (ghost--shr html) "\n"))
    (ghost--buttonize start (point))))

(defun ghost--rule (label)
  "Insert a rule with LABEL, where the conversation changed."
  (unless (bobp) (insert "\n"))
  (insert (propertize (format "  %s  " label) 'face 'ghost-rule) "\n"))

(defun ghost--call (call)
  "Insert the tool CALL as one line, its arguments folded under it."
  (let-alist call
    (let ((args (ghost--json .args)))
      (insert (propertize
               (format "  ▸ %s %s\n" .name
                       (truncate-string-to-width
                        (string-replace "\n" " " args) 100 nil nil "…"))
               'face 'ghost-call 'ghost-call .id))
      (ghost--fold .id args))))

(defun ghost--fold (key text)
  "Insert TEXT indented and folded, the body of the line KEY names.
`ghost-toggle-call' unfolds it.  It hides the newline before TEXT, not
the last one: next to the band of a reply, Emacs cannot move up from
hidden text, and scrolling up a line went to the top of the buffer."
  (let ((start (point)))
    (insert (ghost--indent text))
    (let ((overlay (make-overlay (1- start) (1- (point)))))
      (overlay-put overlay 'invisible t)
      (overlay-put overlay 'ghost-body t)
      (puthash key overlay ghost--calls))))

(defun ghost--result (entry)
  "Fold the result ENTRY under its call; show the call too when it is gone."
  (let-alist entry
    (unless (gethash .callId ghost--calls)
      (ghost--call `((id . ,.callId) (name . ,.name) (args . nil))))
    (let ((overlay (gethash .callId ghost--calls)))
      (save-excursion
        (goto-char (1+ (overlay-end overlay)))
        (insert (propertize (if .isError "    failed:\n" "    result:\n")
                            'face (if .isError 'ghost-error 'ghost-call))
                (ghost--indent
                 (truncate-string-to-width .text 4000 nil nil "…")))
        (move-overlay overlay (overlay-start overlay) (1- (point))))
      (when .isError
        (save-excursion
          (goto-char (overlay-start overlay))
          (forward-line 0)
          (add-face-text-property (point) (line-end-position)
                                  'ghost-error))))))

(defun ghost--json (value)
  "VALUE as one line of JSON."
  (if value (json-serialize value) "{}"))

(defun ghost--indent (text)
  "TEXT with each line indented, ending in a newline."
  (concat (replace-regexp-in-string "^" "      " (string-trim-right text))
          "\n"))

(defun ghost-toggle-call ()
  "Unfold the tool call or the ask's context at point, or fold it again."
  (interactive)
  (let ((overlay
         (or (gethash (get-text-property (line-beginning-position) 'ghost-call)
                      ghost--calls)
             (seq-find (lambda (overlay) (overlay-get overlay 'ghost-body))
                       (overlays-at (point))))))
    (unless overlay (user-error "Nothing folded here"))
    (let ((inhibit-read-only t)
          (fold (not (overlay-get overlay 'invisible))))
      (overlay-put overlay 'invisible fold)
      (goto-char (overlay-start overlay))
      (forward-line 0)
      (save-excursion
        (when (looking-at "  [▸▾]")
          (goto-char (+ (point) 2))
          (let ((properties (text-properties-at (point))))
            (delete-char 1)
            (insert (apply #'propertize (if fold "▸" "▾") properties))))))))

(defun ghost-next-turn ()
  "Move to the next entry's label."
  (interactive)
  (let ((start (point)))
    (forward-line 1)
    (while (not (or (eobp) (get-text-property (point) 'ghost-turn)))
      (forward-line 1))
    (unless (get-text-property (point) 'ghost-turn)
      (goto-char start)
      (user-error "No later turn"))))

(defun ghost-previous-turn ()
  "Move to the previous entry's label."
  (interactive)
  (let ((start (point)))
    (forward-line 0)
    (when (= (point) start) (forward-line -1))
    (while (not (or (bobp) (get-text-property (point) 'ghost-turn)))
      (forward-line -1))
    (unless (get-text-property (point) 'ghost-turn)
      (goto-char start)
      (user-error "No earlier turn"))))

(defun ghost-copy-answer ()
  "Copy the newest answer."
  (interactive)
  (unless ghost--last-answer (user-error "No answer yet"))
  (kill-new ghost--last-answer)
  (message "Copied the last answer"))

;;;; Clearing

;; `ghost-clear' hides entries by id, which pi-durable keeps ordered across
;; restarts; a count would shift when a reset or compaction drops entries.
;; `*ghost*' keeps only drawn text, so a change of the mark draws it again
;; from a new watch's snapshot.

(defun ghost-clear (&optional all)
  "Hide every entry `*ghost*' shows so far; with ALL, show them all again.
Only the view changes: the ghost keeps them in its context, and
`ghost-new' starts over.  What is hidden stays hidden after Emacs
restarts, as `ghost-clear-file' keeps it."
  (interactive "P")
  (cond (all (ghost--drop-mark))
        ((null ghost--last-id) (user-error "Nothing to clear"))
        (t (with-temp-file (ghost--clear-path)
             (insert (format "%d\n" ghost--last-id)))))
  (ghost--stop-watch)
  (ghost--ensure-watch))

(defun ghost--read-mark ()
  "The id in `ghost-clear-file'; nil when there is none."
  (when (file-readable-p (ghost--clear-path))
    (with-temp-buffer
      (insert-file-contents (ghost--clear-path))
      (let ((id (ignore-errors (read (current-buffer)))))
        (and (integerp id) id)))))

(defun ghost--drop-mark ()
  "Show every entry again, from the next snapshot on."
  (setq ghost--mark nil)
  (when (file-exists-p (ghost--clear-path)) (delete-file (ghost--clear-path))))

(defun ghost--drop-stale-mark (entries)
  "Drop the mark when ENTRIES are all older than it: the log was replaced.
Kept, it would hide the new log's entries up to it."
  (when (and ghost--mark
             (< (apply #'max -1 (seq-map (lambda (entry) (alist-get 'id entry))
                                         entries))
                ghost--mark))
    (ghost--drop-mark)))

(defun ghost--hidden-p (entry)
  "Non-nil when `ghost-clear' hid ENTRY."
  (and ghost--mark (<= (alist-get 'id entry) ghost--mark)))

(defun ghost--hidden-line (count)
  "Insert the line saying COUNT entries are hidden, and how to show them."
  (insert (propertize
           (substitute-command-keys
            (format "── %d earlier %s hidden · C-u %s shows them ──\n"
                    count (if (= count 1) "entry" "entries")
                    "\\<ghost-transcript-mode-map>\\[ghost-clear]"))
           'face 'shadow)))

(defun ghost--skip (entry)
  "Follow the hidden ENTRY as `ghost--entry' does, without drawing it."
  (let-alist entry
    (setq ghost--last-id (max .id (or ghost--last-id .id)))
    (pcase .kind
      ("user" (setq ghost--answering (and .askId t)))
      ("assistant" (unless (string-empty-p .text)
		     (setq ghost--last-answer (car (ghost--reply .text nil)))))
      ("reset" (setq ghost--answering nil)))))

;;;; The activity line

(defun ghost--update-activity ()
  "Follow what the ghost is doing on the activity line, timed from each change."
  (let ((label (ghost--activity-label)))
    (unless (equal label (car ghost--activity))
      (setq ghost--activity (and label (cons label (current-time))))
      (when ghost--sprite (ghost--sprite-step (ghost--sprite-state))))
    (cond ((and label (not ghost--activity-timer))
           (let ((interval (if ghost-spinner 0.1 1)))
             (setq ghost--activity-timer
                   (run-at-time interval interval #'ghost--draw-activity))))
          ((and (not label) ghost--activity-timer)
           (cancel-timer ghost--activity-timer)
           (setq ghost--activity-timer nil)))
    (ghost--draw-activity t)))

(defun ghost--activity-label ()
  "What the ghost is doing: a label, `writing', or nil when nothing."
  (cond ((not (ghost--working-p)) (and ghost--sending "sending"))
        (ghost--running
         (concat "running "
                 (string-join (delete-dups (reverse (mapcar #'cdr ghost--running)))
                              ", ")))
        (ghost--partial 'writing)
        (t "thinking")))

(defun ghost--draw-activity (&optional follow)
  "Draw `ghost--activity' at the end of `*ghost*', or take it away.
With FOLLOW, windows that showed the end follow it."
  (when-let* ((buffer (get-buffer "*ghost*")))
    (with-current-buffer buffer
      (force-mode-line-update)
      (let ((text (ghost--activity-text))
            (windows (and follow (ghost--followers))))
        (cond (text
               ;; A snapshot removes every overlay, ours too.
               (unless (and ghost--activity-overlay
                            (eq (overlay-buffer ghost--activity-overlay) buffer))
                 (setq ghost--activity-overlay (make-overlay 1 1)))
               (move-overlay ghost--activity-overlay (point-max) (point-max))
              ;; At the same position an after-string goes inside the
              ;; reply's lower border, a before-string below it.
	      (let ((writing (eq (car ghost--activity) 'writing)))
		(overlay-put ghost--activity-overlay 'after-string (and writing text))
		(overlay-put ghost--activity-overlay 'before-string (unless writing text))))
              (ghost--activity-overlay
               (delete-overlay ghost--activity-overlay)
               (setq ghost--activity-overlay nil)))
        (ghost--follow windows)))))

(defun ghost--activity-text ()
  "The activity line for `ghost--activity', in the current buffer.
Without one, the line that says the last turn is done; nil before a turn.
It ends without a newline: after one, `recenter' would not put it on the
bottom line."
  (pcase-let ((`(,label . ,since) ghost--activity)
              (`(,start . ,end) ghost--turn))
    (cond ((eq label 'writing) (propertize "▍" 'face 'ghost-activity))
          (label
           (let ((frame (if ghost-spinner
                            (string (aref ghost-spinner
                                          (mod (floor (* 10 (float-time)))
                                               (length ghost-spinner))))
                          "…")))
             (ghost--end-line (format "%s %s · %s" frame label
                                      (ghost--duration since))
                              'ghost-activity)))
          (end (ghost--end-line (format "✓ done · %s" (ghost--duration start end))
                                'ghost-done)))))

(defun ghost--end-line (text face)
  "TEXT in FACE as a line of its own at the end of the current buffer."
  (propertize (concat (if (memq (char-before (point-max)) '(nil ?\n)) "" "\n")
                      "  " text)
              'face face))

(defun ghost--duration (since &optional until)
  "The time from SINCE to UNTIL, else to now, as 5s or 1m 15s."
  (let ((seconds (floor (float-time (time-subtract until since)))))
    (if (< seconds 60)
        (format "%ds" seconds)
      (format "%dm %02ds" (/ seconds 60) (% seconds 60)))))

(provide 'ghost)
;;; ghost.el ends here
