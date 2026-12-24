;;; ghost-appearance.el --- Pair a Ghost character with a room -*- lexical-binding: t; -*-

;;; Code:

(require 'ghost-scene)
(require 'xdg)
(require 'json)

(defvar ghost-appearance--cache (expand-file-name "ghost/scenes/" (xdg-cache-home)))
(defvar ghost-appearance--pending nil)

(defun ghost-appearance--scenes (agent)
  "Return the room library in AGENT's Ghost home."
  (expand-file-name "../../scenes/" (file-name-as-directory agent)))

(defun ghost-appearance--scene (agent name)
  "Return the directory of a complete scene NAME, or nil."
  (when (and (stringp name) (string-match-p "\\`[a-zA-Z0-9_-]+\\'" name))
    (let ((room (expand-file-name (concat name "/") (ghost-appearance--scenes agent))))
      (and (file-readable-p (concat room "scene.json"))
           (file-readable-p (concat room "layers.png"))
           room))))

(defun ghost-appearance-read-scene (agent prompt)
  "Read a scene from AGENT's home with PROMPT."
  (let* ((dir (ghost-appearance--scenes agent))
         (names (and (file-directory-p dir)
                     (seq-filter (lambda (name) (ghost-appearance--scene agent name))
                                 (directory-files dir)))))
    (unless names (user-error "No scenes found in %s" dir))
    (completing-read prompt names nil t)))

(defun ghost-appearance--config (agent)
  (let ((file (expand-file-name "character/config.json" agent)))
    (with-temp-buffer
      (insert-file-contents file)
      (let ((config (json-parse-buffer)))
        (unless (hash-table-p config) (user-error "Expected an object in %s" file))
        config))))

(defun ghost-appearance-select (agent name preview)
  "Check NAME for AGENT.  Unless PREVIEW, save it as the default scene."
  (unless (ghost-appearance--scene agent name)
    (user-error "Unknown or incomplete scene %s" name))
  (let* ((dir (expand-file-name "character/" agent))
         (file (concat dir "config.json")))
    (unless (and (file-readable-p (concat dir "body.png"))
                 (file-readable-p (concat dir "body.json")))
      (user-error "No character artwork in %s" dir))
    (let ((config (ghost-appearance--config agent)))
      (unless (or preview (equal name (gethash "scene" config)))
        ;; Preserve all other fields and replace the file atomically.
        (puthash "scene" name config)
        (let ((tmp (make-nearby-temp-file file))
              (coding-system-for-write 'utf-8-unix))
          (unwind-protect
              (progn
                (with-temp-file tmp
                  (insert (json-serialize config))
                  (json-pretty-print-buffer)
                  (goto-char (point-max))
                  (insert "\n"))
                (set-file-modes tmp (file-modes file))
                (rename-file tmp file t))
            (when (file-exists-p tmp) (delete-file tmp))))))))

(defun ghost-appearance--key (compiler character room)
  "Hash the same ordered files as the scene compiler."
  (with-temp-buffer
    (set-buffer-multibyte nil)
    (dolist (file (list compiler (concat character "body.json")
                        (concat character "body.png") (concat character "config.json")
                        (concat room "scene.json") (concat room "layers.png")))
      (goto-char (point-max))
      (insert-file-contents-literally file))
    (secure-hash 'sha256 (current-buffer))))

(defun ghost-appearance--compile (compiler character room dir key refresh)
  "Build a missing pair outside redisplay, then call REFRESH."
  ;; One active conversation. A switch to another agent using the same
  ;; pair should refresh the most recent selection when this build ends.
  (if-let* ((existing (assoc key ghost-appearance--pending)))
      (setcdr existing refresh)
    (when (and (executable-find "node") (executable-find "magick"))
      (let ((default-directory ghost-scene--directory))
	(make-process
	 :name "ghost-appearance" :noquery t :connection-type 'pipe
	 :command (list "node" compiler character room dir key)
	 :sentinel
	 (lambda (process _event)
           (when (memq (process-status process) '(exit signal))
             (let ((callback (alist-get key ghost-appearance--pending nil t #'equal)))
               (setf (alist-get key ghost-appearance--pending nil t #'equal) nil)
               (if (zerop (process-exit-status process))
		   (when callback (funcall callback))
		 (message "Ghost: could not build scene in %s, keeping portrait" dir))))))
	(push (cons key refresh) ghost-appearance--pending)))))

(defun ghost-appearance--room (character room refresh)
  (condition-case err
      (let* ((compiler (expand-file-name "ghost-appearance.mjs" ghost-scene--directory))
             (key (ghost-appearance--key compiler character room))
             (dir (expand-file-name key ghost-appearance--cache)))
        (or (ghost-scene-open dir key)
            (progn
              (ghost-appearance--compile compiler character room dir key refresh)
              nil)))
    (error (message "Ghost: ignoring scene (%s)" (error-message-string err)) nil)))

(defun ghost-appearance-open (agent pixels scene refresh &optional preview)
  "Load AGENT's own character, optionally in its configured SCENE.
PREVIEW overrides the scene ID for this display only.  Keep the portrait
at PIXELS while compiling a new pairing, then call REFRESH."
  (let ((actor (expand-file-name "character/" agent)))
    (or (and scene (file-readable-p (concat actor "config.json"))
             (condition-case err
                 (when-let* ((id (or preview (gethash "scene" (ghost-appearance--config agent))))
                             (room (ghost-appearance--scene agent id)))
                   (ghost-appearance--room actor room refresh))
               (error (message "Ghost: ignoring scene (%s)" (error-message-string err)) nil)))
        (ghost-sprite-open actor pixels t)
        (ghost-sprite-open agent pixels))))

(provide 'ghost-appearance)
;;; ghost-appearance.el ends here
