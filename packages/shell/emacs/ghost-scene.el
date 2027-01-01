;;; ghost-scene.el --- Animated rooms in the transcript -*- lexical-binding: t; -*-

;;; Commentary:

;; The first two rows of the sheet hold the room in daylight and dimmed
;; for speech.  Each remaining tile replaces only the 128 pixels around
;; the character, including any layers in front of the actor.
;; Depth, occlusion and lighting are baked in.  All windows share one
;; clock and one decoded PNG, even while dragging a divider.

;;; Code:

(require 'ghost-sprite)

(defconst ghost-scene--directory
  (file-name-directory (or load-file-name buffer-file-name)))

(cl-defstruct (ghost-scene (:include ghost-sprite-sheet))
  offsets activities resume)

(defun ghost-scene--bindings (data field states)
  "Resolve FIELD in DATA to validated clip names in STATES."
  (mapcar (pcase-lambda (`(,event . ,name))
            (unless (assq (intern name) states) (error "Unknown clip %s" name))
            (cons event (intern name)))
          (alist-get field data)))

(defun ghost-scene-open (directory key)
  "Open the room in DIRECTORY when its inputs match KEY, or return nil."
  (let ((png (expand-file-name "ghost-scene.png" directory))
	(json (expand-file-name "ghost-scene.json" directory)))
    (when (and (image-type-available-p 'png) (file-readable-p png) (file-readable-p json))
      (condition-case err
	  (let* ((data (with-temp-buffer
			 (insert-file-contents json)
			 (json-parse-buffer :object-type 'alist)))
		 (offsets (alist-get 'offsets data))
		 (states (ghost-sprite--states (alist-get 'states data) (length offsets)))
                 (image (and (equal key (alist-get 'key data))
                             (create-image png 'png nil :scale 1 :ascent 'center)))
		 (size (and image (image-size image t))))
            (when image
	      (unless (and (vectorp offsets)
			   (seq-every-p (lambda (x) (and (integerp x) (<= 0 x 1152))) offsets)
			   (= (car size) 1280)
			   (>= (cdr size) (* 96 (+ 2 (ceiling (length offsets) 10)))))
		(error "Unexpected room size"))
	      (make-ghost-scene
	       :image image :offsets offsets
	       :states states
	       :stays (mapcar (pcase-lambda (`(,state . ,range))
				(unless (and (assq state states) (vectorp range) (= (length range) 2)
					     (seq-every-p #'integerp range)
					     (<= 1000 (aref range 0) (aref range 1) 300000))
				  (error "Invalid idle stay for %s" state))
				(cons state range))
			      (alist-get 'stays data))
               :resume (ghost-scene--bindings data 'resume states)
               :activities (ghost-scene--bindings data 'activities states)
               :next (mapcar (pcase-lambda (`(,state . ,choices))
			       (unless (and (vectorp choices) (> (length choices) 0)
                                            (assq state states)
                                            (seq-every-p (lambda (name)
                                                           (and (not (equal name (symbol-name state)))
								(assq (intern name) states))) choices))
				 (error "Missing destination for %s" state))
			       (cons state (vconcat (mapcar #'intern choices))))
			     (alist-get 'next data)))))
	(error (message "Ghost: ignoring scene (%s)" (error-message-string err))
	       nil)))))

(defun ghost-scene-step (scene state)
  "Cut to STATE immediately.  Walk only when left alone."
  (ghost-sprite-step
   scene
   (if (eq state 'idle)
       (or (alist-get (ghost-sprite-sheet-state scene) (ghost-scene-resume scene)) 'idle)
     (or (alist-get state (ghost-scene-activities scene)) state))))

(defun ghost-scene-row (scene pixels)
  "Crop SCENE to PIXELS without advancing the animation."
  (let* ((image (ghost-sprite-sheet-image scene))
	 (tile (ghost-sprite-sheet-tile scene))
	 (x (aref (ghost-scene-offsets scene) tile))
	 (state (ghost-sprite-sheet-state scene))
         (room (if (or (eq state 'done) (string-prefix-p "talk." (symbol-name state))
                       (string-prefix-p "repeat-" (symbol-name state))) 96 0))
	 (width (min 1280 pixels))
	 ;; Keep the room centered until a walk reaches either edge,
	 ;; then follow with at least 32 px either side of the face.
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
