;;; ghost-scene.el --- Sensei's study in the transcript -*- lexical-binding: t; -*-

;;; Commentary:

;; The first two rows of the sheet hold the room in daylight and dimmed
;; for speech.  Each remaining tile replaces only the 128 pixels around
;; Sensei, including his background, the desk and anything in front of him.
;; Depth, occlusion and lighting are baked in.  All windows share one
;; clock and one decoded PNG, even while dragging a divider.

;;; Code:

(require 'ghost-sprite)

(defconst ghost-scene--directory
  (file-name-directory (or load-file-name buffer-file-name)))

(cl-defstruct (ghost-scene (:include ghost-sprite-sheet))
  offsets)

(defun ghost-scene-open ()
  "Open the bundled room, or return nil to keep the portrait layout."
  (let ((png (expand-file-name "ghost-scene.png" ghost-scene--directory))
	(json (expand-file-name "ghost-scene.json" ghost-scene--directory)))
    (when (and (image-type-available-p 'png) (file-readable-p png) (file-readable-p json))
      (condition-case err
	  (let* ((data (with-temp-buffer
			 (insert-file-contents json)
			 (json-parse-buffer :object-type 'alist)))
		 (offsets (alist-get 'offsets data))
		 (image (create-image png 'png nil :scale 1 :ascent 'center))
		 (size (image-size image t)))
	    (unless (and (vectorp offsets)
			 (seq-every-p (lambda (x) (and (integerp x) (<= 0 x 1152))) offsets)
			 (= (car size) 1280)
			 (>= (cdr size) (* 96 (+ 2 (ceiling (length offsets) 10)))))
	      (error "Unexpected room size"))
	    (make-ghost-scene
	     :image image :offsets offsets
	     :states (ghost-sprite--states (alist-get 'states data) (length offsets))
	     :next (mapcar (pcase-lambda (`(,state . ,choices))
			     (unless (and (vectorp choices) (> (length choices) 0))
			       (error "Missing destination for %s" state))
			     (cons state (vconcat (mapcar #'intern choices))))
			   (alist-get 'next data))))
	(error (message "Ghost: ignoring scene (%s)" (error-message-string err))
	       nil)))))

(defun ghost-scene-step (scene state)
  "Cut to STATE immediately.  Walk only when left alone."
  (ghost-sprite-step scene
		     (pcase state
		       ('working 'writing)
		       ('idle (pcase (ghost-sprite-sheet-state scene)
				('thinking 'board)
				('writing 'desk)
				(_ 'idle)))
		       (_ state))))

(defun ghost-scene-row (scene pixels)
  "Crop SCENE to PIXELS without advancing the animation."
  (let* ((image (ghost-sprite-sheet-image scene))
	 (tile (ghost-sprite-sheet-tile scene))
	 (x (aref (ghost-scene-offsets scene) tile))
	 (room (if (eq (ghost-sprite-sheet-state scene) 'done) 96 0))
	 (width (min 1280 pixels))
	 ;; The entire walk fits the middle 256 px.  For smaller
	 ;; openings, keep at least 32 px either side of his face.
	 (margin (min 32 (/ width 2)))
	 (focus (+ x 64))
	 (left (max (- (+ focus margin) width)
		    (min (- focus margin) (/ (- 1280 width) 2))))
	 (right (+ left width))
	 (start (max x left))
	 (end (min (+ x 128) right)))
    (cl-flet ((slice (u v w)
		(when (> w 0)
		  (propertize " " 'display `((slice ,u ,v ,w 96) ,image)))))
      (concat (when (> (- pixels width) 1)
		(propertize " " 'display `(space :width (,(/ (- pixels width) 2)))))
	      (slice left room (- start left))
	      (slice (+ (* 128 (% tile 10)) (- start x))
		     (* 96 (+ 2 (/ tile 10))) (- end start))
	      (slice end room (- right end))))))

(provide 'ghost-scene)
;;; ghost-scene.el ends here
