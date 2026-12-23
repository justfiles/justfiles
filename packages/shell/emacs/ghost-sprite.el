;;; ghost-sprite.el --- Timed poses on a square-tile PNG grid -*- lexical-binding: t; -*-

;;; Code:

(require 'cl-lib)
(require 'image)
(require 'seq)

(cl-defstruct ghost-sprite-sheet
  image size columns states state since (tile 0) next)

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

(defun ghost-sprite-open (directory pixels)
  "Load sprites.png and sprites.json in DIRECTORY for PIXELS per pose.
Return nil if either file is missing or invalid."
  (let ((png (expand-file-name "sprites.png" directory))
	(json (expand-file-name "sprites.json" directory)))
    (when (and (file-readable-p png) (file-readable-p json)
	       (image-type-available-p 'png))
      ;; An optional portrait must never break transcript redisplay.
      (condition-case err
	  (let* ((data (with-temp-buffer
			 (insert-file-contents json)
			 (json-parse-buffer :object-type 'alist)))
		 (size (alist-get 'tile data))
		 (bytes (with-temp-buffer
			  (set-buffer-multibyte nil)
			  (insert-file-contents-literally png)
			  (buffer-string)))
		 (image (and (eq (image-type-from-data bytes) 'png)
			     (create-image bytes 'png t :scale 1 :transform-smoothing nil
					   :ascent 'center)))
		 (dims (and image (image-size image t)))
		 (w (car dims)) (h (cdr dims)))
	    (unless (and dims (integerp size) (> size 0) (>= w size) (>= h size)
			 (zerop (% w size)) (zerop (% h size)))
	      (error "Expected a grid of square tiles"))
	    (setq image (copy-sequence image))
	    (setf (image-property image :scale) (/ (float pixels) size))
	    (make-ghost-sprite-sheet
	     :image image :size size :columns (/ w size)
	     :states (ghost-sprite--states (alist-get 'states data)
					   (* (/ w size) (/ h size)))))
	(error (message "Ghost: ignoring sprites in %s (%s)" directory
			(error-message-string err))
	       nil)))))

(defun ghost-sprite-step (sheet &optional state)
  "Sample SHEET at the current time, optionally switching to STATE.
Return seconds to the next pose, or nil for a still.  Play done once.
When a clip has successors, pick one at the end instead of looping.
A delayed tick skips past missed frames instead of replaying them."
  (let* ((now (current-time))
	 (states (ghost-sprite-sheet-states sheet))
	 (state (or state (ghost-sprite-sheet-state sheet) 'idle)))
    (unless (assq state states) (setq state 'idle))
    (unless (eq state (ghost-sprite-sheet-state sheet))
      (setf (ghost-sprite-sheet-state sheet) state
	    (ghost-sprite-sheet-since sheet) now))
    (pcase-let* ((`(,duration ,frames) (alist-get state states))
		 (choices (or (alist-get state (ghost-sprite-sheet-next sheet))
			      (and (eq state 'done) [idle])))
		 (age (time-subtract now (ghost-sprite-sheet-since sheet)))
		 (elapsed (max 0 (floor (* 1000 (float-time age))))))
      (if (and choices (>= elapsed duration))
	  (ghost-sprite-step sheet (aref choices (random (length choices))))
	(let ((ms (% elapsed duration)))
	  (cl-loop for pair across frames
		   if (< ms (aref pair 1))
		   return (progn
			    (setf (ghost-sprite-sheet-tile sheet) (aref pair 0))
			    (when (or choices (> (length frames) 1))
			      (/ (- (aref pair 1) ms) 1000.0)))
		   else do (cl-decf ms (aref pair 1))))))))

(defun ghost-sprite-slice (sheet size y)
  "Display half a SIZE pixel tile from SHEET at vertical offset Y."
  (let* ((tile (ghost-sprite-sheet-tile sheet))
	 (columns (ghost-sprite-sheet-columns sheet))
	 (scale (/ (float size) (ghost-sprite-sheet-size sheet)))
	 (image (ghost-sprite-sheet-image sheet)))
    (unless (= scale (image-property image :scale))
      (setq image (copy-sequence image))
      (setf (image-property image :scale) scale))
    `((slice ,(* size (% tile columns)) ,(+ y (* size (/ tile columns))) ,size ,(/ size 2))
      ,image)))

(provide 'ghost-sprite)
;;; ghost-sprite.el ends here
