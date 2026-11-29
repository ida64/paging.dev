# paging.dev

Write-ups, built with the [blog-hishaku](https://github.com/pithos-day/blog-hishaku) Astro theme (MIT) and deployed to GitHub Pages at https://paging.dev.

## Local

Requires Node ≥ 22.12 and pnpm (version pinned in `package.json`; `corepack enable` provides it).

```sh
pnpm install
pnpm dev       # http://localhost:4321, drafts visible
pnpm build     # production build into dist/ + Pagefind search index, drafts excluded
pnpm preview   # serve dist/
pnpm check     # type-check
```

## Writing a post

Add a Markdown file anywhere under `src/content/blog/`. Its path becomes the URL: `src/content/blog/reverse-engineering/sxos.md` → `/post/reverse-engineering/sxos/` (override with `link:`).

```yaml
---
title: Required
date: 2026-11-29
description: Optional, used for meta tags, RSS and the post list
tags: [reversing, windows]
categories: [Reverse Engineering]
updated: 2026-12-01   # optional
draft: true           # optional; hidden from production builds
---
```

Category names map to URL slugs through `categoryMap` in `config/site.yaml`. Other front matter (`subtitle`, `sticky`, `cover`, `keywords`, `math`) and the extra Markdown syntax (callouts, tabs, KaTeX, link cards) are described in the theme's sample posts upstream.

Diagrams: fenced ` ```mermaid ` blocks render as [Mermaid](https://mermaid.js.org) charts in the browser and follow the light/dark toggle (`src/scripts/mermaid.ts`). The library loads only on pages that contain one.

## Configuration

- `config/site.yaml`: title, author, URL, social links, analytics, Markdown feature switches.
- `src/styles/`: theme CSS.
- `public/CNAME`: custom domain.

## Deploy

Pushing to `main` runs `.github/workflows/deploy.yml`, which builds with pnpm and publishes `dist/` to GitHub Pages. The repo's Pages source must be set to **GitHub Actions** (Settings → Pages → Build and deployment).
