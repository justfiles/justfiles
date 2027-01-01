;;; ghost-test.el --- Tests for ghost.el -*- lexical-binding: t; -*-

;; Run from this directory:
;;   emacs -Q --batch -L . -l ghost-test.el -f ert-run-tests-batch-and-exit

;;; Code:

(require 'cl-lib)
(require 'ert)
(require 'ghost)

(defun ghost-test--entry (&rest fields)
  "A transcript entry alist from FIELDS, a plist."
  (let (entry)
    (while fields
      (push (cons (intern (substring (symbol-name (pop fields)) 1)) (pop fields))
            entry))
    (nreverse entry)))

(defmacro ghost-test--with-transcript (&rest body)
  "Run BODY with a fresh `*ghost*' and no watch."
  `(let ((ghost--selection nil) (ghost--selection-key nil) (ghost--watch nil) (ghost--status nil) (ghost--unseen nil)
         (ghost--idle-timer nil) (ghost--restart-timer nil) (ghost--asks 0) (ghost--partial nil)
         (ghost--answering nil) (ghost--last-answer nil) (ghost--name "ghost") (ghost--avatar nil)
         (ghost--calls (make-hash-table :test #'equal))
         (ghost--sending nil) (ghost--running nil) (ghost--activity nil)
         (ghost--activity-overlay nil) (ghost--activity-timer nil) (ghost--turn nil)
	 (ghost--sprite nil) (ghost--sprite-timer nil) (ghost--sprite-reply nil) (ghost--sprite-cue nil) (ghost--scene-preview nil)
	 (ghost--mark nil) (ghost--last-id nil) (ghost--session-id nil)
         (ghost-clear-file (make-temp-name
                            (expand-file-name "ghost-clear" temporary-file-directory))))
     (when (get-buffer "*ghost*") (kill-buffer "*ghost*"))
     (unwind-protect (progn ,@body)
       (ghost--stop-watch)
       (when ghost--activity-timer (cancel-timer ghost--activity-timer))
       (when ghost--idle-timer (cancel-timer ghost--idle-timer))
       (when (get-buffer "*ghost*") (kill-buffer "*ghost*"))
       (when (file-exists-p ghost-clear-file) (delete-file ghost-clear-file)))))

(defun ghost-test--text ()
  "The visible text of `*ghost*'."
  (with-current-buffer "*ghost*"
    (let ((text "") (pos (point-min)))
      (while (< pos (point-max))
        (let ((next (next-char-property-change pos)))
          (unless (invisible-p pos)
            (setq text (concat text (buffer-substring-no-properties pos next))))
          (setq pos next)))
      text)))

(defun ghost-test--snapshot (&rest entries)
  "A snapshot event of ENTRIES, idle."
  `((type . "snapshot")
    (transcript (session . ,(or (seq-some (lambda (entry)
					    (when (equal (alist-get 'kind entry) "reset")
					      (alist-get 'id entry))) entries) 0))
		(entries . ,(vconcat entries)))
    (status (busy) (queued . 0))))

(ert-deftest ghost-test-renders-a-turn-with-folded-tool-calls ()
  (ghost-test--with-transcript
   (ghost--event
    (ghost-test--snapshot
     (ghost-test--entry :id 1 :kind "user" :text "Read it." :askId "a"
                        :at "2026-10-21T09:05:00Z")
     (ghost-test--entry :id 2 :kind "assistant" :text ""
                        :toolCalls `[((id . "c1") (name . "read")
                                      (args (path . "/a.md")))])
     (ghost-test--entry :id 3 :kind "tool" :callId "c1" :name "read"
                        :text "the notes" :isError nil)
     (ghost-test--entry :id 4 :kind "assistant" :text "Done." :toolCalls [])))
   (let ((text (ghost-test--text)))
     (should (string-match-p "you › Read it\\." text))
     (should (string-match-p "  ▸ read {\"path\":\"/a.md\"}\n.*ghost › Done\\."
                             text))
     (should-not (string-match-p "the notes" text))
     (should-not (string-match-p "◆" text)))
   (with-current-buffer "*ghost*"
     ;; The ask, label to newline, is set off; the answer is not.
     (goto-char (point-min))
     (should (memq 'ghost-ask (ensure-list (get-text-property (point) 'face))))
     (search-forward "Read it.")
     (should (memq 'ghost-ask (ensure-list (get-text-property (point) 'face))))
     (search-forward "Done")
     (should-not (memq 'ghost-ask (ensure-list (get-text-property (point) 'face))))
     (goto-char (point-min))
     (search-forward "▸ read")
     (ghost-toggle-call)
     (should (string-match-p "▾ read .*\n.*\n    result:\n      the notes"
                             (ghost-test--text)))
     (ghost-toggle-call)
     (should-not (string-match-p "the notes" (ghost-test--text))))
   (should (equal ghost--last-answer "Done."))))

;; Emacs cannot move a line up from hidden text that meets a newline in an
;; overlay string, as at the frame of a reply: a scroll went to the top.
(ert-deftest ghost-test-scrolls-up-past-a-fold-that-ends-at-a-reply ()
  (ghost-test--with-transcript
   (ghost--event
    (apply #'ghost-test--snapshot
	   (mapcan (lambda (n)
		     (let ((call (format "c%d" n)))
		       (list (ghost-test--entry :id (* 3 n) :kind "assistant" :text ""
						:toolCalls `[((id . ,call) (name . "read") (args (path . "/a.md")))])
			     (ghost-test--entry :id (+ 1 (* 3 n)) :kind "tool" :callId call :name "read"
						:text "the\nnotes" :isError nil)
			     (ghost-test--entry :id (+ 2 (* 3 n)) :kind "assistant" :toolCalls []
						:text (string-join (make-list 60 "Done.") "\n\n")))))
		   (number-sequence 1 4))))
   (with-current-buffer "*ghost*"
     (goto-char (point-max))
     (text-property-search-backward 'ghost-turn)
     (let ((reply (point)))
       (should-not (invisible-p (1- reply)))
       (when (display-graphic-p)
	 (save-window-excursion
	   (switch-to-buffer (current-buffer))
	   (set-window-start nil reply)
	   (redisplay t)
	   (scroll-down 1)
	   (redisplay t)
	   (should (< (window-start) reply))
	   (should (= 1 (count-screen-lines (window-start) reply)))))))))

(ert-deftest ghost-test-draws-an-asks-context-dimmed-with-the-region-folded ()
  (ghost-test--with-transcript
   (ghost--event
    (ghost-test--snapshot
     (ghost-test--entry :id 1 :kind "user" :text "What does this do?" :askId "a"
                        :context (concat "From Emacs: /code/x.ts, line 2\n\n"
                                         "From /code/x.ts, line 2:\n\n```ts\ntwo\n```\n"))
     (ghost-test--entry :id 2 :kind "user" :text "And this?" :askId "b"
                        :context "From Emacs: the buffer *scratch*, line 1")))
   (should (string-match-p
            (concat "you › What does this do\\?\n"
                    "  ▸ From Emacs: /code/x.ts, line 2\n"
                    "\n[0-9:]+ you › And this\\?\n"
                    "    From Emacs: the buffer \\*scratch\\*, line 1\n\\'")
            (ghost-test--text)))
   (with-current-buffer "*ghost*"
     (goto-char (point-min))
     (search-forward "▸ From Emacs")
     (should (memq 'ghost-call (ensure-list (get-text-property (point) 'face))))
     (should (memq 'ghost-ask (ensure-list (get-text-property (point) 'face))))
     (ghost-toggle-call)
     (should (string-match-p
              (concat "  ▾ From Emacs: /code/x.ts, line 2\n"
                      "      From /code/x.ts, line 2:\n      \n      ```ts\n      two\n")
              (ghost-test--text)))
     (ghost-toggle-call)
     (should-not (string-match-p "```" (ghost-test--text))))))

(ert-deftest ghost-test-separates-replies-and-highlights-only-the-latest-time ()
  (ghost-test--with-transcript
   (let ((first (ghost-test--entry :id 1 :kind "assistant" :text "One."
				   :at "2026-12-15T03:00:00Z"))
	 (second (ghost-test--entry :id 2 :kind "assistant" :text "Two."
				    :at "2026-12-15T03:01:00Z")))
     (ghost--event (ghost-test--snapshot first))
     (with-current-buffer "*ghost*"
       (should (eq (get-char-property (point-min) 'face) 'ghost-latest-time))
       (ghost--event '((type . "text") (delta . "Tw")))
       (ghost--event '((type . "text") (delta . "o")))
       (should (string-match-p "One\\.\n\n[0-9:]+ ◆ ghost › Two\\'" (ghost-test--text)))
       (should (eq (get-char-property (point-min) 'face) 'ghost-time))
       (ghost-previous-turn)
       (should (eq (get-char-property (point) 'face) 'ghost-latest-time))
       (should (get-text-property (1- (point)) 'line-prefix))
       (ghost--event `((type . "entry") (entry . ,second)))
       (let ((live (ghost-test--text)))
	 (should (string-match-p "One\\.\n\n[0-9:]+ ◆ ghost › Two\\.\n\\'" live))
	 (ghost--event (ghost-test--snapshot first second))
	 (should (equal live (ghost-test--text))))
       (goto-char (point-min))
       (ghost-next-turn)
       (let ((rule (get-text-property (1- (point)) 'line-prefix)))
	 (should (eq (get-text-property 0 'face rule) 'ghost-reply-rule)))
       (should (eq (get-char-property (point) 'face) 'ghost-latest-time))
       (should-not (eq (get-char-property (+ (point) 5) 'face) 'ghost-latest-time))
       (ghost-previous-turn)
       (should (eq (get-char-property (point) 'face) 'ghost-time))
       (should (equal ghost--last-answer "Two."))))))

(ert-deftest ghost-test-dialogue-follows-only-the-latest-reply ()
  (ghost-test--with-transcript
   (let* ((first (ghost-test--entry :id 1 :kind "assistant" :text "One"))
	  (second (ghost-test--entry :id 2 :kind "assistant" :text "Two\nlines"))
	  (ask (ghost-test--entry :id 3 :kind "user" :text "Next?")))
     (ghost--event (ghost-test--snapshot first))
     (ghost--event '((type . "text") (delta . "Tw")))
     (ghost--event '((type . "text") (delta . "o")))
     (with-current-buffer "*ghost*"
       (should (= (overlay-end ghost--dialogue) (point-max)))
       (should (= (overlay-start ghost--dialogue) (overlay-start ghost--latest-time)))
       (should-not (memq ghost--dialogue (overlays-at (point-min))))
       (ghost--event `((type . "entry") (entry . ,second)))
       (ghost--event `((type . "entry") (entry . ,ask)))
       (let ((start (overlay-start ghost--dialogue)) (end (overlay-end ghost--dialogue)))
	 (should (string-suffix-p "ghost › Two\nlines\n" (buffer-substring start end)))
	 (should (< end (overlay-start ghost--latest-time)))
	 (ghost--event (ghost-test--snapshot first second ask))
	 (should (= start (overlay-start ghost--dialogue)))
	 (should (= end (overlay-end ghost--dialogue))))))))

(ert-deftest ghost-test-ask-before-a-streaming-reply-removes-the-rule ()
  (ghost-test--with-transcript
   (ghost--event (ghost-test--snapshot
		  (ghost-test--entry :id 1 :kind "assistant" :text "One.")))
   (ghost--event '((type . "text") (delta . "Two")))
   (ghost--event '((type . "entry")
		   (entry (id . 2) (kind . "user") (text . "More?") (askId . "a"))))
   (with-current-buffer "*ghost*"
     (should-not (text-property-not-all (point-min) (point-max) 'line-prefix nil))
     (should (string-match-p "you › More\\?\n[0-9:]+ .*ghost › Two\\'" (ghost-test--text)))
     (should (eq (get-char-property ghost--partial 'face) 'ghost-latest-time)))))

(ert-deftest ghost-test-voice-follows-only-visible-live-text ()
  (ghost-test--with-transcript
   (let ((ghost-voice-mode nil) (visible t) players commands
	 (snapshot (ghost-test--snapshot)))
     (should (file-readable-p ghost--voice-file))
     (should (file-readable-p ghost--voice-script))
     (cl-letf (((symbol-function 'ghost--visible-p) (lambda () visible))
	       ((symbol-function 'process-send-string)
		(lambda (_ command) (push command commands)))
	       ((symbol-function 'make-process)
		(lambda (&rest args)
		  (car (push (make-pipe-process :name "voice-test" :noquery t
						:filter (plist-get args :filter)) players)))))
       (ghost--event '((type . "text") (delta . "off")))
       (setq ghost-voice-mode t)
       (setf (alist-get 'busy (alist-get 'status snapshot)) t)
       (setf (alist-get 'partial (alist-get 'transcript snapshot)) "H")
       (ghost--event snapshot)
       (ghost--event '((type . "text") (delta . " \n")))
       (ghost--event '((type . "text") (delta . "[plea")))
       (ghost--event '((type . "text") (delta . "sed] ")))
       (should (equal ghost--sprite-cue "pleased"))
       (should-not players)
       (setq visible nil)
       (ghost--event '((type . "text") (delta . "e")))
       (should-not players)
       (setq visible t)
       (ghost--event '((type . "text") (delta . "ll")))
       (ghost--event '((type . "text") (delta . "o")))
       (should (= 1 (length players)))
       (should (process-live-p (car players)))
       (funcall (process-filter (car players)) (car players) "1")
       (should (timerp ghost--voice-timer))
       (sleep-for 0.25)
       (should-not ghost--voice-timer)
       (should (process-live-p (car players)))
       (ghost--event '((type . "text") (delta . "!")))
       (should (= 1 (length players)))
       (should (equal commands '("1" "0" "1")))
       (funcall (process-filter (car players)) (car players) "1")
       (should (timerp ghost--voice-timer))
       (ghost--event `((type . "entry")
		       (entry . ,(ghost-test--entry :id 1 :kind "assistant"
					    :text "Hello!" :toolCalls []))))
       (should (process-live-p (car players)))
       (setq visible nil)
       (ghost--windows-changed nil)
       (should-not (process-live-p (car players)))
       (should-not ghost--voice-timer)))))

(ert-deftest ghost-test-streams-an-answer-and-replaces-it-with-the-entry ()
  (ghost-test--with-transcript
   (ghost--event (ghost-test--snapshot
                  (ghost-test--entry :id 1 :kind "user" :text "Hi" :askId "a")))
   (ghost--event '((type . "text") (delta . "Hel")))
   (ghost--event '((type . "text") (delta . "lo")))
   (should (string-suffix-p "ghost › Hello" (ghost-test--text)))
   ;; An input that arrives meanwhile goes above the answer being written.
   (ghost--event `((type . "entry")
                   (entry . ,(ghost-test--entry :id 2 :kind "user"
                                                :text "And?" :askId "b"))))
   (should (string-match-p "you › And\\?\n.*ghost › Hello\\'" (ghost-test--text)))
   (with-current-buffer "*ghost*"
     (should (eq (get-char-property ghost--partial 'face) 'ghost-latest-time)))
   (ghost--event `((type . "entry")
                   (entry . ,(ghost-test--entry :id 3 :kind "assistant"
                                                :text "Hello there."
                                                :toolCalls []))))
   (let ((text (ghost-test--text)))
     (should (string-suffix-p "ghost › Hello there.\n" text))
     (should-not (string-match-p "Hello\\(\n\\|\\'\\)" text)))
   (should-not ghost--partial)))

(defun ghost-test--activity ()
  "The activity line at the end of `*ghost*', nil when there is none."
  (with-current-buffer "*ghost*"
    (when ghost--activity-overlay
      (or (overlay-get ghost--activity-overlay 'after-string)
	  (overlay-get ghost--activity-overlay 'before-string)))))

(ert-deftest ghost-test-shows-what-the-ghost-is-doing-at-the-end ()
  (ghost-test--with-transcript
   (let ((ghost-spinner nil))
     (ghost--event (ghost-test--snapshot))
     (should-not (ghost-test--activity))
     ;; Sent, before the ghost takes it up.
     (setq ghost--sending t)
     (ghost--update-activity)
     (should (equal (ghost-test--activity) "  … sending · 0s"))
     (ghost--event '((type . "status") (status (busy . t) (queued . 0))))
     (ghost--event `((type . "entry")
                     (entry . ,(ghost-test--entry :id 1 :kind "user" :text "Hi"
                                                  :askId "a"))))
     (should-not ghost--sending)
     (should (equal (ghost-test--activity) "  … thinking · 0s"))
     (setcdr ghost--activity (time-subtract nil 75))
     (ghost--draw-activity)
     (should (equal (ghost-test--activity) "  … thinking · 1m 15s"))
     ;; While it writes, a cursor after the text.
     (ghost--event '((type . "text") (delta . "Let me look")))
     (should (equal (ghost-test--activity) "▍"))
     (ghost--event `((type . "entry")
                     (entry . ,(ghost-test--entry
                                :id 2 :kind "assistant" :text "Let me look."
                                :toolCalls [((id . "c1") (name . "bash") (args))
                                            ((id . "c2") (name . "read") (args))]))))
     (ghost--event '((type . "tool") (callId . "c1") (name . "bash")))
     (ghost--event '((type . "tool") (callId . "c2") (name . "read")))
     (should (equal (ghost-test--activity) "  … running bash, read · 0s"))
     (ghost--event `((type . "entry")
                     (entry . ,(ghost-test--entry :id 3 :kind "tool" :callId "c1"
                                                  :name "bash" :text "ok"))))
     (should (equal (ghost-test--activity) "  … running read · 0s"))
     ;; A snapshot drops the overlay, and the next draw makes it again.
     (ghost--event `((type . "snapshot") (transcript (entries . []))
                     (status (busy . t) (queued . 0))))
     (should (equal (ghost-test--activity) "  … thinking · 0s"))
     ;; Done, it says so, timed from when the turn began.
     (setcar ghost--turn (time-subtract nil 75))
     (ghost--event '((type . "status") (status (busy) (queued . 0))))
     (should (equal (ghost-test--activity) "  ✓ done · 1m 15s"))
     (should-not ghost--activity-timer)
     ;; A new watch starts without it.
     (ghost--event (ghost-test--snapshot))
     (should-not (ghost-test--activity)))))

(ert-deftest ghost-test-shows-no-activity-for-an-observation ()
  (ghost-test--with-transcript
   (let ((ghost-spinner nil))
     (ghost--event (ghost-test--snapshot))
     (ghost--event '((type . "status") (status (busy . t) (observing . t) (queued . 0))))
     (should-not (ghost-test--activity))
     (should-not ghost--turn)
     (should (equal (ghost--state) (propertize "● Ready" 'face 'success)))
     ;; Still busy for the watch, which a hidden transcript keeps until the remark.
     (should (alist-get 'busy ghost--status))
     (let ((stopped nil))
       (cl-letf (((symbol-function 'ghost--visible-p) #'ignore)
                 ((symbol-function 'ghost--arm-idle) #'ignore)
                 ((symbol-function 'ghost--stop-watch) (lambda () (setq stopped t))))
         (ghost--idle))
       (should-not stopped))
     (ghost--event `((type . "snapshot") (transcript (entries . []))
                     (status (busy . t) (observing . t) (queued . 0))))
     (should-not (ghost-test--activity))
     ;; Its remark arrives as an ordinary answer; the end shows nothing either.
     (ghost--event `((type . "entry")
                     (entry . ,(ghost-test--entry :id 1 :kind "assistant"
                                                  :text "Try x." :toolCalls []))))
     (ghost--event '((type . "status") (status (busy) (queued . 0))))
     (should-not (ghost-test--activity))
     (should (string-suffix-p "Try x.\n" (ghost-test--text))))))

;; Batch Emacs sees no position as visible: count lines there instead.
(defmacro ghost-test--with-visible-positions (&rest body)
  "Run BODY where `pos-visible-in-window-p' works for the end, also in batch."
  `(cl-letf* ((visible (symbol-function 'pos-visible-in-window-p))
	      ((symbol-function 'pos-visible-in-window-p)
	       (lambda (&optional pos window partially)
		 (if (display-graphic-p) (funcall visible pos window partially)
		   (<= (1+ (count-screen-lines (window-start window) pos nil window))
		       (window-body-height window))))))
     ,@body))

(defun ghost-test--ask-entry (id)
  "An event with the ask ID."
  `((type . "entry") (entry . ,(ghost-test--entry :id id :kind "user" :text "Hi" :askId "a"))))

(ert-deftest ghost-test-voice-waits-for-playback-even-after-a-short-reply ()
  (ghost-test--with-transcript
   (save-window-excursion
     (ghost-test--with-visible-positions
      (let ((ghost-voice-mode t) player)
	(ghost--show)
	(ghost--event (ghost-test--snapshot
		       (ghost-test--entry :id 1 :kind "user" :askId "a"
					  :text (mapconcat #'identity (make-list 100 "Hi") "\n"))))
	(with-selected-window (get-buffer-window "*ghost*")
	  (goto-char (point-min))
	  (set-window-start nil 1))
	(cl-letf (((symbol-function 'make-process)
		   (lambda (&rest args)
		     (setq player (make-pipe-process :name "voice-test" :noquery t
						     :filter (plist-get args :filter))))))
	  ;; A single watch update can deliver the whole reply before its status.
	  (ghost--event '((type . "text") (delta . "Sure.")))
	  (should (= 1 (window-start (get-buffer-window "*ghost*"))))
	  (ghost--event '((type . "entry")
			  (entry (id . 2) (kind . "assistant") (text . "Sure.") (toolCalls . []))))
	  (ghost--event '((type . "status") (status (busy))))
	  (sleep-for 0.25)
	  (should (process-live-p player))
	  (funcall (process-filter player) player "1")
	  (should (timerp ghost--voice-timer))
	  (sleep-for 0.25)
	  (should-not (process-live-p player))
	  (should-not ghost--voice-timer)))))))

(ert-deftest ghost-test-keeps-the-end-in-view-unless-moved-away ()
  (ghost-test--with-transcript
   (ghost-test--with-visible-positions
    (ghost--show)
    (let ((window (get-buffer-window "*ghost*"))
          (id 0))
      (cl-flet ((ask () (ghost--event (ghost-test--ask-entry (cl-incf id)))))
	(with-selected-window window
          (ghost--event (ghost-test--snapshot))
          (dotimes (_ 100) (ask))
          ;; The end on the bottom line, not the middle: the empty line
          ;; after the last entry, with point on it.
          (should (= (point) (point-max)))
          (should (= (1+ (count-screen-lines (window-start) (point-max)))
                     (window-body-height)))
          ;; Moved away, point stays.
          (goto-char (point-min))
          (ask)
          (should (= (point) (point-min)))
          ;; Back at the end, it follows again.
          (goto-char (point-max))
          (ask)
          (should (= (point) (point-max)))))
      (delete-window window)))))

(ert-deftest ghost-test-scrolling-up-holds-the-view-until-the-reply-is-done ()
  (ghost-test--with-transcript
   (ghost-test--with-visible-positions
    (ghost--show)
    (let ((window (get-buffer-window "*ghost*")))
      (cl-flet ((end () (with-current-buffer "*ghost*" (point-max)))
		(text () (ghost--event '((type . "text") (delta . "More.\n"))))
		(reply (id calls)
		  (ghost--event
		   `((type . "entry")
		     (entry . ,(ghost-test--entry
				:id id :kind "assistant" :toolCalls calls
				:text (mapconcat #'identity (make-list 60 "More.") "\n")))))))
	(ghost--event (ghost-test--snapshot))
	(dotimes (id 60) (ghost--event (ghost-test--ask-entry id)))
	(dotimes (_ 60) (text))
	(should (= (window-point window) (end)))
	;; One line up, the end nearly in view: nothing pulls it back, not even
	;; a reply with more to come, which replaces the text on show.
	(set-window-start window (with-current-buffer "*ghost*"
				   (save-excursion (goto-char (window-start window))
						   (forward-line -1) (point))))
	(let ((start (window-start window)))
	  (dotimes (_ 3) (text))
	  (reply 100 [((id . "c1") (name . "read") (args))])
	  (should (= start (window-start window)))
	  (dotimes (_ 60) (text))
	  (should (= start (window-start window))))
	;; Back down at the end, it follows again.
	(set-window-start window (with-current-buffer "*ghost*"
				   (save-excursion (goto-char (point-max))
						   (forward-line -3) (point))))
	(text)
	(should (= (window-point window) (end)))
	;; The last reply shows its end wherever the window was.
	(with-selected-window window (goto-char (point-min)) (set-window-start nil 1))
	(text)
	(should (= 1 (window-start window)))
	(reply 101 [])
	(should (= (window-point window) (end)))
	;; So does asking.
	(with-selected-window window (goto-char (point-min)) (set-window-start nil 1))
	(ghost--show)
	(should (= (window-point window) (end)))
	(delete-window window))))))

(ert-deftest ghost-test-streams-at-the-bottom-of-an-unselected-graphical-sidebar ()
  (skip-unless (display-graphic-p))
  (ghost-test--with-transcript
   (save-window-excursion
     (delete-other-windows)
     (ghost--show)
     (let ((window (get-buffer-window "*ghost*")))
       (ghost--event (ghost-test--snapshot))
       (dotimes (id 40) (ghost--event (ghost-test--ask-entry id)))
       ;; One paragraph, higher than the window, inside the reply's frame.
       (dotimes (_ 60)
	 (ghost--event `((type . "text") (delta . ,(make-string 12 ?m))))
	 (ghost--event '((type . "text") (delta . " and so on ")))
	 (redisplay t)
	 (with-selected-window window
	   (should (= (window-point) (point-max)))
	   (should (pos-visible-in-window-p (point-max)))
	   (should (>= (+ (cadr (pos-visible-in-window-p (point-max) nil t))
			  (* 2 (default-line-height)))
		       (+ (window-body-height nil t) (window-tab-line-height)
			  (window-header-line-height))))))))))

(ert-deftest ghost-test-forgets-the-transcript-when-its-buffer-is-killed ()
  (ghost-test--with-transcript
   (ghost--event
    (ghost-test--snapshot
     (ghost-test--entry :id 1 :kind "assistant" :text ""
                        :toolCalls [((id . "c1") (name . "read") (args))])))
   (ghost--event '((type . "text") (delta . "Hal")))
   (let ((proc (make-pipe-process :name "ghost-test" :noquery t)))
     (setq ghost--watch proc)
     (kill-buffer "*ghost*")
     (should-not (process-live-p proc)))
   (should-not ghost--watch)
   (should-not ghost--partial)
   (should (zerop (hash-table-count ghost--calls)))
   ;; What comes after draws into a new buffer.
   (ghost--event
    `((type . "entry")
      (entry . ,(ghost-test--entry :id 2 :kind "tool" :callId "c1"
                                   :name "read" :text "x" :isError nil))))
   (ghost--event `((type . "entry")
                   (entry . ,(ghost-test--entry :id 3 :kind "assistant"
                                                :text "Hallo." :toolCalls []))))
   (should (string-match-p "▸ read {}\n.*ghost › Hallo\\.\n\\'"
                           (ghost-test--text)))))

(ert-deftest ghost-test-does-not-restart-a-watch-stopped-while-it-waits ()
  (ghost-test--with-transcript
   (let ((proc (make-pipe-process :name "ghost-test" :noquery t)))
     (setq ghost--watch proc)
     (process-put proc 'ghost-connected t)
     (delete-process proc)
     (ghost--watch-ended proc "deleted")
     (should (timerp ghost--restart-timer))
     (let ((timer ghost--restart-timer))
       (ghost--buffer)
       (kill-buffer "*ghost*")
       (should-not ghost--restart-timer)
       (should-not (memq timer timer-list))))))

(ert-deftest ghost-test-marks-entries-that-answer-no-ask ()
  (ghost-test--with-transcript
   (ghost--event
    (ghost-test--snapshot
     (ghost-test--entry :id 1 :kind "reset" :handoff "Carry on.")
     (ghost-test--entry :id 2 :kind "assistant" :text "On my own."
                        :toolCalls [])))
   (let ((text (ghost-test--text)))
     (should (string-match-p "new session" text))
     (should (string-match-p "Carry on\\." text))
     (should (string-match-p "◆ ghost › On my own\\." text)))))

(ert-deftest ghost-test-transcript-leaves-text-keys-alone ()
  (ghost-test--with-transcript
   (with-current-buffer (ghost--buffer)
     (should-error (insert "edit") :type 'buffer-read-only)
     (dolist (key '("y" "n" "p"))
       (should-not (local-key-binding key)))
     (should (eq (key-binding (kbd "C-c C-n")) #'ghost-next-turn))
     (should (eq (key-binding (kbd "C-c C-p")) #'ghost-previous-turn))
     (should (eq (key-binding (kbd "C-c C-y")) #'ghost-copy-answer)))))

(ert-deftest ghost-test-arrivals-do-not-extend-a-selection-at-the-end ()
  (ghost-test--with-transcript
   (ghost--show)
   (with-selected-window (get-buffer-window "*ghost*")
     (let ((transient-mark-mode t))
       (ghost--event (ghost-test--snapshot
		      (ghost-test--entry :id 1 :kind "user" :text "One" :askId "a")))
       (push-mark (- (point-max) 4) t t)
       (ghost--event '((type . "text") (delta . "Two")))
       (should (use-region-p))
       (should (equal (buffer-substring-no-properties (region-beginning) (region-end))
		      "One\n"))
       ;; Deselected and back at the end, it follows again.
       (deactivate-mark)
       (goto-char (point-max))
       (ghost--event '((type . "text") (delta . "Three")))
       (should (= (point) (point-max)))))))

(ert-deftest ghost-test-moves-between-turns ()
  (ghost-test--with-transcript
   (ghost--event
    (ghost-test--snapshot
     (ghost-test--entry :id 1 :kind "user" :text "One" :askId "a")
     (ghost-test--entry :id 2 :kind "assistant" :text "Two\nlines"
                        :toolCalls [])))
   (with-current-buffer "*ghost*"
     (goto-char (point-min))
     (ghost-next-turn)
     (should (looking-at ".* ghost › Two"))
     (should-error (ghost-next-turn) :type 'user-error)
     (ghost-previous-turn)
     (should (looking-at ".* you › One")))))

(ert-deftest ghost-test-makes-buttons-of-paths ()
  (let* ((root (make-temp-file "ghost-root" t))
         (ghost-root root))
    (unwind-protect
        (ghost-test--with-transcript
         (make-directory (expand-file-name ".ghost" root))
         (write-region "" nil (expand-file-name ".ghost/core.md" root))
         (ghost--event
          (ghost-test--snapshot
           (ghost-test--entry
            :id 1 :kind "assistant" :toolCalls []
            :text "See /.ghost/core.md:3, not /missing.md.")))
         (with-current-buffer "*ghost*"
           (goto-char (point-min))
           (search-forward "/.ghost")
           (let ((button (button-at (point))))
             (should button)
             (should (equal (button-label button) "/.ghost/core.md:3"))
             (should (equal (button-get button 'ghost-file)
                            (expand-file-name ".ghost/core.md" root)))
             (should (equal (button-get button 'ghost-line) 3)))
           (search-forward "/missing")
           (should-not (button-at (point)))))
      (delete-directory root t))))

(ert-deftest ghost-test-opens-paths-in-the-workspace-of-each-entry ()
  (let* ((ken (file-name-as-directory (make-temp-file "ghost-ken" t)))
         (jf (file-name-as-directory (make-temp-file "ghost-jf" t)))
         (ghost-root jf))
    (unwind-protect
        (ghost-test--with-transcript
         (write-region "" nil (expand-file-name "a.c" ken))
         (write-region "" nil (expand-file-name "a.c" jf))
         (ghost--event
          (ghost-test--snapshot
           (ghost-test--entry :id 1 :kind "user" :askId "k" :text "Is /a.c right?"
                              :workspace ken)
           (ghost-test--entry :id 2 :kind "assistant" :toolCalls []
                              :text "Yes, /a.c:2." :workspace ken)))
         ;; A remark that comes live, about Justfiles.
         (ghost--event `((type . "entry")
                         (entry . ,(ghost-test--entry :id 3 :kind "assistant" :toolCalls []
                                                      :text "Try /a.c:4." :workspace jf))))
         ;; Without one, the selection's.
         (ghost--event `((type . "entry")
                         (entry . ,(ghost-test--entry :id 4 :kind "assistant" :toolCalls []
                                                      :text "Or /a.c:5."))))
         (with-current-buffer "*ghost*"
           (goto-char (point-min))
           (should (equal (mapcar (lambda (_)
                                    (let ((button (next-button (point))))
                                      (goto-char (button-start button))
                                      (forward-char)
                                      (list (button-get button 'ghost-file)
                                            (button-get button 'ghost-line))))
                                  '(1 2 3 4))
                          `((,(concat ken "a.c") nil) (,(concat ken "a.c") 2)
                            (,(concat jf "a.c") 4) (,(concat jf "a.c") 5))))))
      (delete-directory ken t)
      (delete-directory jf t))))

(ert-deftest ghost-test-keeps-the-view-across-workspaces-and-kbs ()
  (ghost-test--with-transcript
   (let* ((ken (file-name-as-directory (make-temp-file "ghost-ken" t)))
          (jf (file-name-as-directory (make-temp-file "ghost-jf" t)))
          (ghost-root ken)
          (hooks 0)
          (ghost-selection-change-hook (list (lambda () (cl-incf hooks)))))
     (unwind-protect
         (progn
           (ghost--activate `((agent . "ada") (root . ,ken) (runtime . "/run/ada")))
           (should (= hooks 1))
           (ghost--event (ghost-test--snapshot
                          (ghost-test--entry :id 1 :kind "assistant" :text "Old." :toolCalls [])))
           (setq ghost--unseen t ghost--asks 1)
           (ghost--activate `((agent . "ada") (root . ,jf) (kb . "/kb") (runtime . "/run/ada")))
           ;; The same conversation: its view, asks and unseen mark stay.
           (should (= hooks 1))
           (should (string-match-p "Old" (ghost-test--text)))
           (should ghost--unseen)
           (should (= ghost--asks 1))
           (should (equal ghost-root jf))
           (should (equal (alist-get 'kb ghost--selection) "/kb"))
           ;; Another agent is another conversation.
           (ghost--activate `((agent . "bo") (root . ,jf) (runtime . "/run/bo")))
           (should (= hooks 2))
           (should-not ghost--unseen)
           (should (equal "" (ghost-test--text))))
       (delete-directory ken t)
       (delete-directory jf t)))))

(ert-deftest ghost-test-draws-an-answer-from-its-html ()
  (ghost-test--with-transcript
   (ghost--event
    (ghost-test--snapshot
     (ghost-test--entry
      :id 1 :kind "assistant" :toolCalls [] :text "# Plan…"
      :html (concat "<h1>Plan</h1>\n"
                    "<p>Use <strong>bold</strong> and "
                    "<a href=\"https://example.com/a\">docs</a>.</p>\n"
                    "<table><thead><tr><th>Name</th><th>Size</th></tr></thead>"
                    "<tbody><tr><td>a</td><td>10</td></tr></tbody></table>\n"
                    "<pre><code class=\"language-emacs-lisp\">(defun f () 1)\n"
                    "</code></pre>"))))
   (should (equal ghost--last-answer "# Plan…"))
   (let ((text (ghost-test--text)))
     (should (string-match-p "ghost › \nPlan\n" text))
     (should (string-match-p "Use bold and docs\\." text))
     (should (string-match-p "Name +Size" text))
     (should (string-match-p "^(defun f () 1)\n\\'" text))
     (should-not (string-match-p "[<*#]" (substring text (string-search "\n" text)))))
   (with-current-buffer "*ghost*"
     (goto-char (point-min))
     (search-forward "Use")
     ;; The default font, as the rest of the transcript, not shr's own.
     (should-not (get-text-property (point) 'face))
     (search-forward "doc")
     (should (equal (get-text-property (point) 'shr-url) "https://example.com/a"))
     (search-forward "defun")
     (should (memq 'font-lock-keyword-face
                   (ensure-list (get-text-property (1- (point)) 'face)))))))

(ert-deftest ghost-test-fits-tables-to-the-window-and-leaves-prose-unfilled ()
  (ghost-test--with-transcript
   (with-current-buffer (ghost--buffer)
     (let* ((prose (concat "A paragraph that stays on one line at any width, "
                           "for visual-line-mode to wrap."))
            (html (concat "<p>" prose "</p>"
                          "<table><tr><td>aaaa aaaa aaaa aaaa</td>"
                          "<td>bbbb bbbb bbbb bbbb</td></tr></table>"))
            (ghost-window-size 30)
            (narrow (ghost--shr html))
            (wide (let ((ghost-window-size 100)) (ghost--shr html))))
       ;; Hidden, `*ghost*' draws for the sidebar it will show in.
       (should (= (ghost--shr-width) 28))
       (should (string-prefix-p (concat prose "\n") narrow))
       (should (string-match-p "aaaa aaaa  bbbb bbbb" wide))
       (should-not (string-match-p "aaaa aaaa aaaa aaaa" narrow))
       (should (> (length (split-string narrow "\n")) 3))))))

(ert-deftest ghost-test-draws-a-table-in-place-while-the-transcript-shows ()
  (ghost-test--with-transcript
   (ghost--show)
   (let ((window (get-buffer-window "*ghost*")))
     ;; A snapshot leaves the window's point at the start; shr lays table
     ;; cells out in the selected window, which is another.
     (ghost--event
      (ghost-test--snapshot
       (ghost-test--entry :id 1 :kind "user" :text "Compare" :askId "a")
       (ghost-test--entry :id 2 :kind "assistant" :toolCalls [] :text "| a |"
                          :html "<table><tr><td>cell</td></tr></table>")))
     (should (string-match-p "\\`[0-9:]+ you › Compare\n[0-9:]+ ghost › \n *cell"
                             (ghost-test--text)))
     (delete-window window))))

(ert-deftest ghost-test-shows-the-transcript-on-its-side ()
  (ghost-test--with-transcript
   (let ((ghost-window-side 'right))
     (ghost--show)
     (let ((window (get-buffer-window "*ghost*")))
       (should (eq (window-parameter window 'window-side) 'right))
       (should (window-parameter window 'no-delete-other-windows))
       (delete-other-windows (frame-first-window))
       (should (window-live-p window))
       (delete-window window)))
   (let ((ghost-window-side 'bottom))
     (ghost--show)
     (let ((window (get-buffer-window "*ghost*")))
       (should (eq (window-parameter window 'window-side) 'bottom))
       (delete-window window)))))

(ert-deftest ghost-test-draws-code-only-in-a-mode-auto-mode-alist-names ()
  (should (eq (ghost--lang-mode "Python") 'python-mode))
  (should (eq (ghost--lang-mode "sh") 'sh-mode))
  ;; A fence naming a global minor mode draws plain code and leaves it off.
  (should-not (ghost--lang-mode "global-auto-revert"))
  (should (equal (ghost--shr (concat "<pre><code class=\"language-global-auto-revert\">"
                                     "x\n</code></pre>"))
                 "x"))
  (should-not (bound-and-true-p global-auto-revert-mode)))

(ert-deftest ghost-test-draws-an-image-as-its-alt-text ()
  (cl-letf (((symbol-function 'url-queue-retrieve)
             (lambda (&rest _) (ert-fail "fetched the image"))))
    (should (equal (ghost--shr
                    "<p><img src=\"https://example.com/a.png\" alt=\"photo\"></p>")
                   "photo"))))

(ert-deftest ghost-test-keeps-a-paragraph-answer-on-its-label-line ()
  (ghost-test--with-transcript
   (ghost--event
    (ghost-test--snapshot
     (ghost-test--entry :id 1 :kind "assistant" :toolCalls [] :text "*Done*."
                        :html "<p><em>Done</em>.</p>\n")))
   (should (string-match-p "ghost › Done\\.\n\\'" (ghost-test--text)))))

(ert-deftest ghost-test-marks-an-answer-that-arrives-hidden ()
  (ghost-test--with-transcript
   (let* ((notified nil)
          (ghost-notify-functions (list (lambda (entry) (push entry notified)))))
     (ghost--event (ghost-test--snapshot))
     (ghost--event `((type . "entry")
                     (entry . ,(ghost-test--entry :id 1 :kind "assistant"
                                                  :text "" :toolCalls []))))
     (should-not ghost--unseen)
     (ghost--event `((type . "entry")
                     (entry . ,(ghost-test--entry :id 2 :kind "assistant"
                                                  :text "Here." :toolCalls []))))
     (should ghost--unseen)
     (should (equal (alist-get 'text (car notified)) "Here."))
     (let ((ghost--watch t))
       (should (string-match-p "●" (ghost--lighter))))
     (ghost--seen)
     (should-not ghost--unseen))))

(ert-deftest ghost-test-shows-the-status-in-the-header-line ()
  (let ((ghost-avatar nil)
	(ghost--name "ghost")
        (ghost--status '((busy . t) (queued . 2)
                         (consolidation (from . "2026-10-20") (running)))))
    (should (equal (ghost--header-line)
                   "busy · 2 queued · notes since 2026-10-20 to consolidate"))
    (should (equal (ghost--prompt nil 'ask) "Ask ghost (busy: it will queue): "))
    (should (equal (ghost--prompt "/a.md:1-2" 'steer)
                   "Steer ghost about /a.md:1-2: "))))

(ert-deftest ghost-test-context-before-the-first-ask-and-after-reply ()
  (let* ((context '((model . "example") (windowTokens . 128000)
		    (injectedTokens . 3200) (percent . 2.5) (toolTokens . 1700)
		    (sections (soul . 1500))))
	 (ghost--status (list (cons 'context context))))
    (should (string-match-p (regexp-quote "base ~3200/128k (2.50%)") (ghost--header-line)))
    (should (equal "base ~3200" (ghost--context-indicator '((injectedTokens . 3200)))))
    (should (equal "base ~3200" (ghost--context-indicator '((injectedTokens . 3200) (windowTokens . 0)))))
    (unwind-protect
	(save-window-excursion
	  (ghost--context-report (cons '(lastInputTokens . 6400) ghost--status))
	  (with-current-buffer "*Ghost context*"
	    (should (string-match-p "128000 token window" (buffer-string)))
	    (should (string-match-p "Agent soul +1500" (buffer-string)))
	    (should (string-match-p "Tool definitions +1700" (buffer-string)))
	    (should (string-match-p "Estimated starting load +3200 +(2.50%)" (buffer-string)))
	    (should (string-match-p "Last request input +6400 +(5.00%)" (buffer-string)))))
      (when (get-buffer "*Ghost context*") (kill-buffer "*Ghost context*")))))

(ert-deftest ghost-test-context-discards-a-reply-after-switching-agents ()
  (let ((ghost--selection '((root . "/one") (runtime . "/run/ada")))
	(ghost--watch nil)
	done report)
    (cl-letf (((symbol-function 'ghost--select) #'ignore)
	      ((symbol-function 'ghost--run) (lambda (_args callback) (setq done callback)))
	      ((symbol-function 'ghost--context-report) (lambda (status) (setq report status))))
      ;; Another workspace is the same conversation.
      (ghost-context-usage)
      (setq ghost--selection '((root . "/two") (runtime . "/run/ada")))
      (funcall done "{\"queued\":0}")
      (should (equal (alist-get 'queued report) 0))
      (setq report nil)
      (ghost-context-usage)
      (setq ghost--selection '((root . "/two") (runtime . "/run/bo")))
      (funcall done "{\"queued\":1}")
      (should-not report)
      (ghost-context-usage)
      (funcall done "{\"queued\":2}")
      (should (equal (alist-get 'queued report) 2)))))

;; A 1x1 PNG.
(defconst ghost-test--png
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=")

(defun ghost-test--displays (string)
  "The `display' properties in STRING, in order."
  (let (displays (pos 0))
    (while (< pos (length string))
      (when-let* ((display (get-text-property pos 'display string)))
        (push display displays))
      (setq pos (next-single-property-change pos 'display string (length string))))
    (nreverse displays)))

(ert-deftest ghost-test-shows-the-avatar-at-the-right-of-the-header-line ()
  (let* ((root (make-temp-file "ghost-root" t))
         (ghost-root root)
         (file (expand-file-name ".ghost/agents/main/avatar.png" root))
         (ghost--name "Wisp")
         (ghost--status '((busy) (queued . 0)))
         (ghost--avatar nil)
         (ghost-avatar 'compact)
         (images t)
         (svg t))
    (cl-letf (((symbol-function 'display-images-p) (lambda (&optional _) images))
              ((symbol-function 'image-type-available-p)
               (let ((available (symbol-function 'image-type-available-p)))
                 (lambda (type)
                   (if (eq type 'svg) svg (funcall available type))))))
      (unwind-protect
          (progn
            ;; No avatar: the header line as without one, the name in banner.
            (should (equal (ghost--header-line) "idle"))
            (should-not (ghost-test--displays (ghost--header-line)))
            (setq ghost-avatar 'banner)
            (should (equal (ghost--header-line) "Wisp  idle"))
            (should (eq (get-text-property 0 'face (ghost--header-line))
                        'ghost-label))
            (should-not (ghost-test--displays (ghost--header-line)))
            ;; A new avatar shows once the watch starts again.
            (make-directory (file-name-directory file) t)
            (let ((coding-system-for-write 'binary))
              (write-region (base64-decode-string ghost-test--png) nil file))
            (should-not (ghost-test--displays (ghost--header-line)))
            (ghost--drop-avatar)
	    (setq ghost-avatar 'portrait)
	    (should (equal (image-property (ghost--avatar) :scale) 1))
            (dolist (mode '((compact "idle" (1.5 . em))
                            (banner "Wisp  idle" (3 . em))))
              (setq ghost-avatar (car mode))
              (let ((line (ghost--header-line)))
                (should (string-prefix-p (nth 1 mode) line))
                (pcase-let ((`(,align ,image) (ghost-test--displays line)))
                  (should (eq (car image) 'image))
                  (should (equal (image-property image :height) (nth 2 mode)))
                  (should (equal align `(space :align-to (- right ,image)))))))
            (setq images nil)
            (should (equal (ghost--header-line) "Wisp  idle"))
            (should-not (ghost-test--displays (ghost--header-line)))
            (setq images t svg nil)
            (should (equal (ghost--header-line) "Wisp  idle"))
            (should-not (ghost-test--displays (ghost--header-line)))
            (setq svg t)
            (setq images t ghost-avatar nil)
            (should (equal (ghost--header-line) "idle"))
            (should-not (ghost-test--displays (ghost--header-line))))
        (delete-directory root t)))))

(ert-deftest ghost-test-portrait-loads-a-grid-and-falls-back-to-avatar ()
  (ghost-test--with-transcript
   (let* ((home (make-temp-file "ghost-sprites" t))
	  (ghost--selection `((home . ,home) (agent . "pip")))
	  (ghost-avatar 'portrait)
	  (dir (expand-file-name "agents/pip/" home))
	  (json (expand-file-name "sprites.json" dir))
	  (png (expand-file-name "sprites.png" dir)))
     (unwind-protect
	 (cl-letf (((symbol-function 'display-images-p) (lambda (&rest _) t))
		   ((symbol-function 'image-type-available-p) (lambda (_) t))
		   ((symbol-function 'image-size) (lambda (&rest _) '(48 . 32))))
	   (make-directory dir t)
	   (let ((coding-system-for-write 'binary))
	     (write-region (base64-decode-string ghost-test--png) nil png)
	     (copy-file png (expand-file-name "avatar.png" dir)))
	   (should (eq (image-property (ghost--avatar) :type) 'svg))
	   (dolist (data '("{" "{\"tile\":16,\"states\":{\"idle\":[[6,100]]}}"
			   "{\"tile\":16,\"states\":{\"idle\":[[0,0]]}}"
			   "{\"tile\":13,\"states\":{\"idle\":[[0,100]]}}"))
	     (with-temp-file json (insert data))
	     (ghost--drop-avatar)
	     (should (eq (image-property (ghost--avatar) :type) 'svg)))
	   (with-temp-file json (insert "{\"tile\":16,\"states\":{\"idle\":[[5,100]]}}"))
	   (ghost--drop-avatar)
	   (let ((image (ghost--avatar)))
	     (should (eq (image-property image :type) 'png))
	     (should (= (image-property image :scale) 6))
	     (should-not ghost--sprite-timer)
	     (should (equal (ghost-sprite-slice ghost--sprite 96 0)
			    `((slice 192 96 96 48) ,image)))
	     (should (equal (ghost-sprite-slice ghost--sprite 96 48)
			    `((slice 192 144 96 48) ,image)))
	     (should (equal (car (ghost-sprite-slice ghost--sprite 128 64))
			    '(slice 256 192 128 64)))
	     (should (= (image-property image :scale) 6)))
	   (with-temp-file png (insert "bad image"))
	   (ghost--drop-avatar)
	   (should (eq (image-property (ghost--avatar) :type) 'svg)))
       (delete-directory home t)))))

(ert-deftest ghost-test-sprite-skips-late-poses-and-plays-done-once ()
  (let ((sheet (make-ghost-sprite-sheet
		:states (ghost-sprite--states
			 '((idle . [[0 500]]) (writing . [[1 100] [2 200]])
			   (done . [[3 200]])) 4)))
	(now 1))
    (cl-letf (((symbol-function 'current-time) (lambda () now)))
      (should-not (ghost-sprite-step sheet 'thinking))
      (should (= (ghost-sprite-step sheet 'writing) 0.1))
      (setq now 2)
      (should (= (ghost-sprite-step sheet 'writing) 0.2))
      (should (= (ghost-sprite-sheet-tile sheet) 2))
      (should (= (ghost-sprite-step sheet 'done) 0.2))
      (should (= (ghost-sprite-sheet-tile sheet) 3))
      (setq now 3)
      (should-not (ghost-sprite-step sheet))
      (should (= (ghost-sprite-sheet-tile sheet) 0)))))

(ert-deftest ghost-test-sprite-follows-foreground-activity-only ()
  (ghost-test--with-transcript
   (ghost--event (ghost-test--snapshot))
   (setq ghost--sprite
	 (make-ghost-sprite-sheet
	  :states (ghost-sprite--states
		   '((idle . [[0 3000] [1 200]]) (thinking . [[2 100]])
		     (working . [[3 100]]) (writing . [[4 100] [5 100]])
		     (done . [[6 200]])) 7)))
   (ghost--sprite-step 'idle)
   (let ((timer ghost--sprite-timer))
     (ghost--event '((type . "status") (status (busy . t) (observing . t))))
     (should (eq timer ghost--sprite-timer))
     (ghost--event '((type . "status") (status (busy . t))))
     (should-not ghost--sprite-timer)
     (should-not (memq timer timer-list)))
   (should (eq (ghost-sprite-sheet-state ghost--sprite) 'thinking))
   (ghost--event '((type . "tool") (name . "read") (callId . "c")))
   (should (eq (ghost-sprite-sheet-state ghost--sprite) 'working))
   (ghost--event '((type . "status") (status (busy))))
   (should (eq (ghost-sprite-sheet-state ghost--sprite) 'idle))
   (ghost--event '((type . "status") (status (busy . t))))
   (ghost--event '((type . "text") (delta . "first")))
   (should (eq (ghost-sprite-sheet-state ghost--sprite) 'writing))
   (cl-letf (((symbol-function 'ghost-sprite-step) (lambda (&rest _) (ert-fail "delta tick"))))
     (ghost--event '((type . "text") (delta . " second"))))
   (with-current-buffer "*ghost*"
     (let ((tick (buffer-modified-tick)) (here (point)))
       (ghost--draw-activity)
       (should (= tick (buffer-modified-tick)))
       (should (= here (point)))))
   (ghost--event '((type . "entry") (entry (id . 1) (kind . "assistant") (text . "Done."))))
   (ghost--event '((type . "status") (status (busy))))
   (should (eq (ghost-sprite-sheet-state ghost--sprite) 'done))
   (should (timerp ghost--sprite-timer))
   (ghost--event '((type . "status") (status (busy . t))))
   (ghost--event '((type . "entry") (entry (id . 2) (kind . "assistant")
					   (text . "Partial") (error . "aborted"))))
   (ghost--event '((type . "status") (status (busy))))
   (should (eq (ghost-sprite-sheet-state ghost--sprite) 'idle))
   (ghost--windows-changed nil)
   (should-not ghost--sprite-timer)
   (should-not ghost--sprite)))

(defun ghost-test--scene ()
  "A small route graph and synthetic patch offsets, with no external assets."
  (make-ghost-scene
   :offsets [480 510 576 653 672]
   :states (ghost-sprite--states
            '((idle . [[0 300]]) (move . [[1 300]]) (rest . [[2 500]])
              (think . [[0 100] [1 100]]) (work . [[2 90] [3 70]])
              (done . [[4 150]]) (listen . [[4 8000]]) (return . [[3 300]])) 5)
   :next '((idle . [move]) (move . [rest]) (done . [listen])
           (listen . [return]) (return . [idle]))
   :activities '((thinking . think) (working . work) (writing . work))
   :resume '((work . rest))))

(defun ghost-test--character (home)
  "Create a temporary agent with a complete, minimal animation vocabulary."
  (let* ((agent (expand-file-name "agents/visitor/" home))
         (actor (concat agent "character/"))
         (states '((talk.neutral . [[1 100]]))))
    (make-directory actor t)
    (dolist (direction '(front se east ne back nw west sw))
      (dolist (action '(stand idle walk think work))
        (push (cons (intern (format "%s-%s" action direction)) [[0 300] [1 300]]) states)))
    (with-temp-file (concat actor "body.json")
      (insert (json-serialize
               `((cell . [40 64]) (pivot . [20 62]) (portrait . [4 1 32 32])
                 (columns . 2) (count . 4) (states . ,states)))))
    (with-temp-file (concat actor "config.json")
      (insert "{\"scene\":\"first\",\"idle\":{\"walkSpeed\":1.25},\"extra\":[false,null]}"))
    (dolist (name '("first" "second"))
      (let ((room (expand-file-name (concat "scenes/" name "/") home)))
        (make-directory room t)
        (with-temp-file (concat room "scene.json")
          (insert (format "{\"locations\":{\"point\":{\"x\":%d,\"foot\":220,\"height\":72,\"facing\":\"se\"}},
                  \"actions\":{\"think\":\"point\",\"work\":\"point\",\"talk\":\"point\"},
                  \"activities\":{\"thinking\":\"think\",\"working\":\"work\",\"writing\":\"work\"},
                  \"start\":\"point\",\"paths\":{}}" (if (equal name "first") 711 612))))
        (with-temp-file (concat room "layers.png"))))
    (let ((coding-system-for-write 'binary))
      (write-region (base64-decode-string ghost-test--png) nil (concat actor "body.png")))
    agent))

(ert-deftest ghost-test-directed-discovery ()
  (let* ((home (make-temp-file "ghost-cast" t))
         (agent (ghost-test--character home))
         (file (expand-file-name "character/body.json" agent)))
    (unwind-protect
        (progn
          (with-temp-buffer
            (insert-file-contents file)
            (let* ((data (json-parse-buffer))
                   (states (gethash "states" data)))
              (puthash "talk.surprised" [[0 250]] states)
              (puthash "listen.surprised" [[1 500]] states)
              (puthash "talk.brave" [[0 100]] states)
              (with-temp-file file (insert (json-serialize data)))))
          (let ((info (ghost-appearance-capabilities agent)))
            (should (equal info (ghost-appearance-capabilities agent)))
            (should (equal (plist-get info :scene) "first"))
            (should (equal (plist-get info :emotions) '(neutral surprised brave)))
            (should (equal (plist-get info :reactions) '(surprised))))
          (should-error (ghost-appearance-prepare agent 96 "unknown")))
      (delete-directory home t))))

(ert-deftest ghost-test-directed-views-share-time-and-never-walk ()
  (let* ((portrait (make-ghost-sprite-sheet
                    :states (ghost-sprite--states
                             '((idle . [[0 300]]) (thinking . [[0 300]]) (writing . [[1 150]])
                               (talk.curious . [[0 100] [1 100]])
                               (listen.curious . [[1 150] [0 200]])) 2)))
         (room (ghost-test--scene))
         (show (make-ghost-performance :portrait portrait :scene room)))
    (setf (ghost-sprite-sheet-states room)
          (append (ghost-sprite--states
                   '((idle . [[0 300]]) (talk.curious . [[1 50] [2 50] [3 100]])
                     (repeat-talk.curious . [[4 100] [3 100]])
                     (listen.curious . [[2 150] [1 200]])) 5)
                  (ghost-sprite-sheet-states room)))
    (should (= 30 (ghost-appearance-sample show 'talk 70 'curious)))
    (should (= 0 (ghost-sprite-sheet-tile portrait)))
    (should (= 2 (ghost-sprite-sheet-tile room)))
    (should (= 100 (ghost-appearance-sample show 'talk 100 'curious)))
    (should (= 1 (ghost-sprite-sheet-tile portrait)))
    (should (= 3 (ghost-sprite-sheet-tile room)))
    (ghost-appearance-sample show 'talk 400 'curious)
    (should (= 4 (ghost-sprite-sheet-tile room)))
    (ghost-appearance-sample show 'listen 8001 'curious)
    (should (= 1 (ghost-sprite-sheet-tile portrait)))
    (should (= 2 (ghost-sprite-sheet-tile room)))
    (ghost-appearance-sample show 'thinking 200)
    (should (eq 'think (ghost-sprite-sheet-state room)))
    (ghost-appearance-sample show 'talk 0)
    (should (eq 'done (ghost-sprite-sheet-state room)))
    (ghost-appearance-sample show 'listen 15000)
    (should (eq 'idle (ghost-sprite-sheet-state portrait)))
    (should (eq 'listen (ghost-sprite-sheet-state room)))
    (ghost-appearance-sample show 'idle 90000)
    (should (eq 'idle (ghost-sprite-sheet-state room)))))

(ert-deftest ghost-test-appearance-follows-renamed-agent-and-crops-the-body ()
  (let* ((home (make-temp-file "ghost-appearance" t))
         (dir (ghost-test--character home))
         (new (expand-file-name "agents/renamed/" home)))
    (unwind-protect
        (cl-letf (((symbol-function 'image-type-available-p) (lambda (_) t))
                  ((symbol-function 'create-image) (lambda (&rest _) '(image :type png :scale 1)))
                  ((symbol-function 'image-size) (lambda (&rest _) '(80 . 128))))
          (rename-file dir (directory-file-name new))
          (should-not (ghost-appearance-open dir 96 t nil))
          (let ((body (ghost-appearance-open new 96 nil nil)))
            (should (ghost-sprite-sheet-body body))
            (dotimes (tile 4)
              (setf (ghost-sprite-sheet-tile body) tile)
              (dolist (y '(0 48))
                (should (equal (car (ghost-sprite-slice body 96 y))
                               (list 'slice (* 3 (+ 4 (* 40 (% tile 2))))
                                     (+ y (* 3 (1+ (* 64 (/ tile 2))))) 96 48))))))
          (dolist (value '("{}" "{\"scene\":\"missing\"}" "invalid"))
            (with-temp-file (concat new "character/config.json") (insert value))
            (should (ghost-sprite-sheet-body (ghost-appearance-open new 96 t nil)))))
      (delete-directory home t))))

(ert-deftest ghost-test-appearance-select-preview-and-reload ()
  (ghost-test--with-transcript
   (let* ((home (make-temp-file "ghost-select" t))
          (dir (ghost-test--character home))
          (config (concat dir "character/config.json"))
          (ghost-avatar 'scene)
          (ghost--selection `((home . ,home) (agent . "visitor"))))
     (unwind-protect
         (progn
           (cl-letf (((symbol-function 'completing-read)
                      (lambda (_prompt names &rest _)
                        (should (equal names '("first" "second"))) "second")))
             (call-interactively #'ghost-preview-scene))
           (should (equal ghost--scene-preview "second"))
           (should (equal (gethash "scene" (ghost-appearance--config dir)) "first"))
           (ghost-reload-appearance)
           (should-not ghost--scene-preview)
           (ghost-preview-scene "second")
           (run-hooks 'ghost-selection-change-hook)
           (should-not ghost--scene-preview)
           (should-error (ghost-select-scene "../first") :type 'user-error)
           (should-error (ghost-select-scene "missing") :type 'user-error)
           (ghost-select-scene "second")
           (let ((data (ghost-appearance--config dir)))
             (should (equal (gethash "scene" data) "second"))
             (should (equal (gethash "extra" data) [:false :null]))
             (should (= 1.25 (gethash "walkSpeed" (gethash "idle" data)))))
           (with-temp-file config (insert "{"))
           (should-error (ghost-select-scene "first"))
           (should (equal "{" (with-temp-buffer (insert-file-contents config) (buffer-string)))))
       (delete-directory home t)))))

(ert-deftest ghost-test-appearance-dialogue-markup ()
  (let* ((text "[pleased] Good. [curious]Try it. `[pleased]` a[thinking] [notes] [pleased](url)")
         (clean "Good. Try it. `[pleased]` a[thinking] [notes] [pleased](url)")
         (html "<p>[pleased] Good. [curious]Try it. <code>[pleased]</code> a[thinking] [notes] <a href=\"url\">[pleased]</a></p>"))
    (should (equal (ghost--reply text html)
                   (list clean "<p>Good. Try it. <code>[pleased]</code> a[thinking] [notes] <a href=\"url\">[pleased]</a></p>" "curious")))
    ;; All character boundaries, including inside a bracket and before a link.
    (let ((stream (make-ghost--dialogue)))
      (should (equal clean (mapconcat (lambda (c)
                                        (car (ghost--dialogue-text (string c) ghost-expression-cues stream)))
                                      text "")))
      (should (equal "curious" (ghost--dialogue-cue stream))))
    (dolist (literal '("See [unknown] text" "x[pleased]" "[pleased](url)" "[pleased]: url"
                       "src/[thinking]/file" "\\[pleased]" "`[pleased]`" "[pleas"
                       "```txt\n[pleased] literal\n```" "~~~\n[curious]\n~~~"))
      (should (equal (ghost--reply literal nil) (list literal nil nil))))
    (should (equal (ghost--reply (concat (make-string 120 ?x) ". [pleased]Hi") nil)
                   (list (concat (make-string 120 ?x) ". Hi") nil "pleased")))))

(ert-deftest ghost-test-appearance-dialogue-history-and-copy ()
  (ghost-test--with-transcript
   (let ((entry (ghost-test--entry :id 2 :kind "assistant" :text "[pleased]There it is.")))
     (ghost--event (ghost-test--snapshot
                    (ghost-test--entry :id 1 :kind "user" :text "Explain [pleased]")
                    entry))
     (should (string-search "Explain [pleased]" (ghost-test--text)))
     (should-not (string-search "[pleased]There" (ghost-test--text)))
     (should (equal ghost--last-answer "There it is."))
     (should (equal (alist-get 'text entry) "[pleased]There it is.")))))

(ert-deftest ghost-test-appearance-dialogue-portrait-listening ()
  (ghost-test--with-transcript
   (ghost--event (ghost-test--snapshot))
   (setq ghost--sprite
         (make-ghost-sprite-sheet
          :states (ghost-sprite--states '((idle . [[0 100]]) (thinking . [[1 100]])
                                          (writing . [[0 100]]) (talk.curious . [[1 100]])
                                          (listen.curious . [[2 3000]])) 3)))
   (ghost--event '((type . "status") (status (busy . t))))
   (ghost--event '((type . "text") (delta . "[pleased]Good. [cur")))
   (should-not (string-search "[cur" (ghost-test--text)))
   (should (eq (ghost-sprite-sheet-state ghost--sprite) 'writing))
   (ghost--event '((type . "text") (delta . "ious]Try this.")))
   (should (eq (ghost-sprite-sheet-state ghost--sprite) 'talk.curious))
   (should (string-search "Good. Try this." (ghost-test--text)))
   (ghost--event '((type . "entry") (entry (id . 1) (kind . "assistant")
                                           (text . "[pleased]Good. [curious]Try this."))))
   (ghost--event '((type . "status") (status (busy))))
   (should (eq (ghost-sprite-sheet-state ghost--sprite) 'listen.curious))
   (setf (ghost-sprite-sheet-since ghost--sprite) (time-subtract (current-time) 7))
   (should (< 0.9 (ghost-sprite-step ghost--sprite) 1.01))
   (should (eq (ghost-sprite-sheet-state ghost--sprite) 'listen.curious))
   (setf (ghost-sprite-sheet-since ghost--sprite) (time-subtract (current-time) 8))
   (ghost--sprite-step)
   (should (eq (ghost-sprite-sheet-state ghost--sprite) 'idle))))

(ert-deftest ghost-test-appearance-emotion-is-one-performance ()
  (ghost-test--with-transcript
   (ghost--event (ghost-test--snapshot))
   (setq ghost--sprite
         (make-ghost-sprite-sheet
          :states (ghost-sprite--states
                   '((idle . [[0 100]]) (thinking . [[1 100]]) (writing . [[2 100]])
                     (talk.angry . [[3 100] [4 150]])) 5)))
   (ghost--event '((type . "status") (status (busy . t))))
   (ghost--event '((type . "text") (delta . "[ang")))
   (should (eq (ghost-sprite-sheet-state ghost--sprite) 'writing))
   (ghost--event '((type . "text") (delta . "ry] Hello")))
   (should (eq (ghost-sprite-sheet-state ghost--sprite) 'talk.angry))
   (should-not (string-search "[angry]" (ghost-test--text)))
   (should (string-search "Hello" (ghost-test--text)))
   (setq ghost--sprite-cue "unknown")
   (should (eq (ghost--speech-pose 'writing) 'writing))
   (setq ghost--sprite (ghost-test--scene))
   (push '(talk.angry 100 [[3 100]]) (ghost-sprite-sheet-states ghost--sprite))
   (push '(talk.angry . [listen]) (ghost-sprite-sheet-next ghost--sprite))
   (ghost--event '((type . "entry") (entry (id . 1) (kind . "assistant") (text . "[angry] Hello"))))
   (ghost--event '((type . "status") (status (busy))))
   (should (eq (ghost-sprite-sheet-state ghost--sprite) 'talk.angry))
   (setf (ghost-sprite-sheet-since ghost--sprite) (time-subtract (current-time) 1))
   (ghost--sprite-step)
   (should (eq (ghost-sprite-sheet-state ghost--sprite) 'listen))
   (ghost--event '((type . "status") (status (busy . t))))
   (should (eq (ghost-sprite-sheet-state ghost--sprite) 'think))))

(ert-deftest ghost-test-appearance-cache-builds-once ()
  (skip-unless (and (display-images-p) (executable-find "magick") (executable-find "node")))
  (let* ((home (make-temp-file "ghost-cache" t))
         (dir (ghost-test--character home))
         (room (expand-file-name "scenes/second/" home))
         (ghost-appearance--cache (expand-file-name "cache" home))
         (ready nil))
    (unwind-protect
        (progn
          (should (zerop (call-process "magick" nil nil nil "-size" "80x128" "xc:blue"
                                       (concat dir "character/body.png"))))
          (should (zerop (call-process "magick" nil nil nil "-size" "1280x1056" "xc:none"
                                       (concat room "layers.png"))))
          (should (ghost-sprite-sheet-body
                   (ghost-appearance-open dir 96 t (lambda () (setq ready t)) "second")))
          (let ((deadline (+ (float-time) 12)))
            (while (and (not ready) (< (float-time) deadline))
              (accept-process-output nil 0.05)))
          (should ready)
          (cl-letf (((symbol-function 'ghost-appearance--compile)
                     (lambda (&rest _) (ert-fail "Cache miss"))))
            (let ((sheet (ghost-appearance-open dir 96 t nil "second")))
              (should (ghost-scene-p sheet))
              (ghost-scene-step sheet 'working)
              (let ((since (ghost-sprite-sheet-since sheet)))
                (ghost-scene-step sheet 'writing)
                (should (equal since (ghost-sprite-sheet-since sheet))))
              (should (= (- 612 64) (aref (ghost-scene-offsets sheet)
                                          (ghost-sprite-sheet-tile sheet)))))))
      (delete-directory home t))))

(ert-deftest ghost-test-scene-crops-the-same-frame-at-every-width ()
  (let ((scene (ghost-test--scene)))
    ;; Include both sides of the room, beyond the central 256 pixels.
    (setf (ghost-scene-offsets scene) [384 510 576 653 824])
    (should (ghost-scene-p scene))
    (dolist (route (ghost-sprite-sheet-next scene))
      (should (assq (car route) (ghost-sprite-sheet-states scene)))
      (seq-doseq (state (cdr route))
	(should (assq state (ghost-sprite-sheet-states scene)))))
    (dotimes (tile (length (ghost-scene-offsets scene)))
      (setf (ghost-sprite-sheet-tile scene) tile)
      (let ((x (aref (ghost-scene-offsets scene) tile)))
	(dolist (pixels '(120 197 256 257 413 720 1279 1280 1540))
	  (let* ((width (min 1280 pixels))
		 (line (ghost-scene-row scene pixels))
		 (slices (delq 'space (mapcar #'car (ghost-test--displays line))))
		 (start (cadr (car slices)))
		 (patch (seq-find (lambda (s) (>= (nth 2 s) 192)) slices)))
	    (should (eq (ghost-sprite-sheet-tile scene) tile))
	    (should patch)
	    (should (= width (apply #'+ (mapcar (lambda (s) (nth 3 s)) slices))))
	    (should (seq-every-p (lambda (s) (= (nth 4 s) 96)) slices))
	    ;; A crop may start inside the moving patch on the left.
	    (let* ((left (if (eq patch (car slices)) (+ x (% start 128)) start))
		   (center (/ (- 1280 width) 2))
		   (face (- (+ x 64) left)))
	      (should (<= 32 face (- width 32)))
	      (when (/= left center)
		(should (= face (if (< left center) 32 (- width 32))))))))))))

(ert-deftest ghost-test-scene-draws-one-stay-per-visit ()
  (let ((scene (ghost-test--scene))
	(now 0) (draws '(0 2000)))
    (setf (ghost-sprite-sheet-stays scene) '((idle . [1000 3000]))
	  (ghost-sprite-sheet-next scene) '((idle . [move]) (move . [idle])))
    (cl-letf (((symbol-function 'current-time) (lambda () now))
	      ((symbol-function 'random)
	       (lambda (limit) (if (= limit 1) 0 (pop draws)))))
      (ghost-scene-step scene 'idle)
      (setq now 0.75)
      (should (= 0.15 (ghost-scene-step scene nil)))
      (setq now 0.9375)
      ;; Wake for departure even though the current frame extends past it.
      (should (= 0.063 (ghost-scene-step scene nil)))
      (setq now 1)
      (should (= 0.3 (ghost-scene-step scene nil)))
      (should (eq (ghost-sprite-sheet-state scene) 'move))
      (setq now 2)
      (ghost-scene-step scene nil)
      (should (eq (ghost-sprite-sheet-state scene) 'idle))
      (should-not draws)
      (setq now 4)
      (ghost-scene-step scene nil)
      (should (eq (ghost-sprite-sheet-state scene) 'idle))
      (setq now 5)
      (ghost-scene-step scene nil)
      (should (eq (ghost-sprite-sheet-state scene) 'move)))))

(ert-deftest ghost-test-scene-cuts-from-a-walk-to-live-activity ()
  (ghost-test--with-transcript
   (ghost--event (ghost-test--snapshot))
   (setq ghost--sprite (ghost-test--scene))
   (cl-flet ((pose () (ghost-sprite-sheet-state ghost--sprite))
	     (finish ()
	       (setf (ghost-sprite-sheet-since ghost--sprite)
		     (time-subtract (current-time) 120))
	       (ghost--sprite-step)))
     (ghost--sprite-step 'idle)
     (finish)
     (should (eq (pose) 'move))
     (let ((walking (pose)))
       (ghost--event '((type . "status") (status (busy . t) (observing . t))))
       (should (eq walking (pose))))
     (ghost--event '((type . "status") (status (busy . t))))
     (should (eq (pose) 'think))
     (should (timerp ghost--sprite-timer))
     (ghost--event '((type . "tool") (name . "read") (callId . "c")))
     (should (eq (pose) 'work))
     (ghost--event '((type . "status") (status (busy))))
     (should (eq (pose) 'rest))
     (ghost--event '((type . "status") (status (busy . t))))
     (ghost--event '((type . "text") (delta . "Hello")))
     (should (eq (pose) 'work))
     (ghost--event '((type . "entry") (entry (id . 1) (kind . "assistant") (text . "Hello"))))
     (ghost--event '((type . "status") (status (busy))))
     (should (eq (pose) 'done))
     (should (timerp ghost--sprite-timer))
     (finish)
     (should (eq (pose) 'listen))
     (should (timerp ghost--sprite-timer))
     (finish)
     (should (eq (pose) 'return))
     (finish)
     (should (eq (pose) 'idle))
     (ghost--windows-changed nil)
     (should-not ghost--sprite-timer)
     (should-not ghost--sprite))))

(ert-deftest ghost-test-scene-keeps-the-agent-and-queue-at-narrow-widths ()
  (let ((ghost-avatar 'scene)
	(ghost--selection '((agent . "main")))
	(ghost--name "Visitor")
	(ghost--status '((busy . t) (queued . 2) (lastInputTokens . 1500)
			 (context (model . "example") (windowTokens . 128000))))
	(width 20))
    (cl-letf (((symbol-function 'window-body-width) (lambda (&rest _) width))
	      ((symbol-function 'frame-char-width) (lambda (&rest _) 1))
	      ((symbol-function 'string-pixel-width) #'length))
      (should (equal (string-trim (ghost--scene-status)) "Visitor ● Busy +2"))
      (setq width 80)
      (should (equal (string-trim (ghost--scene-status))
		     "Visitor  example In 1.5k/128k  ● Busy +2")))))

(ert-deftest ghost-test-scene-resizes-in-the-graphical-sidebar ()
  (skip-unless (and (display-images-p) (image-type-available-p 'png)))
  (cl-letf (((symbol-function 'ghost-appearance-open)
             (lambda (&rest _)
               (let ((sheet (ghost-test--scene)))
                 (setf (ghost-sprite-sheet-image sheet)
                       (svg-image (svg-create 1280 288) :scale 1 :ascent 'center))
                 sheet))))
    (ghost-test--with-transcript
     (save-window-excursion
       (delete-other-windows)
       (let ((ghost-avatar 'scene)
	     (ghost-window-side 'right)
	     (ghost--selection '((agent . "visitor") (home . "/tmp")))
	     (ghost--status '((busy) (queued . 2) (lastInputTokens . 12000))))
	 (ghost--show)
	 (let ((win (get-buffer-window "*ghost*")))
	   (redisplay t)
	   (should (ghost-scene-p ghost--sprite))
	   (let ((since (ghost-sprite-sheet-since ghost--sprite)))
	     (dolist (delta '(32 -32))
	       (window-resize win delta t nil t)
	       (redisplay t)
	       (should (= 96 (window-tab-line-height win)))
	       (should (equal since (ghost-sprite-sheet-since ghost--sprite)))
	       (let ((right (- (window-pixel-width win) (window-right-divider-width win) 1)))
		 (should (posn-image (posn-at-x-y 0 0 win t)))
		 (should (posn-image (posn-at-x-y right 95 win t))))
	       (with-selected-window win
		 (should (string-match-p (regexp-quote "● Ready +2") (ghost--portrait-row nil))))))
	   (setq ghost-avatar 'portrait)
	   (should-not ghost--sprite)
	   (should-not ghost--sprite-timer)))))))

(ert-deftest ghost-test-portrait-shares-one-image-between-two-native-lines ()
  (ghost-test--with-transcript
   (let ((ghost-avatar 'portrait)
	 (ghost--selection '((agent . "main") (root . "/work/files/") (kbName . "notes")))
	 (ghost--status '((busy . t) (queued . 2) (context (model . "example"))))
	 (image '(image :type svg :data "portrait")))
     (with-current-buffer (ghost--buffer)
       (cl-letf (((symbol-function 'ghost--avatar) (lambda () image))
		 ((symbol-function 'frame-char-width) (lambda (&optional _) 10))
		 ((symbol-function 'frame-char-height) (lambda (&optional _) 22))
		 ((symbol-function 'window-body-width) (lambda (&rest _) 80)))
	 (let ((top (ghost--portrait-row t)) (bottom (ghost--portrait-row nil)))
	   (should (equal (get-text-property 0 'display top) `((slice 0 0 96 48) ,image)))
	   (should (equal (get-text-property 0 'display bottom) `((slice 0 48 96 48) ,image)))
	   (should (equal (string-trim top) "ghost ● Busy · 2 queued"))
	   (should-not (get-text-property (string-match "ghost" top) 'help-echo top))
	   (should (text-property-any 0 (length top) 'face 'ghost-agent-name top))
	   (should (string-match-p "example" bottom))
	   (should-not (ghost-test--displays (ghost--lighter)))
	   (should-not (image-property image :height))))
       (should (local-variable-p 'tab-line-format))
       (should (local-variable-p 'mode-line-format))
       (dolist (style '(compact banner nil))
	 (setq ghost-avatar style)
	 (should-not (local-variable-p 'tab-line-format))
	 (should (equal (ghost--header-line) "ghost  busy · 2 queued"))
	 (setq ghost-avatar 'portrait)
	 (should (local-variable-p 'tab-line-format)))))))

(ert-deftest ghost-test-portrait-reserves-space-for-the-queue ()
  (ghost-test--with-transcript
   (let ((ghost--name (make-string 90 ?W))
	 (ghost--status '((busy . t) (queued . 2))))
     (cl-letf (((symbol-function 'window-body-width)
		(lambda (&optional _ pixels) (* 65 (if pixels (frame-char-width) 1))))
	       ((symbol-function 'ghost--avatar) #'ignore))
       (let ((ghost-avatar 'banner))
	 (should (string-suffix-p "…  busy · 2 queued" (ghost--header-line))))
       (let* ((row (ghost--portrait-row t))
	      (status (ghost--state))
	      (left (substring row 0 (- (length row) (length status) 1))))
	 (should (string-suffix-p "… ● Busy · 2 queued" row))
	 (should (<= (+ (string-pixel-width left) (string-pixel-width status)
			(* 3 (frame-char-width)))
		     (* 65 (frame-char-width)))))))))

(ert-deftest ghost-test-portrait-fits-demo-font-and-shortens-by-window-width ()
  (ghost-test--with-transcript
   (let ((ghost-avatar 'portrait)
	 (ghost--name "Frieren")
	 (ghost--selection '((agent . "main") (root . "/tmp/files/") (kbName . "notes")))
	 (ghost--status '((busy . t) (queued . 1) (lastInputTokens . 2900)
			  (context (model . "gpt-6.1-sol") (windowTokens . 272000))))
	 (columns 36))
     (cl-letf (((symbol-function 'frame-char-width) (lambda (&optional _) 18))
	       ((symbol-function 'frame-char-height) (lambda (&optional _) 40))
	       ((symbol-function 'window-body-width) (lambda (&rest _) columns))
	       ((symbol-function 'ghost--prompt-window) #'selected-window)
	       ((symbol-function 'ghost--avatar) (lambda () '(image :type svg :scale 1))))
       (let ((top (ghost--portrait-row t)) (bottom (ghost--portrait-row nil)))
	 (should (string-match-p (regexp-quote "Frieren ● Busy +1") top))
	 (should (string-match-p (regexp-quote "gpt-6.1-sol In 2.9k/272k") bottom))
	 (should (equal (ghost--prompt nil 'ask) "Queue for Frieren: "))
	 (should (equal (ghost--prompt nil 'steer) "Steer Frieren: ")))
       (setq columns 85)
       (should (equal (string-trim (ghost--portrait-row t)) "Frieren ● Busy · 1 queued"))
       (should (string-match-p "Last input" (ghost--portrait-row nil)))))))

(ert-deftest ghost-test-portrait-shows-last-input-without-a-reply-date ()
  (ghost-test--with-transcript
   (let ((ghost--status '((context (injectedTokens . 3200) (windowTokens . 128000))
			  (usage (input . 900000)))))
     (should (equal (ghost--input-count) "Base ~3.2k / 128k"))
     (push '(lastInputTokens . 64000) ghost--status)
     (should (equal (ghost--input-count) "Last input 64k / 128k"))
     (setq ghost--status '((lastInputTokens . 789)))
     (should (equal (ghost--input-count) "Last input 789"))
     (with-current-buffer (ghost--buffer)
       (ghost--skip (ghost-test--entry :id 1 :kind "assistant" :text "Yes"
				      :at "2026-12-14T15:30:00+13:00"))
       (should (equal ghost--last-answer "Yes"))
       (cl-letf (((symbol-function 'ghost--avatar) #'ignore))
	 (should (equal (string-trim (ghost--portrait-slice nil)) "Last input 789")))))))

(defvar ghost-companion-mode)

(ert-deftest ghost-test-companion-fits-beside-transcript-activity ()
  (ghost-test--with-transcript
   (let ((ghost--activity (cons (make-string 80 ?x) (current-time)))
	 (ghost-companion-mode t))
     (dolist (width '(32 40 58))
       (cl-letf (((symbol-function 'window-body-width) (lambda (&rest _) width)))
	 (let ((indicator (ghost--companion-indicator)))
	   (should (string-prefix-p "●" indicator))
	   (should (string-match-p "Companion on" (get-text-property 0 'help-echo indicator)))
	   (should (<= (string-width (concat "  " (ghost--mode-line) " " indicator "  Bottom  "))
		       width))))))))

(ert-deftest ghost-test-transcript-mode-line-follows-activity ()
  (ghost-test--with-transcript
   (with-current-buffer (ghost--buffer)
     (should (string-match-p "RET Ask" (ghost--mode-line)))
     (setq ghost--activity (cons 'writing (current-time)))
     (should (string-match-p "Writing" (ghost--mode-line)))
     (let ((ghost--prompting (selected-frame)))
       (should (string-match-p "RET Send" (ghost--mode-line))))
     (setq ghost--status (list (list 'consolidation (cons 'from "2026-12-14"))))
     (should (equal "● Ready" (ghost--state)))
     (setf (alist-get 'running (alist-get 'consolidation ghost--status)) t)
     (should (equal "Updating memory" (ghost--state))))))

(ert-deftest ghost-test-ask-falls-back-when-child-frames-are-unavailable ()
  (let ((origin (selected-window)))
    (cl-letf (((symbol-function 'ghost--prompt-window) (lambda () origin))
	      ((symbol-function 'ghost--make-prompt-frame) (lambda (_) (error "Unavailable")))
	      ((symbol-function 'read-string)
	       (lambda (prompt initial history)
		 (should (equal prompt "Ask: "))
		 (should-not initial)
		 (should (eq history 'ghost-history))
		 (should (string-match-p "C-g Cancel" (ghost--mode-line)))
		 "question")))
      (should (equal (ghost--read-ask "Ask: ") "question"))
      (should-not ghost--prompting)
      (should (eq (selected-window) origin)))))

(ert-deftest ghost-test-prompt-follows-the-visible-window ()
  (ghost-test--with-transcript
   (save-window-excursion
     (delete-other-windows)
     (let ((ghost-window-side 'right))
       (ghost--buffer)
       (should-not (ghost--prompt-window))
       (ghost--show)
       (should (eq (ghost--prompt-window)
		   (and (display-graphic-p) (get-buffer-window "*ghost*"))))
       (when (display-graphic-p)
	 (let* ((origin (selected-window))
		(side (get-buffer-window "*ghost*"))
		(width (window-pixel-width side))
		(input (make-string (* 5 (window-total-width side)) ?x))
		(ghost-history nil)
		(unread-command-events nil)
		child measured)
	   (minibuffer-with-setup-hook
	       (lambda ()
		 (setq child (selected-frame)
		       unread-command-events (append input '(f8 13)))
		 (use-local-map (copy-keymap (current-local-map)))
		 (local-set-key
		  [f8] (lambda ()
			 (interactive)
			 (redisplay t)
			 (setq measured (list (window-pixel-height) (frame-char-height)
					      (window-start) (point) (point-max)))))
		 (should (window-minibuffer-p (selected-window)))
		 (should (= width (window-pixel-width))))
	     (should (equal (ghost--read-ask "Ask: ") input)))
	   (pcase-let ((`(,height ,line ,start ,cursor ,end) measured))
	     (should (= height (* 3 line)))
	     (should (> start 1))
	     (should (= cursor end)))
	   (should-not (frame-live-p child))
	   (should (eq origin (selected-window)))
	   (should (equal (car ghost-history) input))))
       (quit-window nil (get-buffer-window "*ghost*"))
       (switch-to-buffer "*ghost*")
       (should-not (ghost--prompt-window))))))

(ert-deftest ghost-test-prompt-stays-inside-sidebar-above-a-bottom-window ()
  (skip-unless (display-graphic-p))
  (ghost-test--with-transcript
   (save-window-excursion
     (delete-other-windows)
     (let ((window-sides-vertical nil)
	   (ghost-window-side 'right)
	   (ghost-history nil)
	   (unread-command-events nil))
       (ghost--show)
       (with-temp-buffer
	 (display-buffer-in-side-window (current-buffer) '((side . bottom) (window-height . 5)))
	 (let* ((side (get-buffer-window "*ghost*"))
		(edges (window-pixel-edges side))
		(parent (selected-frame))
		measured)
	   (should (< (nth 3 edges) (cadr (window-pixel-edges (minibuffer-window)))))
	   (should (eq side (ghost--prompt-window)))
	   (minibuffer-with-setup-hook
	       (lambda ()
		 (setq unread-command-events '(?x 13)
		       measured (list (frame-parent) (frame-position)
				      (window-pixel-width) (frame-pixel-height))))
	     (should (equal (ghost--read-ask "Ask: ") "x")))
	   (pcase-let ((`(,owner (,x . ,y) ,width ,height) measured))
	     (should (eq parent owner))
	     (should (= (car edges) x))
	     (should (= (window-pixel-width side) width))
	     (should (= (nth 3 edges) (+ y height))))))))))

(ert-deftest ghost-test-carries-the-region-with-its-volume-path ()
  (let* ((root (make-temp-file "ghost-root" t))
         (ghost-root root)
         (file (expand-file-name "code/x.ts" root)))
    (unwind-protect
        (progn
          (make-directory (file-name-directory file))
          (write-region "one\ntwo ```\nthree\nfour\n" nil file)
          (with-current-buffer (find-file-noselect file)
            (goto-char (point-min))
            (forward-line 1)
            (set-mark (point))
            (forward-line 2)
            (activate-mark)
            (let ((context (ghost--region-context)))
              (should (equal (car context) "/code/x.ts:2-3"))
              (should (equal (cdr context)
                             (concat "From /code/x.ts, lines 2-3:\n\n"
                                     "````ts\ntwo ```\nthree\n````\n"))))
            (kill-buffer)))
      (delete-directory root t))))

(ert-deftest ghost-test-says-where-an-ask-is-asked-from ()
  (let* ((root (make-temp-file "ghost-root" t))
         (ghost-root root)
         (inside (expand-file-name "docs/a.md" root))
         (outside (make-temp-file "ghost-outside" nil ".ts" "one\ntwo\n")))
    (unwind-protect
        (progn
          (make-directory (file-name-directory inside))
          (write-region "one\ntwo\nthree\n" nil inside)
          (with-current-buffer (find-file-noselect inside)
            (forward-line 2)
            (should (equal (ghost-context) "From Emacs: /docs/a.md, line 3"))
            (insert "more ")
            (should (equal (ghost-context)
                           "From Emacs: /docs/a.md, line 3 (unsaved changes)"))
            (set-buffer-modified-p nil)
            (kill-buffer))
          (with-current-buffer (find-file-noselect outside)
            (forward-line 1)
            (should (equal (ghost-context)
                           (format "From Emacs: %s (on this machine, outside the Volume), line 2"
                                   outside)))
            (kill-buffer))
          (with-temp-buffer
            (rename-buffer "ghost-test notes" t)
            (should (equal (ghost-context)
                           (format "From Emacs: the buffer %s, line 1" (buffer-name))))))
      (delete-file outside)
      (delete-directory root t))))

(ert-deftest ghost-test-says-which-repository-a-magit-buffer-shows ()
  (let ((ghost-root (make-temp-file "ghost-root" t))
        (defined (fboundp 'magit-mode)))
    (unless defined
      (define-derived-mode magit-mode special-mode "Magit"))
    (define-derived-mode ghost-test-magit-status-mode magit-mode "Magit Status")
    (unwind-protect
        (cl-letf (((symbol-function 'magit-toplevel) (lambda () "/Users/me/code/repo/"))
                  ((symbol-function 'magit-get-current-branch) (lambda () "main")))
          (with-temp-buffer
            (ghost-test-magit-status-mode)
            (should (equal (ghost-context)
                           (concat "From Emacs: magit, the git repository /Users/me/code/repo"
                                   " (on this machine, outside the Volume), branch main")))))
      (fmakunbound 'ghost-test-magit-status-mode)
      (unless defined (fmakunbound 'magit-mode))
      (delete-directory ghost-root t))))

(ert-deftest ghost-test-counts-region-lines-from-the-top-of-a-narrowed-file ()
  (with-temp-buffer
    (insert "one\ntwo\nthree\nfour\n")
    (narrow-to-region (line-beginning-position -1) (point-max))
    (set-mark (point-min))
    (goto-char (point-max))
    (activate-mark)
    (should (string-match-p ", lines 3-4:" (cdr (ghost--region-context))))))

(ert-deftest ghost-test-names-a-file-outside-the-volume ()
  (let ((ghost-root (make-temp-file "ghost-root" t))
        (file (make-temp-file "ghost-outside" nil ".el" "(one)\n")))
    (unwind-protect
        (with-current-buffer (find-file-noselect file)
          (set-mark (point-min))
          (goto-char (point-max))
          (activate-mark)
          (should (string-match-p
                   "\\`From .*ghost-outside.*\\.el (on this machine, outside the Volume), line 1:"
                   (cdr (ghost--region-context))))
          (kill-buffer))
      (delete-file file)
      (delete-directory ghost-root t))))

(ert-deftest ghost-test-reads-every-line-of-a-chunk-that-makes-buttons ()
  (let* ((root (make-temp-file "ghost-root" t))
         (ghost-root root)
         (proc (make-pipe-process :name "ghost-test" :noquery t)))
    (unwind-protect
        (ghost-test--with-transcript
         (write-region "" nil (expand-file-name "core.md" root))
         (ghost--lines
          proc
          (concat "{\"type\":\"snapshot\",\"transcript\":{\"entries\":[]},"
                  "\"status\":{\"busy\":false,\"queued\":0}}\n"
                  "{\"type\":\"entry\",\"entry\":{\"id\":1,\"kind\":\"user\","
                  "\"text\":\"See /core.md and 20261020T151948\",\"askId\":\"a\"}}\n"
                  "{\"type\":\"entry\",\"entry\":{\"id\":2,\"kind\":\"assistant\","
                  "\"text\":\"Seen.\",\"toolCalls\":[]}}\n{\"type\":")
          (lambda (line) (ghost--watch-line proc line)))
         (should (string-match-p
                  "\\`[0-9:]+ you › See /core.md and 20261020T151948\n[0-9:]+ ghost › Seen\\.\n\\'"
                  (ghost-test--text)))
         (should-not (process-get proc 'ghost-stderr))
         (should (equal (process-get proc 'ghost-pending) "{\"type\":")))
      (delete-process proc)
      (delete-directory root t))))

(ert-deftest ghost-test-reads-on-past-a-line-that-fails ()
  (let ((proc (make-pipe-process :name "ghost-test" :noquery t))
        (debug-on-error nil)
        (inhibit-message t)
        (read nil))
    (unwind-protect
        (let ((fn (lambda (line)
                    (when (equal line "bad") (error "Bad line"))
                    (push line read))))
          (ghost--lines proc "bad\nok\n{\"a\"" fn)
          (ghost--lines proc ":1}\n" fn)
          (should (equal (reverse read) '("ok" "{\"a\":1}")))
          (should (equal (process-get proc 'ghost-pending) "")))
      (delete-process proc))))

(defun ghost-test--program (dir)
  "Write a fake `ghost' into DIR that logs its arguments and cwd per command."
  (let ((program (expand-file-name "ghost" dir)))
    (write-region
     (concat "#!/bin/sh\n"
             "printf '%s\\n' \"$(pwd -P)\" \"$@\" > \"$(dirname \"$0\")/$1.args\"\n"
             "[ \"$1\" = context ] && printf '{\"runtime\":\"/test\",\"agent\":\"main\",\"root\":\"%s\",\"home\":\"/test\"}\\n' \"$GHOST_WORKSPACE\" && exit\n"
             "[ \"$1\" = name ] && echo ghost && exit\n"
	     "[ \"$1\" = journal ] && echo \"$GHOST_AGENT $@\" && exit\n"
             "echo '{\"type\":\"snapshot\",\"transcript\":{\"entries\":[]},"
             "\"status\":{\"busy\":true,\"queued\":0}}'\n"
             "echo 'ghost: a line on stderr' >&2\n"
             "echo '{\"type\":\"settled\",\"id\":\"x\",\"status\":\"done\","
             "\"text\":\"the answer\"}'\n"
             "[ \"$1\" = quick ] && echo '{\"type\":\"quick\","
             "\"text\":\"the quick answer\"}'\n"
             "[ \"$1\" = watch ] && exec sleep 30\n")
     nil program)
    (set-file-modes program #o755)
    program))

(ert-deftest ghost-test-asks-from-the-directory-and-inserts-the-answer ()
  (let* ((dir (file-name-as-directory (make-temp-file "ghost-bin" t)))
         (ghost-program (ghost-test--program dir))
         (ghost-root dir))
    (unwind-protect
        (ghost-test--with-transcript
         (with-temp-buffer
           (insert "before:")
           (let ((marker (point-marker)))
             (ghost--ask "-not an option" dir
                         (lambda (text) (ghost--insert-answer marker text))
                         "From Emacs: the buffer x, line 1")
             (should (= ghost--asks 1))
             ;; The watch may have ended while the ask was written.
             (should (process-live-p ghost--watch))
             (while (> ghost--asks 0) (accept-process-output nil 0.05))
             (should (equal (buffer-string) "before:the answer"))))
         (should (equal (with-temp-buffer
                          (insert-file-contents (expand-file-name "ask.args" dir))
                          (split-string (buffer-string) "\n" t))
                        (list (directory-file-name (file-truename dir))
			      "ask" "--json" "--reply-only" "--from=Emacs"
                              "--context=From Emacs: the buffer x, line 1"
                              "--" "-not an option"))))
      (delete-directory dir t))))

(ert-deftest ghost-test-names-the-file-an-ask-is-from ()
  (let* ((dir (file-name-as-directory (make-temp-file "ghost-bin" t)))
         (ghost-program (ghost-test--program dir))
         (ghost-root dir)
         (file (expand-file-name "a.c" dir))
         (outside (make-temp-file "ghost-outside" nil ".c")))
    (unwind-protect
        (ghost-test--with-transcript
         (write-region "int a;\n" nil file)
         (with-current-buffer (find-file-noselect file)
           (unwind-protect
               (let ((source (ghost--source-file)))
                 (should (equal source (file-truename file)))
                 (ghost--ask "hi" dir #'ignore nil source)
                 (while (> ghost--asks 0) (accept-process-output nil 0.05))
                 (should (member (concat "--file=" (file-truename file))
                                 (split-string (ghost-test--args dir "ask") "\n"))))
             (kill-buffer)))
         ;; Outside the workspace, or no file at all: the directory says where.
         (with-current-buffer (find-file-noselect outside)
           (unwind-protect (should-not (ghost--source-file)) (kill-buffer)))
         (with-temp-buffer (should-not (ghost--source-file))))
      (delete-file outside)
      (delete-directory dir t))))

(defun ghost-test--args (dir command)
  "The arguments the fake `ghost' in DIR logged for COMMAND, one per line."
  (with-temp-buffer
    (insert-file-contents (expand-file-name (concat command ".args") dir))
    (goto-char (point-min))
    (forward-line 1)
    (string-trim-right (buffer-substring (point) (point-max)) "\n")))

(ert-deftest ghost-test-compiled-quick-commands-work-with-only-ghost-loaded ()
  (let ((dir (file-name-directory (locate-library "ghost")))
	(command (macroexpand-1 '(ghost-define-command ghost-test-compiled "Explain"))))
    (should
     (zerop
      (call-process (expand-file-name invocation-name invocation-directory)
		    nil nil nil "-Q" "--batch" "-L" dir "-l" "ghost"
		    "--eval" (prin1-to-string command)
		    "--eval" "(catch 'ready
				(cl-letf (((symbol-function 'ghost--select)
					   (lambda () (throw 'ready t))))
				  (ghost-test-compiled)))")))))

(ert-deftest ghost-test-defines-a-command-that-asks-quick-or-the-ghost ()
  (let* ((dir (file-name-as-directory (make-temp-file "ghost-bin" t)))
         (ghost-program (ghost-test--program dir))
         (ghost-root dir)
         (ghost-quick-effort "low")
         (transient-mark-mode t)
         (messages nil))
    (ghost-define-command ghost-test-explain "Explain it." :model "mini")
    (unwind-protect
        (ghost-test--with-transcript
         (cl-letf (((symbol-function 'message)
                    (lambda (format &rest args)
                      (push (apply #'format-message format args) messages)))
                   ((symbol-function 'read-string)
                    (lambda (_prompt &optional _initial _history default)
                      default)))
           (should (string-match-p "Ask the model: Explain it\\."
                                   (documentation 'ghost-test-explain)))
           (with-temp-buffer
             (setq default-directory dir)
             (insert " an apple ")
             (set-mark (point-min))
             (ghost-test-explain)
             (with-timeout (5 (ert-fail "no quick answer"))
               (while (not (member "the quick answer" messages))
                 (accept-process-output nil 0.05)))
             (should (equal (ghost-test--args dir "quick")
                            (concat "quick\n--json\n--system\nExplain it.\n"
                                    "--model\nmini\n--effort\nlow\n--html\n--\nan apple")))
             ;; Without a region, the symbol at point is the default.
             (deactivate-mark)
             (goto-char 4)
             (ghost-test-explain t)
             (while (> ghost--asks 0) (accept-process-output nil 0.05))
             (should (equal (ghost-test--args dir "ask")
			    (concat "ask\n--json\n--reply-only\n--from=Emacs\n--context=From Emacs: the buffer "
                                    (buffer-name) ", line 1\n--\nExplain it.\n\nan"))))))
      (fmakunbound 'ghost-test-explain)
      (when (get-buffer "*ghost quick*") (kill-buffer "*ghost quick*"))
      (delete-directory dir t))))

(ert-deftest ghost-test-logs-quick-answers-and-shows-long-ones ()
  (let ((messages nil) (ghost--quick-answer nil) (kill-ring nil) (ghost--name "ghost"))
    (when (get-buffer "*ghost quick*") (kill-buffer "*ghost quick*"))
    (unwind-protect
        (cl-letf (((symbol-function 'message)
                   (lambda (format &rest args)
                     (push (apply #'format-message format args) messages))))
          (ghost--quick-answer "apple" "A *fruit*." "<p>A <em>fruit</em>.</p>")
          (should (member "A fruit." messages))
          (should-not (get-buffer-window "*ghost quick*" t))
          (ghost-quick-copy)
          (should (equal (current-kill 0) "A *fruit*."))
          ;; A long answer shows the log at its entry instead.
          (let ((long (mapconcat #'number-to-string (number-sequence 1 80) "\n")))
            (ghost--quick-answer "count" long)
            (should-not (member long messages))
            (let ((window (get-buffer-window "*ghost quick*" t)))
              (should window)
              (should (= (window-start window) ghost--quick-entry))
              (with-current-buffer "*ghost quick*"
                (should (eq major-mode 'ghost-quick-mode))
                (should (string-match-p
                         "\\`[0-9:]+ you › apple\n[0-9:]+ ghost › A fruit\\.\n\n[0-9:]+ you › count\n[0-9:]+ ghost › 1\n2\n"
                         (buffer-string)))
                (should (= ghost--quick-entry
                           (save-excursion (goto-char (point-max))
                                           (search-backward "you › count")
                                           (line-beginning-position)))))))
          (ghost-quick-show)
          (should-not (get-buffer-window "*ghost quick*" t)))
      (when (get-buffer "*ghost quick*") (kill-buffer "*ghost quick*")))))

(ert-deftest ghost-test-names-the-agent-with-ghost-name ()
  (let* ((dir (file-name-as-directory (make-temp-file "ghost-bin" t)))
         (ghost-root dir)
         (ghost-program (expand-file-name "ghost" dir))
         (fake (lambda (name)
                 (write-region (concat "#!/bin/sh\n"
                                       "[ \"$1\" = name ] && echo " name " && exit\n"
                                       "exec sleep 30\n")
                               nil ghost-program)
                 (set-file-modes ghost-program #o755))))
    (unwind-protect
        (ghost-test--with-transcript
         (setq ghost--name nil)
         (funcall fake "Wisp")
         (should (equal (ghost--name) "Wisp"))
         (should (equal (ghost--prompt nil 'ask) "Ask Wisp: "))
         (with-current-buffer (ghost--buffer)
           (let ((inhibit-read-only t))
             (ghost--entry (ghost-test--entry :id 1 :kind "assistant"
                                              :text "Hello" :toolCalls []))))
         (should (string-suffix-p "Wisp › Hello\n" (ghost-test--text)))
         ;; Asked once: a renamed soul shows when the next watch starts.
         (funcall fake "Fern")
         (should (equal (ghost--name) "Wisp"))
         (setq ghost--avatar '(compact))
         (ghost--ensure-watch)
         (should (equal (ghost--name) "Fern"))
         (should-not ghost--avatar)
         (ghost--stop-watch)
         (setq ghost--name nil ghost-program (expand-file-name "missing" dir))
         (should (equal (ghost--name) "ghost"))
         ;; Kept, so the mode line does not run the program on every redisplay.
         (should (equal ghost--name "ghost")))
      (delete-directory dir t))))

(ert-deftest ghost-test-ends-the-watch-when-idle-and-hidden ()
  (let* ((dir (file-name-as-directory (make-temp-file "ghost-bin" t)))
         (ghost-root dir)
         (ghost-program (expand-file-name "ghost" dir)))
    (write-region (concat "#!/bin/sh\n"
                          "echo '{\"type\":\"snapshot\","
                          "\"transcript\":{\"entries\":[]},"
                          "\"status\":{\"busy\":false,\"queued\":0}}'\n"
                          "exec sleep 30\n")
                  nil ghost-program)
    (set-file-modes ghost-program #o755)
    (unwind-protect
        (ghost-test--with-transcript
         (ghost--ensure-watch)
         (should ghost--idle-timer)
         (while (not ghost--status) (accept-process-output ghost--watch 0.05))
         (should (equal (ghost--header-line) "idle"))
         (let ((watch ghost--watch))
           (setq ghost--status '((busy . t)))
           (ghost--idle)
           (should (process-live-p watch))
           (should ghost--idle-timer)
           (setq ghost--status '((busy)))
           ;; Something else has a use for it.
           (let ((ghost-keep-watch-functions (list #'ignore #'always)))
             (ghost--idle)
             (should (process-live-p watch))
             (should ghost--idle-timer))
           (ghost--idle)
           (should-not (process-live-p watch))
           (should-not ghost--watch)
           (should (equal (ghost--header-line) "not watching")))
         (when ghost--idle-timer (cancel-timer ghost--idle-timer)))
      (delete-directory dir t))))

;;;; Clearing

(ert-deftest ghost-test-hides-entries-up-to-the-mark ()
  (ghost-test--with-transcript
   (setq ghost--mark 2)
   (ghost--event
    (ghost-test--snapshot
     (ghost-test--entry :id 1 :kind "assistant" :text "Old." :toolCalls [])
     (ghost-test--entry :id 2 :kind "user" :text "Read it." :askId "a")
     (ghost-test--entry :id 3 :kind "assistant" :text "Done." :toolCalls [])))
   (should (string-match-p
            (concat "\\`── 2 earlier entries hidden · C-u C-c M-o shows them ──\n"
                    "[0-9:]+ ghost › Done\\.\n\\'")
            (ghost-test--text)))
   ;; Hidden, the ask still makes its answer an answer, not unasked.
   (should-not (string-match-p "◆" (ghost-test--text)))
   (should (= ghost--last-id 3))
   (should (= ghost--mark 2))))

(ert-deftest ghost-test-drops-a-mark-above-every-entry ()
  (ghost-test--with-transcript
   (write-region "10\n" nil ghost-clear-file)
   (setq ghost--mark 10)
   (ghost--event
    (ghost-test--snapshot
     (ghost-test--entry :id 1 :kind "user" :text "Hi" :askId "a")))
   (should (string-match-p "\\`[0-9:]+ you › Hi\n\\'" (ghost-test--text)))
   (should-not ghost--mark)
   (should-not (file-exists-p ghost-clear-file))))

(ert-deftest ghost-test-clears-the-transcript-and-shows-it-again ()
  (let* ((dir (file-name-as-directory (make-temp-file "ghost-bin" t)))
         (ghost-root dir)
         (ghost-program (expand-file-name "ghost" dir)))
    ;; Each watch starts with the same session, in the middle of an answer.
    (write-region (concat "#!/bin/sh\n"
                          "[ \"$1\" = name ] && echo ghost && exit\n"
                          "echo '{\"type\":\"snapshot\",\"transcript\":{\"entries\":["
                          "{\"id\":1,\"kind\":\"user\",\"text\":\"One\",\"askId\":\"a\"},"
                          "{\"id\":2,\"kind\":\"assistant\",\"text\":\"Two\","
                          "\"toolCalls\":[{\"id\":\"c1\",\"name\":\"read\",\"args\":{}}]}],"
                          "\"partial\":\"Thr\"},"
                          "\"status\":{\"busy\":true,\"queued\":0}}'\n"
                          "exec sleep 30\n")
                  nil ghost-program)
    (set-file-modes ghost-program #o755)
    (cl-flet ((snapshot ()
                (with-timeout (5 (ert-fail "no snapshot"))
                  (while (not ghost--status) (accept-process-output ghost--watch 0.05)))))
      (unwind-protect
          (ghost-test--with-transcript
           (should-error (ghost-clear) :type 'user-error)
           (ghost--ensure-watch)
           (snapshot)
           (ghost-clear)
           (should (= (ghost--read-mark) 2))
           (snapshot)
           ;; The answer being written stays.
           (should (string-match-p
                    (concat "\\`── 2 earlier entries hidden · C-u C-c M-o shows them ──\n"
                            "[0-9:]+ ghost › Thr\\'")
                    (ghost-test--text)))
           ;; What comes after shows below it; a result whose call is hidden
           ;; shows the call.
           (ghost--event `((type . "entry")
                           (entry . ,(ghost-test--entry :id 3 :kind "tool" :callId "c1"
                                                        :name "read" :text "x"))))
           (ghost--event `((type . "entry")
                           (entry . ,(ghost-test--entry :id 4 :kind "assistant"
                                                        :text "Three." :toolCalls []))))
           (should (string-match-p
                    "shows them ──\n  ▸ read {}\n[0-9:]+ ghost › Three\\.\n\\'"
                    (ghost-test--text)))
           (ghost-clear t)
           (should-not (file-exists-p ghost-clear-file))
           (snapshot)
           (should (string-match-p "\\`[0-9:]+ you › One\n[0-9:]+ ghost › Two\n"
                                   (ghost-test--text))))
        (delete-directory dir t)))))


(ert-deftest ghost-test-selection-follows-project-and-preserves-drafts ()
  (let* ((dir (file-name-as-directory (make-temp-file "ghost-selection" t)))
         (default-directory dir)
         (ghost-root dir)
         (ghost-home dir)
         (ghost-agent "ada")
         (ghost-kb "work")
         (ghost--pinned nil)
         (ghost-program (ghost-test--program dir))
         sent)
    (unwind-protect
        (ghost-test--with-transcript
         (cl-letf (((symbol-function 'process-lines)
                    (lambda (_program command)
                      (should (equal command "context"))
                      (list (json-encode
                             `((runtime . ,(concat "/run/" (getenv "GHOST_AGENT")))
                               (agent . ,(getenv "GHOST_AGENT"))
                               (root . ,(getenv "GHOST_WORKSPACE"))
                               (home . ,(getenv "GHOST_HOME"))
                               (kbName . ,(getenv "GHOST_KB"))
                               (kb . ,(concat dir "kb")))))))
                   ((symbol-function 'project-current) (lambda (&rest _) nil))
                   ((symbol-function 'ghost--ask)
                    (lambda (&rest _)
                      (let ((process-environment (ghost--environment ghost--selection)))
                        (setq sent (mapcar #'getenv '("GHOST_AGENT" "GHOST_KB_ID" "GHOST_WORKSPACE")))))))
           (ghost--select)
           (let ((mark (ghost--clear-path))
                 (root (alist-get 'root ghost--selection)))
             (ghost--compose nil "context" dir 'ask)
             (insert "Ada's draft")
             (ghost-switch-agent "alice")
             (ghost-switch-kb "personal")
             (should-not (equal (ghost--clear-path) mark))
	     (should (string-match-p "alice.*personal" (ghost--selection-label)))
             (ghost-compose-send)
             (should (equal sent (list "ada" "work" root)))
             (with-current-buffer (ghost--buffer)
               (ghost--select)
               (should (equal (alist-get 'agent ghost--selection) "ada")))
             (should (equal ghost-agent "alice"))
             (should (equal ghost-kb "personal")))))
      (delete-directory dir t))))

(ert-deftest ghost-test-open-history-resolves-again-after-setup-and-switches ()
  (let* ((dir (file-name-as-directory (make-temp-file "ghost-history" t)))
	 (ghost-home dir)
	 (ghost-agent "ada")
	 (ghost--pinned dir)
	 (process-environment (copy-sequence process-environment))
	 (ghost--selection nil) (ghost--selection-key nil)
	 shell)
    (setenv "GHOST_SHELL_DIR" (concat dir "local"))
    (unwind-protect
	(cl-letf (((symbol-function 'dired) #'identity)
		  ((symbol-function 'call-process)
		   (lambda (_program _in _out _display command)
		     (should (equal command "context"))
		     (should (equal (getenv "GHOST_SHELL_DIR") (concat dir "local")))
		     (let ((path (and shell (concat (getenv "GHOST_HOME") "agents/"
						    (getenv "GHOST_AGENT") "/shells/" shell))))
		       (insert (json-encode `((historyDir . ,(or path :null)))))
		       0))))
	  (let ((cached '((runtime . "/old") (historyDir))))
	    (setq ghost--selection-key (let* ((ghost-root (file-truename dir))
					     (process-environment (ghost--environment)))
					(ghost--context-key))
		  ghost--selection cached)
	    (should-error (ghost-open-history) :type 'user-error)
	    (setq shell "mbp")
	    (let ((first (concat dir "agents/ada/shells/mbp")))
	      (should-error (ghost-open-history) :type 'user-error)
	      (should-not (file-exists-p first))
	      (make-directory first t)
	      (should (equal (ghost-open-history) first))
	      (setq ghost--pinned first)
	      (should (equal (ghost-open-history) first)))
	    (setq ghost-home (concat dir "other/") ghost-agent "bo")
	    (let ((next (concat ghost-home "agents/bo/shells/mbp")))
	      (make-directory next t)
	      (should (equal (ghost-open-history) next)))
	    (should (eq ghost--selection cached))))
      (delete-directory dir t))))

(ert-deftest ghost-test-inspect-honors-the-draft-and-transcript ()
  (let ((ghost-agent "bo")
	(ghost-home "/new")
	(ghost--selection `((agent . "ada") (home . "/home") (base . "/shell")
			    (root . ,default-directory))))
    (cl-letf (((symbol-function 'call-process)
	       (lambda (&rest _)
		 (insert (getenv "GHOST_HOME") " " (getenv "GHOST_AGENT") " " (getenv "GHOST_SHELL_DIR"))
		 0)))
      (with-temp-buffer
	(setq major-mode 'ghost-transcript-mode)
	(should (equal (ghost--inspect "context") "/home ada /shell")))
      (let ((ghost--draft-selection (cons '(agent . "pip") ghost--selection)))
	(should (equal (ghost--inspect "journal") "/home pip /shell"))))))

(ert-deftest ghost-test-journal-follows-the-agent-without-switching-the-transcript ()
  (let* ((dir (make-temp-file "ghost-journal" t))
	 (ghost-program (ghost-test--program dir))
	 (ghost--pinned dir)
	 (ghost-agent "ada")
	 (ghost--selection '((agent . "pip")))
	 (ghost-selection-change-hook (list (lambda () (ert-fail "Switched conversation")))))
    (unwind-protect
	(save-window-excursion
	  (call-interactively #'ghost-journal)
	  (with-current-buffer "*Ghost journal*"
	    (should buffer-read-only)
	    (should (equal (buffer-string) "ada journal --\n")))
	  (setq ghost-agent "bo")
	  (let ((current-prefix-arg '(4)))
	    (cl-letf (((symbol-function 'read-string) (lambda (_) "2026-01-01 2026-01-07")))
	      (call-interactively #'ghost-journal)))
	  (with-current-buffer "*Ghost journal*"
	    (should (equal (buffer-string) "bo journal -- 2026-01-01 2026-01-07\n")))
	  (should (equal (alist-get 'agent ghost--selection) "pip")))
      (when (get-buffer "*Ghost journal*") (kill-buffer "*Ghost journal*"))
      (delete-directory dir t))))

(ert-deftest ghost-test-resets-view-on-workspace-change ()
  (ghost-test--with-transcript
   (let ((ghost-root default-directory)
         (first `((agent . "ada") (root . ,default-directory) (runtime . "/one")))
         (next `((agent . "ada") (root . ,temporary-file-directory) (runtime . "/two"))))
     (ghost--activate first)
     (setq ghost--name "Ada")
     (ghost--event (ghost-test--snapshot
                    (ghost-test--entry :id 1 :kind "assistant" :text "Old." :toolCalls [])))
     (should (string-match-p "Old" (ghost-test--text)))
     (ghost--activate next)
     (should-not ghost--last-answer)
     (should-not ghost--last-id)
     (should-not ghost--name)
     (should (equal "" (ghost-test--text)))
     (should (equal (buffer-local-value 'default-directory (ghost--buffer))
                    temporary-file-directory)))))

(provide 'ghost-test)
;;; ghost-test.el ends here
