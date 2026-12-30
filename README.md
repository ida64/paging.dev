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

Diagrams: fenced ` ```mermaid ` blocks render as [Mermaid](https://mermaid.js.org) charts in the browser. The library is loaded from jsDelivr, only on pages that contain one.

## Layout

- `hugo.toml`: title, author, URL, output settings.
- `layouts/`: templates.
- `assets/css/style.css`: all styling.
- `static/`: files served as is, including `CNAME` and the post samples.

## Deploy

Pushing to `main` runs `.github/workflows/deploy.yml`, which builds with Hugo and publishes `public/` to GitHub Pages. The repo's Pages source must be set to **GitHub Actions** (Settings → Pages → Build and deployment).
