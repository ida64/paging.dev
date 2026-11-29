import fs from 'node:fs';
import path from 'node:path';
import { unified } from '@astrojs/markdown-remark';
import sitemap from '@astrojs/sitemap';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'astro/config';
import icon from 'astro-icon';
import robotsTxt from 'astro-robots-txt';
import rehypeAutolinkHeadings from 'rehype-autolink-headings';
import rehypeKatex from 'rehype-katex';
import rehypeSlug from 'rehype-slug';
import remarkDirective from 'remark-directive';
import remarkMath from 'remark-math';
import { configureDefaultLocale, t } from './src/i18n/index.ts';
import { parseSiteYaml } from './src/lib/config/site.ts';
import { codeFrameTransformer } from './src/lib/markdown/code-frame.ts';
import { codeMetaTransformer } from './src/lib/markdown/code-meta.ts';
import { rehypeShokaAttrs } from './src/lib/markdown/rehype-attrs.ts';
import { rehypeImagePlaceholder } from './src/lib/markdown/rehype-image-placeholder.ts';
import { remarkIns, remarkMark } from './src/lib/markdown/remark-effects.ts';
import { remarkEmojiImage } from './src/lib/markdown/remark-emoji-image.ts';
import { remarkLinkEmbed } from './src/lib/markdown/remark-link-embed.ts';
import { remarkShokaPreprocess } from './src/lib/markdown/remark-preprocess.ts';
import { remarkShokaRuby } from './src/lib/markdown/remark-ruby.ts';
import { remarkShokaSpoiler } from './src/lib/markdown/remark-spoiler.ts';

// astro.config は Vite プラグインが有効化される前に読み込まれるため、
// site.yaml は Node の fs で直接読む(パースは src/lib/config と共有)。
// 環境変数 SITE_URL があれば site.url より優先する (デプロイ先ごとに URL を変えるため)。
// src 側は Astro が配る import.meta.env.SITE (= 下の defineConfig の site) で同じ値を受け取る。
function loadSiteConfig() {
  const configPath = path.join(process.cwd(), 'config', 'site.yaml');
  return parseSiteYaml(fs.readFileSync(configPath, 'utf8'), { siteUrl: process.env.SITE_URL });
}

const siteConfig = loadSiteConfig();
// i18n の既定ロケールを site.yaml の値へ反映する (t() が追従する)
configureDefaultLocale(siteConfig.i18n.defaultLocale);
const content = siteConfig.content;

// remark プラグイン — 順序が重要:
// 1. remarkShokaPreprocess は必ず先頭 (原文を再パースして GFM 衝突を解消)
// 2. 数式は spoiler/ruby/効果より先に走らせる — $...$ が math ノードへ
//    変換済みなので、それらのテキスト走査プラグインの対象外になる。
// 3. スポイザー → ルビ → 効果 の順でテキストノードを走査
const remarkPlugins = [];
// remarkDirective — :emoji[...] 等の textDirective をパースするため、
// 他のプラグインより先に登録する (リパース側にも remark-preprocess.ts で入れている)。
remarkPlugins.push(remarkDirective);
// ガードに math が含まれないのは、math は再パース側のオプションにすぎず、
// プラグインが走らないときの数式は先頭の remarkMath + rehype-katex が担当するため。
if (content.enableShokaContainers || content.enableShokaHexoTags || content.enableShokaEffects) {
  remarkPlugins.push([
    remarkShokaPreprocess,
    {
      containers: content.enableShokaContainers,
      hexoTags: content.enableShokaHexoTags,
      superSub: content.enableShokaEffects,
      math: content.enableMath,
    },
  ]);
}
if (content.enableMath) remarkPlugins.push(remarkMath);
if (content.enableShokaSpoiler) remarkPlugins.push(remarkShokaSpoiler);
if (content.enableShokaRuby) remarkPlugins.push(remarkShokaRuby);
if (content.enableShokaEffects) remarkPlugins.push(remarkIns, remarkMark);
// リンク埋め込み — テキスト変換系プラグインの後に走らせ、段落構造が確定してから
// 独行リンクを検出する。一般リンクは OG メタデータを、ツイートは fxtwitter API を
// ビルド時に取得する (syndication API は CORS でブラウザから呼べないため)。
remarkPlugins.push([
  remarkLinkEmbed,
  {
    enableLinkEmbed: content.enableLinkEmbed,
    enableTweetEmbed: content.enableTweetEmbed,
    enableYouTubeEmbed: content.enableYouTubeEmbed,
    enableOGPreview: content.enableOGPreview,
    previewCacheTime: content.previewCacheTime,
  },
]);
// インライン絵文字 :emoji[url] — 他のテキスト変換後に走らせる
remarkPlugins.push(remarkEmojiImage);

// rehype プラグイン — 見出しアンカー → 属性構文 → 画像 figure 化 → KaTeX
// (remark / shiki transformers と同じく、登録順にコメントを添えるため push で組み立てる)
const rehypePlugins = [];
// slug を先に確定させてから、見出しへアンカーリンクを追記する
rehypePlugins.push(rehypeSlug);
rehypePlugins.push([
  rehypeAutolinkHeadings,
  {
    behavior: 'append',
    properties: {
      className: ['anchor-link'],
      ariaLabel: t('post.headingLink'),
    },
  },
]);
if (content.enableShokaAttrs) rehypePlugins.push(rehypeShokaAttrs);
// 画像の figure 化 — attrs 後 (data-* 等が確定した後)、KaTeX 前
rehypePlugins.push(rehypeImagePlaceholder);
if (content.enableMath) rehypePlugins.push(rehypeKatex);

// Shiki transformers — meta が data-title 等を付け、wrapper がそれを使って
// ツールバーを組み立てるため、meta を先に登録する。
const shikiTransformers = [];
if (content.enableCodeMeta) shikiTransformers.push(codeMetaTransformer());
if (content.enhanceCodeBlock) {
  shikiTransformers.push(
    codeFrameTransformer({
      copy: content.enableCodeCopy,
      fullscreen: content.enableCodeFullscreen,
    }),
  );
}

// src/content/blog を symlink で外部のディレクトリにつなぐと、dev サーバーで本文の編集が反映されない。
// deferRender の本文モジュールを Vite は symlink を解決した実パスで扱うが、監視はプロジェクト内の
// パスにしか張られず、モジュールが作り直されないため。実パス側も監視に加える。
function watchSymlinkedContent(dir) {
  return {
    name: 'hishaku:watch-symlinked-content',
    apply: 'serve',
    configureServer(server) {
      const linkedPath = path.resolve(dir);
      if (!fs.existsSync(linkedPath)) return;
      const realPath = fs.realpathSync(linkedPath);
      if (realPath !== linkedPath) server.watcher.add(realPath);
    },
  };
}

export default defineConfig({
  site: siteConfig.site.url,
  integrations: [sitemap(), icon(), robotsTxt(siteConfig.seo?.robots ?? {})],
  // アダプタ無しの静的ビルドのため、ビルド時レンダリングは素の Node で走る。
  // (adapter 付きだと既定の 'workerd' でプリレンダリングされ、ビルド中の
  //  .cache/*.json (類似記事・LQIP・OGキャッシュ) を読めず関連記事が消える — ec52d97)
  prefetch: {
    prefetchAll: true,
    defaultStrategy: 'hover',
  },
  markdown: {
    processor: unified({
      gfm: true,
      remarkPlugins,
      rehypePlugins,
    }),
    syntaxHighlight: {
      type: 'shiki',
      // ```mermaid blocks are rendered client-side by src/scripts/mermaid.ts
      excludeLangs: ['mermaid'],
    },
    shikiConfig: {
      transformers: shikiTransformers,
    },
  },
  vite: {
    plugins: [tailwindcss(), watchSymlinkedContent('src/content/blog')],
    // re2 は pnpm-workspace.yaml の allowBuilds でビルドを止めている (url-regex-safe が
    // try/catch で読み、失敗時は RegExp にフォールバックするため)。dev の依存最適化は
    // 静的解析なのでそのフォールバックが効かず re2.node の不在で失敗するため対象外にする。
    optimizeDeps: {
      exclude: ['re2', 'url-regex-safe'],
    },
  },
});
