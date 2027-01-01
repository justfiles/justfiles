;;; ghost-sprite.el --- Timed poses on a square-tile PNG grid -*- lexical-binding: t; -*-

;;; Code:

(require 'cl-lib)
(require 'image)
(require 'seq)

(cl-defstruct ghost-sprite-sheet
  image size columns states state since (tile 0) next body stays limit)

(defun ghost-sprite--states (states count)
  "Validate STATES against COUNT tiles and cache each loop's duration."
  (unless (alist-get 'idle states) (error "Missing idle animation"))
  (mapcar
   (pcase-lambda (`(,name . ,frames))
     (unless (and (vectorp frames) (> (length frames) 0))
       (error "Empty animation: %s" name))
     (let ((duration 0))
       (seq-doseq (pair frames)
	 (unless (and (vectorp pair) (= (length pair) 2)
		      (integerp (aref pair 0)) (<= 0 (aref pair 0) (1- count))
		      (integerp (aref pair 1)) (> (aref pair 1) 0))
	   (error "Invalid [tile, milliseconds] in %s" name))
	 (cl-incf duration (aref pair 1)))
       (list name duration frames)))
   states))

(defun ghost-sprite--character (data)
  "Check the common body template in DATA and resolve portrait actions."
  (unless (and (equal (alist-get 'cell data) [40 64])
               (equal (alist-get 'pivot data) [20 62])
               (equal (alist-get 'portrait data) [4 1 32 32]))
    (error "Invalid character template"))
  (let* ((states (alist-get 'states data))
         (neutral (or (alist-get 'talk.neutral states)
                      (alist-get 'talk-front states) (alist-get 'talk states))))
    (dolist (dir '(front se east ne back nw west sw))
      (dolist (action '(stand idle walk think work))
        (let ((clip (intern (format "%s-%s" action dir))))
          (unless (or (assq clip states) (and (eq action 'stand) (assq dir states)))
            (error "Missing clip %s" clip)))))
    (unless neutral (error "Missing neutral speech"))
    (dolist (alias '((idle . idle-front) (thinking . think-front) (working . work-front)))
      (setf (alist-get (car alias) states) (alist-get (cdr alias) states)))
    (setf (alist-get 'writing states) neutral)
    states))

(defun ghost-sprite-open (directory pixels &optional body)
  "Open the portrait in DIRECTORY at PIXELS, or nil for invalid artwork.
With BODY use the portrait rectangle of a full character sheet directly."
  (let* ((stem (expand-file-name (if body "body" "sprites") directory))
         (png (concat stem ".png"))
         (json (concat stem ".json")))
    (when (and (file-readable-p png) (file-readable-p json)
               (image-type-available-p 'png))
      (condition-case err
          (let* ((data (with-temp-buffer
                         (insert-file-contents json)
                         (json-parse-buffer :object-type 'alist)))
                 (states (if body (ghost-sprite--character data) (alist-get 'states data)))
                 (size (if body 32 (alist-get 'tile data)))
                 (bytes (with-temp-buffer
                          (set-buffer-multibyte nil)
                          (insert-file-contents-literally png)
                          (buffer-string)))
                 (image (and (eq (image-type-from-data bytes) 'png)
                             (create-image bytes 'png t :scale 1 :transform-smoothing nil
                                           :ascent 'center)))
                 (dims (and image (image-size image t)))
                 (w (car dims)) (h (cdr dims))
                 (cols (if body (alist-get 'columns data) (/ w size)))
                 (count (if body (alist-get 'count data) (* cols (/ h size)))))
            (unless (and dims (cl-every (lambda (n) (and (integerp n) (> n 0)))
                                        (list size cols count))
                         (= w (* cols (if body 40 size)))
                         (= h (* (ceiling count cols) (if body 64 size))))
              (error "Unexpected sprite grid"))
            (setq image (copy-sequence image))
            (setf (image-property image :scale) (/ (float pixels) size))
            (make-ghost-sprite-sheet
             :image image :size size :columns cols :body body
             :states (ghost-sprite--states states count)))
        (error (message "Ghost: ignoring sprites in %s (%s)" directory
                        (error-message-string err))
               nil)))))

(defun ghost-sprite-sample (sheet state elapsed)
  "Select STATE at ELAPSED milliseconds without following successors.
Return milliseconds until the next frame.  The caller owns the clock."
  (pcase-let* ((`(,duration ,frames) (or (alist-get state (ghost-sprite-sheet-states sheet))
                                        (error "Unknown pose %s" state)))
               (ms (% elapsed duration)))
    (setf (ghost-sprite-sheet-state sheet) state)
    (cl-loop for pair across frames
             if (< ms (aref pair 1))
             return (progn
                      (setf (ghost-sprite-sheet-tile sheet) (aref pair 0))
                      (- (aref pair 1) ms))
             else do (cl-decf ms (aref pair 1)))))

(defun ghost-sprite-step (sheet &optional state)
  "Sample SHEET at the current time, optionally switching to STATE.
Return seconds to the next pose, or nil for a still.  Play done once.
When a clip has successors, pick one at the end instead of looping.
For a variable stay, choose the departure time once on arrival.
A delayed tick skips past missed frames instead of replaying them."
  (let* ((now (current-time))
	 (states (ghost-sprite-sheet-states sheet))
	 (state (or state (ghost-sprite-sheet-state sheet) 'idle)))
    (unless (assq state states) (setq state 'idle))
    (unless (eq state (ghost-sprite-sheet-state sheet))
      (let ((stay (alist-get state (ghost-sprite-sheet-stays sheet))))
	(setf (ghost-sprite-sheet-state sheet) state
	      (ghost-sprite-sheet-since sheet) now
	      (ghost-sprite-sheet-limit sheet)
	      (when stay
		(let ((lo (aref stay 0)) (hi (aref stay 1)))
		  (+ lo (random (1+ (- hi lo)))))))))
    (pcase-let* ((`(,duration ,frames) (alist-get state states))
		 (listen (string-prefix-p "listen." (symbol-name state)))
		 (limit (or (ghost-sprite-sheet-limit sheet) (if listen 8000 duration)))
                 (choices (or (alist-get state (ghost-sprite-sheet-next sheet))
                              (and listen [idle])
			      (and (eq state 'done) [idle])))
		 (age (time-subtract now (ghost-sprite-sheet-since sheet)))
		 (elapsed (max 0 (floor (* 1000 (float-time age))))))
      (if (and choices (>= elapsed limit))
	  (ghost-sprite-step sheet (aref choices (random (length choices))))
	(let ((delay (ghost-sprite-sample sheet state elapsed)))
	  (when (or choices (> (length frames) 1))
	    (/ (if choices (min delay (- limit elapsed)) delay) 1000.0)))))))

(defun ghost-sprite-slice (sheet size y &optional height)
  "Display HEIGHT pixels of a SIZE pixel tile from SHEET at offset Y.
HEIGHT defaults to half the portrait."
  (let* ((tile (ghost-sprite-sheet-tile sheet))
	 (columns (ghost-sprite-sheet-columns sheet))
	 (scale (/ (float size) (ghost-sprite-sheet-size sheet)))
         (body (ghost-sprite-sheet-body sheet))
         (u (if body (round (* scale (+ 4 (* 40 (% tile columns))))) (* size (% tile columns))))
         (v (if body (round (* scale (+ 1 (* 64 (/ tile columns))))) (* size (/ tile columns))))
	 (image (ghost-sprite-sheet-image sheet)))
    (unless (= scale (image-property image :scale))
      (setq image (copy-sequence image))
      (setf (image-property image :scale) scale))
    `((slice ,u ,(+ y v) ,size ,(or height (/ size 2)))
      ,image)))

(provide 'ghost-sprite)
;;; ghost-sprite.el ends here
