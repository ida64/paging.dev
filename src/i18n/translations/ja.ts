/**
 * 日本語 (ja) — UI 文字列 (既定ロケール辞書)
 *
 * テンプレートの UI に表示される日本語はすべてここに集約する。
 * キーの追加・削除はこの辞書が起点で、他のロケール (en.ts など) は
 * DefaultUIStrings で型付けしているため、訳し漏れは型エラーになる。
 */

/** 複数のキーが同一文言を使う場合はここから参照する (変更時に片方だけ取りこぼさない) */
const NO_POSTS = 'まだ記事がありません。';
const SEARCH_PLACEHOLDER = '記事を検索…';

export const uiStrings = {
  // ── 共通 ─────────────────────────────────────────────────────
  'common.search': '検索',
  'common.close': '閉じる',
  'common.themeToggle': 'テーマを切り替え',
  'common.breadcrumb': 'パンくず',
  'common.home': 'ホーム',
  'common.yearMonth': '{year}年{month}月',
  'common.postCount': '{count} 件',
  'common.noPosts': NO_POSTS,
  'common.lightboxAria': '画像を拡大表示',
  'common.noCategories': 'まだカテゴリがありません。',
  'common.noTags': 'まだタグがありません。',

  // ── サイドバー ───────────────────────────────────────────────
  'sidebar.leftPanel': 'サイドパネル (左)',
  'sidebar.rightPanel': 'サイドパネル (右)',
  'sidebar.recent': '最近の記事',
  'sidebar.archives': 'アーカイブ',
  'sidebar.categories': 'カテゴリ',
  'sidebar.categoriesAria': 'カテゴリ一覧',
  'sidebar.tags': 'タグ',
  'sidebar.tagsAria': 'タグ一覧',
  'sidebar.profile': 'プロフィール',
  'sidebar.calendar': 'カレンダー',
  'sidebar.similarPosts': '関連記事',

  // ── 記事一覧 (トップページ) ──────────────────────────────────
  'index.listAria': '記事一覧',
  'index.empty': NO_POSTS,
  'index.paginationAria': 'ページネーション',
  'index.prevPage': '← 前のページ',
  'index.nextPage': '次のページ →',

  // ── 記事 ────────────────────────────────────────────────────
  'post.updated': '更新 {date}',
  'post.charCount': '{count}文字',
  /** 語数で表示する言語 (reading.ts の WORD_COUNT_LANGUAGES) 用。ja では使われない */
  'post.wordCount': '{count}語',
  'post.readingTime': '約{minutes}分',
  'post.draftNotice': 'この記事は下書きです。',
  'post.contextNavAria': '前後の記事',
  'post.headingLink': 'このセクションへのリンク',
  'post.badgePin': 'ピン留め',
  'post.badgeDraft': '下書き',
  'post.shareAria': 'この記事をシェア',
  'post.shareTweet': 'ツイート',
  'post.shareCopyUrl': 'URL をコピー',
  'post.shareCopied': 'コピーしました',

  // ── カテゴリー ──────────────────────────────────────────────
  'category.title': 'カテゴリ',
  'category.empty': 'カテゴリ付きの記事がまだありません。',
  'category.listDescription': '{name} の記事一覧 ({count} 件)',

  // ── タグ ────────────────────────────────────────────────────
  'tag.title': 'タグ',
  'tag.total': '{count} 個',
  'tag.empty': 'タグ付きの記事がまだありません。',
  'tag.detailTitle': 'タグ: {name}',
  'tag.listDescription': 'タグ「{name}」の記事一覧 ({count} 件)',

  // ── アーカイブ ──────────────────────────────────────────────
  'archives.title': 'アーカイブ',
  'archives.year': '{year} 年',
  'archives.month': '{year} 年 {month} 月',

  // ── カレンダー ──────────────────────────────────────────────
  /** 曜日名のカンマ区切りリスト (SidebarRight が split(',') して使う。名中にカンマ不可) */
  'calendar.weekdays': '日,月,火,水,木,金,土',
  'calendar.dayPosts': '{count} 件の記事',

  // ── 検索 ────────────────────────────────────────────────────
  'search.label': 'サイト内検索',
  'search.placeholder': SEARCH_PLACEHOLDER,
  'search.sidebarPlaceholder': SEARCH_PLACEHOLDER,
  'search.noIndex': '検索インデックスが見つかりません。ビルド後のサイトで利用できます。',
  'search.noResults': '一致する記事がありません。',

  // ── このサイトについて ──────────────────────────────────────
  'about.title': 'このサイトについて',

  // ── 404 ─────────────────────────────────────────────────────
  'notFound.title': 'ページが見つかりません',
  'notFound.description': '404 Not Found',
  'notFound.message': 'お探しのページは見つかりませんでした。',
  'notFound.backHome': 'ホームへ戻る',

  // ── コードブロック ──────────────────────────────────────────
  'code.expand': '展開',
  'code.collapse': '折りたたみ',
  'code.fullscreen': '全画面',
  'code.copy': 'コピー',

  // ── 埋め込み ────────────────────────────────────────────────
  'embed.viewOnTwitter': 'Twitter で見る',

  // ── 画像比較 ({% compare %}) ────────────────────────────────
  'compare.before': '変更前',
  'compare.after': '変更後',
  'compare.slider': '比較位置',

  // ── 目次 ────────────────────────────────────────────────────
  'toc.title': '目次',

  // ── フローティングツールバー ────────────────────────────────
  'floating.backToTop': 'ページ上部へ移動',
  'floating.scrollToBottom': 'ページ下部へ移動',
  'floating.toggleToolbar': 'ツールバーを切り替え',
};
