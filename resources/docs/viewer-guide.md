# AIDE File Viewer (`view_show`)

`view_show` opens or updates AIDE's floating viewer window for a project file
(rendered Markdown, images, HTML pages, or source/plain text) and returns at
once. Use it when the user should read or review something you wrote.

## Diff Snapshots and Comments

- Call `view_show` **once after finishing a set of edits** — not after every
  small edit. Each call becomes the baseline (`shown`) for the next diff.
- `base` controls what changes are marked against:
  - `shown` (default): changes since the previous `view_show` of this file.
  - `head`: changes since the last git commit.
  - `none`: no diff markers.
- The user can highlight fragments in the viewer, add comments and free text,
  and press **Send**. All comments arrive in your terminal session as one
  message with file line numbers.

## Partial Views (`range` and `anchor`)

- `range: { from?, to? }` shows only a slice of a large file (for example, one
  chapter or section):
  - `from`: a 1-based line number (inclusive), or a text marker (trimmed of
    leading/trailing whitespace; selects the **first line in the file
    containing** that substring, shown as the first line of the slice — for
    example, a Markdown heading or marker comment).
  - `to`: a 1-based last line number (inclusive, clamped to end of file), or a
    text marker (trimmed; searches **after the starting line** for the **first
    line containing** that substring, and ends immediately before it — **that
    matching line is not shown**).
  - Markers are re-resolved on every read, so text bounds follow your edits
    automatically as line numbers shift. Use distinctive marker text so the
    first substring match lands on the intended line.
- `anchor`: a heading text or 1-based line number to scroll to (defaults to the
  first change).

## Image Markup (`marks`)

Images support an interactive annotation layer (the image file itself is never
modified):

- `marks: true`: asks the user to mark the image up (`text`, `arrow`, `line`,
  `rect`, `ellipse`) and send the marks back.
- `marks: [...]`: draws your own marks first; the user can move, edit, or delete
  them and add more.
- Mark object schema (optional `id` on all types):
  - `{ "type": "text", "x": 100, "y": 50, "text": "Label", "size": 16 }` (`size` optional)
  - `{ "type": "arrow" | "line", "x1": 10, "y1": 20, "x2": 80, "y2": 60, "note": "..." }` (`note` optional)
  - `{ "type": "rect" | "ellipse", "x": 10, "y": 20, "w": 100, "h": 50, "note": "..." }` (`note` optional)
- Coordinates are in **image pixels** for raster images and **`viewBox` units**
  for SVG.
- When the user presses **Send**, marks come back with coordinates, the user's
  notes, the marks as JSON you can pass back, and (for raster images) a PNG with
  the marks drawn.
- Calling `view_show` again drops all existing marks.

## HTML Pages and Sandbox

- HTML pages run in a **sandbox** and can load local project files (CSS,
  scripts, images, audio, video).
- The user may keep the network off, so **prefer libraries bundled into the
  project** over external CDNs.
- The viewer automatically reloads the HTML page whenever a file it loaded
  changes, **except inside dot-prefixed folders** (`.aide`, `.git`, etc.), which
  are not watched by AIDE's file watcher. Put HTML pages to review outside dot
  folders.
- An HTML page can append text into the user's comments panel from its own UI
  controls using:

  ```js
  parent.postMessage({ aide: 'send', text: 'Your feedback text' }, '*')
  ```

  That text reaches you when the user presses **Send**.
- If you need a full browser context with a real `http://` origin, WebSockets,
  persistent `localStorage`/cookies, WebAudio autoplay, or microphone/media
  permissions (for example, a running local dev server), use `web_view` instead.
