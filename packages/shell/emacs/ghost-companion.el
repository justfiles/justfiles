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
;;                           to dismiss it.  Summoning calls no model.
;;   `ghost-companion-look'  invite it to look now at the region, else at
;;                           the lines around point, unsaved text and all.
;;
;; A look is a `ghost observe' of the excerpt: activity, not a question.
;; The ghost may make a remark, which `*ghost*' shows as an ordinary answer
;; when it arrives, without opening or selecting it, or stay silent.  Ask it
;; "Why?" with `ghost-ask' as after any answer.  Only a local file whose
;; Ghost workspace is the summoned project is looked at.  A switch of agent, workspace or KB dismisses the
;; companion; a look already sent stays with the conversation it was sent
;; to.  See packages/ghost/COMPANION.md.

;;; Code:

(require 'ghost)

(defconst ghost-companion--around 20
  "Lines before and after point a look takes without a region.")

(defconst ghost-companion--limit 16000
  "Characters of the excerpt a look sends at most; the rest is omitted.")

(defvar ghost-companion--session nil
  "The summoned companion as (SELECTION), or nil when dismissed.
Each summon makes a new list.  A look keeps the list it was sent from,
and its outcome is dropped when this is no longer that list.")

(defvar ghost-companion--process nil
  "The `ghost observe' process of the look in flight, or nil.")

(defvar ghost-companion--pending nil
  "A look waiting for the watch to connect, or nil.
It is (SESSION TEXT DIR WATCH TIME): the watch it waits for, and when
it was invited.")

;;;###autoload
(define-minor-mode ghost-companion-mode
  "Summon the ghost to the project of the current buffer, or dismiss it.
It stays with the selection `*ghost*' shows, its agent, workspace and
KB; switching to another dismisses it.  Summoning calls no model:
`ghost-companion-look' invites a look."
  :global t
  :group 'ghost
  :lighter " Companion"
  (remove-hook 'ghost-selection-change-hook #'ghost-companion--selection-changed)
  (remove-hook 'ghost-snapshot-functions #'ghost-companion--connected)
  (setq ghost-companion--session nil ghost-companion--process nil
        ghost-companion--pending nil)
  (when ghost-companion-mode
    (condition-case err
        (progn
          ;; A pinned workspace would otherwise let a remote buffer through.
          (when (file-remote-p default-directory)
            (user-error "Summon the ghost from a local buffer"))
          (ghost--select)
          (setq ghost-companion--session (list ghost--selection))
          (add-hook 'ghost-selection-change-hook #'ghost-companion--selection-changed)
          (message "Ghost companion: %s" (ghost--selection-label)))
      (error (setq ghost-companion-mode nil)
             (signal (car err) (cdr err))))))

(defun ghost-companion--selection-changed ()
  "Dismiss the companion when `*ghost*' shows another selection than its own."
  (unless (equal ghost--selection (car ghost-companion--session))
    (ghost-companion-mode -1)
    (message "Ghost companion dismissed: Ghost switched to %s"
             (ghost--selection-label))))

;;;###autoload
(defun ghost-companion-look ()
  "Invite the summoned ghost to look at the region, else around point.
The excerpt goes as an observation, not a question: the ghost may
remark on it in `*ghost*', or stay silent."
  (interactive)
  (unless ghost-companion-mode
    (user-error "Summon the ghost first with `ghost-companion-mode'"))
  (unless (ghost-companion--source-p)
    (user-error "Not a file of the summoned project, %s"
                (alist-get 'root (car ghost-companion--session))))
  (when (or (process-live-p ghost-companion--process)
            (and ghost-companion--pending
                 (eq (nth 3 ghost-companion--pending) ghost--watch)
                 (process-live-p ghost--watch)))
    (user-error "The ghost is still looking"))
  (if (ghost-companion--busy-p)
      (ghost-companion--busy)
    (let ((session ghost-companion--session)
          (text (ghost-companion--batch))
          (dir (ghost--local-dir (file-name-directory (buffer-file-name)))))
      (deactivate-mark)
      ;; Hooks ran meanwhile, of `ghost-context' and the mark; one may
      ;; have dismissed the companion or switched the selection.
      (unless (eq session ghost-companion--session)
        (user-error "The ghost companion was dismissed; nothing was sent"))
      (ghost-companion--send session text dir))))

(defun ghost-companion--source-p ()
  "Non-nil when the current buffer visits a local file of the summoned project.
Its Ghost workspace must be the summoned one too, as for a file of a
nested project it is not: `ghost-ask' from there would go elsewhere."
  (let ((file (buffer-file-name))
        (root (alist-get 'root (car ghost-companion--session))))
    (and file root
         (not (file-remote-p file))
         (file-in-directory-p file root)
         (equal (directory-file-name (file-truename (ghost--workspace)))
                (directory-file-name (file-truename root))))))

(defun ghost-companion--batch ()
  "Where the look was invited, and the region or the lines around point.
At most `ghost-companion--limit' characters of them, with a note of
what is left out: the end of a region, or what lies farthest from point."
  (let* ((region (use-region-p))
         (beg (if region
                  (region-beginning)
                (save-excursion (forward-line (- ghost-companion--around)) (point))))
         (end (if region
                  (region-end)
                (save-excursion (forward-line ghost-companion--around)
                                (line-end-position))))
         (cut (> (- end beg) ghost-companion--limit)))
    (when cut
      (if region
          (setq end (save-excursion
                      (goto-char (+ beg ghost-companion--limit))
                      (if (> (line-beginning-position) beg) (line-beginning-position) (point))))
        ;; Half before point and half after, at whole lines where that
        ;; keeps the line of point.
        (let ((from (max beg (- (point) (/ ghost-companion--limit 2))))
              (to (min end (+ (point) (/ ghost-companion--limit 2))))
              (bol (pos-bol))
              (eol (pos-eol)))
          (setq beg (save-excursion
                      (goto-char from)
                      (if (or (bolp) (> (pos-bol 2) bol)) from (pos-bol 2)))
                end (save-excursion
                      (goto-char to)
                      (if (or (eolp) (< (pos-eol 0) eol)) to (pos-eol 0)))))))
    (concat "The user invited a look in Emacs.  " (ghost-context) "\n\n"
            (when (buffer-modified-p)
              "The excerpt is the buffer's text, with changes not yet saved.\n\n")
            (cdr (ghost--region-context beg end))
            (when cut
              (if region
                  (format "\n[Omitted: the rest of the region, after line %d.]\n"
                          (line-number-at-pos (1- end) t))
                (format "\n[Omitted: what lies beyond these %d characters around point.]\n"
                        ghost-companion--limit))))))

(defun ghost-companion--busy-p ()
  "Non-nil while an ask from Emacs is out or the ghost is busy."
  (or (> ghost--asks 0) (alist-get 'busy ghost--status)))

(defun ghost-companion--send (session text dir)
  "Send TEXT from DIR in SESSION once the watch has connected.
The remark then comes to the watch as a new entry, which marks it
unseen when `*ghost*' is hidden; drawn in the snapshot of a watch that
started after it, it would not be."
  (if ghost--status
      (ghost-companion--observe session text dir)
    (condition-case err
        (progn
          (ghost--ensure-watch)
          (setq ghost-companion--pending
                (list session text dir ghost--watch (current-time)))
          (add-hook 'ghost-snapshot-functions #'ghost-companion--connected))
      (file-error
       (ghost-companion--unavailable err)))))

(defun ghost-companion--connected (transcript)
  "Send the look that waited for the watch, whose snapshot has TRANSCRIPT.
Summoning or dismissing drops a waiting look.  It is dropped too when
this is another watch, as the one it waited for ended without a
snapshot; when the session was reset since the look; or when the ghost
is busy."
  (remove-hook 'ghost-snapshot-functions #'ghost-companion--connected)
  (pcase-let ((`(,session ,text ,dir ,watch ,time) ghost-companion--pending))
    (setq ghost-companion--pending nil)
    (cond ((not (and session (eq watch ghost--watch))))
          ((ghost-companion--reset-since-p transcript time)
           (message "ghost: a new session began; the look was not sent"))
          ((ghost-companion--busy-p) (ghost-companion--busy))
          (t (ghost-companion--observe session text dir)))))

(defun ghost-companion--reset-since-p (transcript time)
  "Non-nil when TRANSCRIPT has a reset at TIME or after."
  (seq-some (lambda (entry)
              (let-alist entry
                (and (equal .kind "reset") .at
                     (ignore-errors
                       (not (time-less-p (encode-time (iso8601-parse .at)) time))))))
            (alist-get 'entries transcript)))

(defun ghost-companion--observe (session text dir)
  "Send TEXT with `ghost observe' from DIR in the selection of SESSION."
  (let* ((default-directory dir)
         (process-environment (ghost--environment (car session)))
         (proc (condition-case err
                   (make-process
                    :name "ghost-observe"
                    :command (list ghost-program "observe" "--json")
                    :connection-type 'pipe
                    :coding 'utf-8
                    :noquery t
                    :filter (lambda (proc chunk)
                              (ghost--lines proc chunk
                                            (lambda (line) (ghost-companion--line proc line))))
                    :sentinel #'ghost-companion--ended)
                 (file-error (ghost-companion--unavailable err) nil))))
    (when proc
      (process-put proc 'ghost-companion session)
      (setq ghost-companion--process proc)
      (process-send-string proc text)
      (process-send-eof proc)
      ;; Keep a hidden watch for the remark until the ghost says it is
      ;; busy, which keeps it from then on.
      (ghost--arm-idle))))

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
  "Report how the look PROC ended, unless its companion was dismissed since."
  (unless (process-live-p proc)
    (when (eq proc ghost-companion--process)
      (setq ghost-companion--process nil))
    (when (eq (process-get proc 'ghost-companion) ghost-companion--session)
      (ghost-companion--report proc))))

(defun ghost-companion--report (proc)
  "Say how the look PROC ended: silence, busy, a failure or an old CLI.
A remark says nothing here: `*ghost*' shows it from the watch."
  (let-alist (process-get proc 'ghost-reply)
    (pcase .type
      ("observed"
       (pcase .status
         ("remark")
         ("silent" (message "ghost: looked, nothing to say"))
         ("busy" (ghost-companion--busy))
         (_ (message "ghost: the look failed: %s: %s" .failure.kind .failure.message))))
      ("error" (message "ghost: the look failed: %s" .message))
      (_ (message "ghost: %s"
                  (if (eql (process-exit-status proc) 2)
                      (format "%s cannot observe; upgrade the ghost CLI" ghost-program)
                    (format "the look failed: %s"
                            (or (process-get proc 'ghost-stderr) "no answer"))))))))

(defun ghost-companion--busy ()
  "Say the ghost was busy, so nothing was sent."
  (message "ghost: busy, nothing was sent; look again when it is idle"))

(provide 'ghost-companion)
;;; ghost-companion.el ends here
