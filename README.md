# OpenFig — Free `.fig` Design Studio

A zero-dependency, offline-first vector design editor and `.fig` / `.json` / `.svg` workspace running directly on Node.js v24 and standard browser APIs (HTML5 Canvas 2D, Web Compression Streams, ES Modules).

## Quick Start

```bash
npm start
# or
node server.mjs
```

Open [http://127.0.0.1:4173](http://127.0.0.1:4173) in your browser. Set `PORT=<number>`, `HOST=<addr>`, or `DATA_DIR=<path>` to customize binding and storage.

Run the full test suite:

```bash
node --test tests/*.test.js
```

## Deploy to Google Cloud Run

The repository includes a Node.js 24 `Dockerfile` and automatic Cloud Run support (`K_SERVICE` binds `0.0.0.0:$PORT`, stores temporary files under `/tmp/openfig-data`, and enforces strict same-origin `*.run.app` CSRF checks).

```bash
gcloud run deploy openfig \
  --source=. \
  --project="<YOUR_PROJECT_ID>" \
  --region="us-central1" \
  --no-allow-unauthenticated \
  --max-instances=1 \
  --quiet
```

- **Authentication**: Keep `--no-allow-unauthenticated` (or enable `--iap`) for private access, since OpenFig does not include built-in user login. Use `--no-invoker-iam-check` only if you intentionally want a public URL anyone can access.
- **Persistence**: Cloud Run's `/tmp` filesystem is ephemeral across cold starts (and requires `--max-instances=1` so requests do not split across separate `/tmp` directories). Browser `localStorage` (~5–10 MB per origin) keeps each device's files visible on Home and automatically restores them to the server when opened or edited, or set `DATA_DIR` to a mounted Cloud Storage volume (`--add-volume` / `--add-volume-mount`) for durable server storage.
- **Custom domains**: Set `ALLOWED_HOSTS=your-domain.example.com` when mapping a custom domain.

## Features

- **Workspace Home**: Browse, search, rename, duplicate, delete, and live-preview files, start from rich templates (**Mobile App UI**, **Analytics Dashboard**, **Design System**), or drag-and-drop `.fig`, `.json`, and `.svg` files.
- **Infinite Canvas Editor**: HiDPI pan/zoom viewport, pixel grid, pixel rulers with selection highlights, smart alignment snap guides with distance badges, frames with `clipsContent` and Auto Layout (`HORIZONTAL`/`VERTICAL` + alignment), groups, rectangles (per-corner radius), ellipses, lines, arrows, polygons, stars, bezier vector paths, inline rich text editing, and image layers.
- **Inspector & Styles**: Align/distribute toolbar, numeric & scrubbable geometry inputs, constraints & Auto Layout controls, multi-fill solid/linear/radial gradient editor with interactive HSV/hex/alpha color picker and fill opacity, strokes (`CENTER`/`INSIDE`/`OUTSIDE` + dash), effects (`DROP_SHADOW`, `INNER_SHADOW`, `LAYER_BLUR`, `BACKGROUND_BLUR`), typography controls, export panel (PNG 1x/2x/3x, SVG, JSON, `.fig`), and live CSS Inspect tab.
- **Offline-Resilient Persistence**: Serialized per-file persistence with revision conflict checks to `data/files/`, plus dirty-tracked `localStorage` fallback and reconnect sync.

## Keyboard Shortcuts

| Action | Shortcut |
| --- | --- |
| Move / Scale | `V` / `K` |
| Frame / Rectangle / Ellipse | `F` / `R` / `O` |
| Line / Arrow | `L` / `Shift+L` |
| Pen / Text / Hand / Comment | `P` / `T` / `H` / `C` |
| Pan Canvas | `Space + Drag` or Middle Mouse |
| Zoom In / Out | `Ctrl/Cmd + =` / `Ctrl/Cmd + -` or `Ctrl/Cmd + Wheel` |
| Zoom 100% / Fit / Selection | `Shift+0` / `Shift+1` / `Shift+2` |
| Undo / Redo | `Ctrl/Cmd+Z` / `Ctrl/Cmd+Shift+Z` |
| Copy / Paste / Duplicate | `Ctrl/Cmd+C` / `Ctrl/Cmd+V` / `Ctrl/Cmd+D` |
| Group / Ungroup | `Ctrl/Cmd+G` / `Ctrl/Cmd+Shift+G` |
| Bring Forward / Send Backward | `]` / `[` |
| Nudge 1px / 10px | Arrow keys / `Shift + Arrow` |
| Edit Selected Text | `Enter` |
| Toggle Shortcuts Modal | `?` |

## `.fig` Import & Export Notes

- **`.fig` Import**: Parses `.fig` ZIP archives (`canvas.fig` Kiwi binary schema + message decoder, `meta.json`, `images/*`, and validated `figclone.json` sidecars), raw `fig-kiwi` binaries, Figma REST/native `.json`, and standalone `.svg` documents. Corrupt or unreadable binaries fail cleanly with descriptive errors.
- **`.fig` Export**: Exports valid `.fig` archives containing `meta.json`, `canvas.fig` (`fig-kiwi`), `figclone.json` for lossless round-tripping, and `thumbnail.png`, alongside standalone `.svg`, `.json`, and `@1x`/`@2x`/`@3x` `.png` exports.
