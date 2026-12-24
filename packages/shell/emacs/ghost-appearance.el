;;; ghost-appearance.el --- Pair a Ghost character with a room -*- lexical-binding: t; -*-

;;; Code:

(require 'ghost-scene)
(require 'xdg)

(defvar ghost-appearance--cache (expand-file-name "ghost/scenes/" (xdg-cache-home)))
(defvar ghost-appearance--pending nil)

(defun ghost-appearance--asset (home group id)
  "Find one complete asset directory under HOME, then the bundled library."
  (when (and (stringp id) (string-match-p "\\`[a-zA-Z0-9_-]+\\'" id))
    (let* ((path (concat group "/" id "/"))
           (local (expand-file-name path home)))
      (if (file-directory-p local) local
        (expand-file-name (concat "appearance/" path) ghost-scene--directory)))))

(defun ghost-appearance--key (compiler character room)
  "Hash the same ordered files as the scene compiler."
  (with-temp-buffer
    (set-buffer-multibyte nil)
    (dolist (file (list compiler (concat character "body.json")
                        (concat character "body.png") (concat character "personality.json")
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
        (or (ghost-scene-open nil key)
            (ghost-scene-open dir key)
            (progn
              (ghost-appearance--compile compiler character room dir key refresh)
              nil)))
    (error (message "Ghost: ignoring scene (%s)" (error-message-string err)) nil)))

(defun ghost-appearance-open (agent pixels scene refresh)
  "Load AGENT's selected character at PIXELS and optionally its SCENE.
Keep a usable portrait while a new pair compiles.  REFRESH reloads it."
  (let* ((dir (file-name-as-directory agent))
         (home (expand-file-name "../../" dir))
         (id (file-name-nondirectory (directory-file-name dir)))
         (local (expand-file-name "appearance.json" dir))
         (config (if (file-exists-p local) local
                   (expand-file-name (concat "appearance/agents/" id "/appearance.json")
                                     ghost-scene--directory))))
    (or (when (file-readable-p config)
          (condition-case err
              (let* ((data (with-temp-buffer
                             (insert-file-contents config)
                             (json-parse-buffer :object-type 'alist)))
                     (actor (ghost-appearance--asset home "characters" (alist-get 'character data)))
                     (room (and scene (ghost-appearance--asset home "scenes" (alist-get 'scene data)))))
                (when actor
                  (or (and room (ghost-appearance--room actor room refresh))
                      (ghost-sprite-open actor pixels t))))
            (error (message "Ghost: ignoring appearance (%s)" (error-message-string err)) nil)))
        (ghost-sprite-open dir pixels))))

(provide 'ghost-appearance)
;;; ghost-appearance.el ends here
