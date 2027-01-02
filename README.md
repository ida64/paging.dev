# paging.dev

Write-ups, built with [Hugo](https://gohugo.io) and deployed to GitHub Pages at https://paging.dev.

## Local

Requires Hugo 0.173.2 or newer.

```sh
hugo server -D     # http://localhost:1313, drafts visible
hugo --minify      # production build into public/, drafts excluded
```

## Writing a post

Add a Markdown file under `content/post/`. Its path becomes the URL: `content/post/reverse-engineering/sxos.md` → `/post/reverse-engineering/sxos/` (override with `url:`).

```yaml
---
title: Required
date: 2026-11-29
description: Used for meta tags, RSS and search
tags: [reversing, windows]
categories: [Reverse Engineering]
lastmod: 2026-12-01   # optional
draft: true           # optional; hidden from production builds
weight: 1             # optional; pins the post to the top
---
```

Start body headings at `#`; they are shifted down one level under the page title.

Diagrams: write a fenced ` ```d2 {alt="description"} ` block ([D2](https://d2lang.com)), then run `python3 scripts/render-d2.py` and commit the SVGs it writes to `assets/d2/`. The build fails if a block has no rendered SVG. Only this step needs the `d2` CLI (0.12.1); the site build doesn't.

Box classes, defined in `scripts/render-d2.py`: `start`, `end`, `cond` (diamond), `good`, `bad`, `decoy` (dashed). If a loop pulls a later step to the top, write its return arrow as `earlier <- later`.

## Layout

- `hugo.toml`: title, author, URL, output settings.
- `layouts/`: templates.
- `assets/css/style.css`: all styling. Text is set in Schibsted Grotesk, served from `static/fonts/`. Light by default; the header button switches to dark and the choice is saved in the browser.
- `static/`: files served as is, including `CNAME` and the post samples.

## Deploy

Pushing to `main` runs `.github/workflows/deploy.yml`, which builds with Hugo and publishes `public/` to GitHub Pages. The repo's Pages source must be set to **GitHub Actions** (Settings → Pages → Build and deployment).
