import { t } from '../../i18n';
import { getLqipGradient } from '../lqip';
import { escapeHtml, sanitizeCssColor } from './escape';

/** `{% links %}` タグ内の 1 件分 */
export interface FriendLinkData {
  site: string;
  url: string;
  owner?: string;
  desc?: string;
  image?: string;
  color?: string;
}

/** `{% media %}` タグ内の 1 件分 */
export interface MediaItem {
  name?: string;
  url?: string;
  title?: string;
  list?: string[];
}

/** フレンドリンクをカードグリッドの HTML にする */
export function renderFriendLinks(items: FriendLinkData[]): string {
  const cards = items
    .map((item) => {
      const safeColor = item.color ? sanitizeCssColor(item.color) : null;
      const style = safeColor ? ` style="border-color: ${escapeHtml(safeColor)}"` : '';
      const image = item.image
        ? `<img class="avatar" src="${escapeHtml(item.image)}" alt="${escapeHtml(item.site)}" loading="lazy" />`
        : '';
      const owner = item.owner ? `<div class="owner">${escapeHtml(item.owner)}</div>` : '';
      const desc = item.desc ? `<div class="desc">${escapeHtml(item.desc)}</div>` : '';
      return (
        `<a class="friend-link-card" href="${escapeHtml(item.url)}"` +
        ` target="_blank" rel="noopener noreferrer"${style}>` +
        `${image}<div class="info"><div class="name">${escapeHtml(item.site)}</div>${owner}${desc}</div></a>`
      );
    })
    .join('\n');
  return `<div class="friend-links-grid">\n${cards}\n</div>`;
}

/**
 * 音声タグをカード形式のリンク一覧にする。
 * (テンプレートは Meting API 連携を含まないため、演奏ではなく楽曲ページへの
 * リンクとして表示する。動画は素の `<video>` で再生できる。)
 */
export function renderAudioMedia(items: MediaItem[]): string {
  const blocks: string[] = [];
  for (const item of items) {
    if (item.list && Array.isArray(item.list) && item.list.length > 0) {
      const title = item.title ? `<div class="media-title">${escapeHtml(item.title)}</div>` : '';
      const links = item.list
        .map(
          (url) =>
            `<li><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(url)}</a></li>`,
        )
        .join('');
      blocks.push(`<div class="audio-card">${title}<ul class="media-list">${links}</ul></div>`);
    } else if (item.url) {
      const label = escapeHtml(item.name ?? item.url);
      blocks.push(
        `<div class="audio-card"><a href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer">${label}</a></div>`,
      );
    }
  }
  if (blocks.length === 0) return '';
  return `<div class="audio-media">\n${blocks.join('\n')}\n</div>`;
}

/** 動画を素の `<video>` 要素で表示する */
export function renderVideoMedia(items: MediaItem[]): string {
  const videos = items
    .filter((item): item is MediaItem & { url: string } => !!item.url)
    .map((item) => {
      const caption = item.name ? `<figcaption>${escapeHtml(item.name)}</figcaption>` : '';
      return (
        `<figure class="video-media">${caption}` +
        `<video controls preload="metadata" src="${escapeHtml(item.url)}"></video></figure>`
      );
    });
  if (videos.length === 0) return '';
  return videos.join('\n');
}

/** `{% compare %}` タグの中身 */
export interface ImageCompareData {
  before?: unknown;
  after?: unknown;
  beforeLabel?: unknown;
  afterLabel?: unknown;
  caption?: unknown;
  position?: unknown;
}

/** `position` に書けるキーワードと、バーの初期位置 (%) の対応 */
const COMPARE_POSITIONS: Record<string, number> = { left: 0, center: 50, right: 100 };
const DEFAULT_COMPARE_POSITION = COMPARE_POSITIONS.center;

/** `position` (left / center / right か 0〜100 の数値) をバーの初期位置 (%) にする */
function parseComparePosition(value: unknown): number {
  if (typeof value === 'number' && value >= 0 && value <= 100) return value;
  if (typeof value === 'string' && Object.hasOwn(COMPARE_POSITIONS, value)) {
    return COMPARE_POSITIONS[value];
  }
  return DEFAULT_COMPARE_POSITION;
}

/** 空でない文字列だけを返す (YAML で数値や配列を書かれた場合は無視する) */
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** 比較用の画像 1 枚分の img 要素 */
function compareImage(side: 'before' | 'after', src: string, alt: string): string {
  const gradient = getLqipGradient(src);
  const style = gradient ? ` style="background-image:${escapeHtml(gradient)}"` : '';
  return (
    `<img class="image-compare-img image-compare-${side}" src="${escapeHtml(src)}"` +
    ` alt="${escapeHtml(alt)}" loading="lazy" decoding="async"${style}>`
  );
}

/**
 * 同じサイズの画像 2 枚を、中央のバーを動かして比べる figure にする。
 * after を before の上に重ね、`--compare-pos` より左を clip-path で隠す。
 * 操作は透明な range 入力が受け持つ (キーボード・タッチにもそのまま対応する)。
 * before / after のどちらかが無ければ空文字を返す。
 */
export function renderImageCompare(data: ImageCompareData): string {
  const before = nonEmptyString(data.before);
  const after = nonEmptyString(data.after);
  if (!before || !after) return '';

  const beforeLabel = nonEmptyString(data.beforeLabel);
  const afterLabel = nonEmptyString(data.afterLabel);
  const caption = nonEmptyString(data.caption);
  const position = parseComparePosition(data.position);

  const label = (side: 'before' | 'after', text: string | undefined) =>
    text
      ? `<span class="image-compare-label image-compare-label-${side}">${escapeHtml(text)}</span>`
      : '';

  // 空行を挟むと Markdown の HTML ブロックが途切れるため、1 行にまとめて出力する
  return [
    `<figure class="image-compare" style="--compare-pos:${position}%">`,
    '<div class="image-compare-frame">',
    compareImage('before', before, beforeLabel ?? t('compare.before')),
    compareImage('after', after, afterLabel ?? t('compare.after')),
    label('before', beforeLabel),
    label('after', afterLabel),
    '<span class="image-compare-handle" aria-hidden="true"></span>',
    `<input class="image-compare-range" type="range" min="0" max="100" step="any" value="${position}"` +
      ` autocomplete="off" aria-label="${escapeHtml(t('compare.slider'))}">`,
    '</div>',
    caption ? `<figcaption class="image-compare-caption">${escapeHtml(caption)}</figcaption>` : '',
    '</figure>',
  ].join('');
}
