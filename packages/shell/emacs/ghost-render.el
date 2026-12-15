;;; ghost-render.el -*- lexical-binding: t; -*-

(require 'cl-lib)
(require 'shr)
(require 'subr-x)

(defvar ghost-root)
(defvar ghost-window-side)
(defvar ghost-window-size)
(defvar ghost-render-markdown)

;;;; Markdown

;; The CLI turns an answer's Markdown into HTML, with micromark; shr draws it,
;; laying tables out in pixels, as wide as the window.  An answer being
;; written shows as it comes, and `ghost-copy-answer' copies the Markdown.

;; New in Emacs 30.
(defvar shr-fill-text)

(defvar warning-minimum-level)

(defun ghost--html-p ()
  "Non-nil when answers are drawn from their HTML."
  (and ghost-render-markdown (libxml-available-p)))

(defun ghost--shr (html)
  "HTML drawn by shr as wide as this buffer's window, trimmed of blank lines."
  (let ((width (ghost--shr-width)))
    ;; shr lays each table cell out in the selected window; putting the
    ;; windows back moves point in a buffer another window shows, as
    ;; `*ghost*', to that window's point, away from where the answer goes.
    (save-excursion
      (with-temp-buffer
        (insert html)
        (let ((dom (libxml-parse-html-region (point-min) (point-max)))
              ;; In the default font, as the asks and labels are, not shr's
              ;; variable-pitch one; tables still line up, at `:align-to'.
              (shr-use-fonts nil)
              ;; Tables and rules are laid out to this; shr would take the
              ;; selected window's width, which is not the sidebar's.
              (shr-width width)
              ;; Unfilled, for `visual-line-mode' to wrap at any width.
              (shr-fill-text nil)
              ;; An image as its alt text: shr would fetch it into this buffer,
              ;; gone by the time it arrives.
              (shr-inhibit-images t)
              (shr-external-rendering-functions
               (append '((pre . ghost--shr-pre) (table . ghost--shr-table))
                       shr-external-rendering-functions)))
          (erase-buffer)
          (shr-insert-document dom))
        (string-trim (buffer-string) "\n+" "\n+")))))

(defun ghost--shr-width ()
  "The columns shr draws in: the body of this buffer's window, less the margin.
A hidden `*ghost*' takes the width its side window will have, so what is
drawn meanwhile fits it; another hidden buffer takes the selected window's."
  (let ((window (get-buffer-window nil t)))
    (- (cond (window (window-body-width window))
             ((not (equal (buffer-name) "*ghost*")) (window-body-width))
             ((eq ghost-window-side 'bottom) (frame-width))
             ((integerp ghost-window-size) ghost-window-size)
             (t (round (* ghost-window-size (frame-width)))))
       2)))

(defun ghost--shr-table (dom)
  "Draw the table DOM with its cells filled to their columns.
A cell left to `visual-line-mode' wraps at the window's edge, which
breaks the table's lines up."
  (let ((shr-fill-text t)) (shr-tag-table dom)))

(defun ghost--shr-pre (dom)
  "Draw the code block DOM in the faces of its language, else as shr does."
  (let* ((code (dom-child-by-tag dom 'code))
         (class (dom-attr code 'class))
         (mode (and class
                    (string-match "language-\\([^ ]+\\)" class)
                    (ghost--lang-mode (match-string 1 class)))))
    (if (not mode)
        (shr-tag-pre dom)
      ;; micromark escapes the code, so it is all text.
      (let ((text (string-join (seq-filter #'stringp (dom-children code)))))
        (shr-ensure-newline)
        (insert (ghost--fontify (string-trim-right text "\n+") mode))
        (shr-ensure-newline)))))

(defun ghost--lang-mode (lang)
  "The major mode for code in LANG, as a fence names it; nil when there is none.
Only a mode `auto-mode-alist' names, by its name or by LANG as a file
extension: the fence comes from the model, and a function named for it,
such as `global-auto-revert-mode', may change Emacs."
  (let* ((modes (mapcar (lambda (entry) (ghost--auto-mode (cdr entry)))
                        auto-mode-alist))
         (named (intern-soft (concat (downcase lang) "-mode"))))
    (if (and named (memq named modes))
        named
      (ghost--auto-mode (assoc-default (concat "x." lang) auto-mode-alist
                                       #'string-match-p)))))

(defun ghost--auto-mode (spec)
  "The mode of SPEC, an `auto-mode-alist' entry's FUNCTION or (FUNCTION FLAG)."
  (if (consp spec) (car spec) spec))

(defun ghost--fontify (code mode)
  "CODE with the faces MODE gives it."
  (with-temp-buffer
    (insert code)
    ;; A mode may talk as it starts, as python-mode guessing its indent,
    ;; and a tree-sitter mode without its grammar warns and draws nothing.
    (let ((warning-minimum-level :emergency)
          (inhibit-message t)
          (message-log-max nil))
      (ignore-errors
        (delay-mode-hooks (funcall mode))
        (font-lock-ensure)))
    ;; Only the faces: a mode leaves other properties, which mean nothing
    ;; out of its buffer.
    (let ((text (buffer-substring-no-properties (point-min) (point-max)))
          (pos (point-min)))
      (while (< pos (point-max))
        (let ((next (next-single-property-change pos 'face nil (point-max))))
          (when-let* ((face (get-text-property pos 'face)))
            (put-text-property (1- pos) (1- next) 'face face text))
          (setq pos next)))
      text)))

;;;; Buttons

(define-button-type 'ghost-file
  'action (lambda (button)
            (ghost--open-file (button-get button 'ghost-file)
                              (button-get button 'ghost-line)))
  'help-echo "Open this file")

(defconst ghost--path-regexp
  (concat "\\(?:^\\|[[:space:]`'\"(\\[]\\)"
          "\\(\\(?:~/files\\)?/[^][[:space:]`'\"()<>,;]+\\)")
  "A Volume path or a path under ~/files, in group 1.")

(defun ghost--buttonize (start end)
  "Make buttons of the paths that exist from START to END."
  (save-excursion
    (goto-char start)
    (while (re-search-forward ghost--path-regexp end t)
      (let* ((beg (match-beginning 1))
             (text (string-trim-right (match-string 1) "[.:!?]+"))
             (line (and (string-match ":\\([0-9]+\\)\\(?::[0-9]+\\)?\\'" text)
                        (string-to-number (match-string 1 text))))
             (path (if line (substring text 0 (match-beginning 0)) text))
             (file (ghost--real-path path)))
        (when (file-exists-p file)
          (make-text-button beg (+ beg (length text)) :type 'ghost-file
                            'ghost-file file 'ghost-line line))))))

(defun ghost--real-path (path)
  "The file on disk for PATH, a Volume path or a path under the home directory."
  (if (string-prefix-p "~/" path)
      (expand-file-name path)
    (expand-file-name (substring path 1) ghost-root)))

(defun ghost--open-file (file line)
  "Open FILE, at LINE when there is one, outside the side window."
  (find-file-other-window file)
  (when line
    (goto-char (point-min))
    (forward-line (1- line))))

(provide 'ghost-render)
