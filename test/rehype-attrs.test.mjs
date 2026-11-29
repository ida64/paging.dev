/**
 * rehypeShokaAttrs のリスト項目末尾の属性処理のテスト。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { rehypeShokaAttrs } from '../src/lib/markdown/rehype-attrs.ts';

/** `<ul><li>{text}</li></ul>` を変換し、li を返す */
function transformLi(text) {
  const li = {
    type: 'element',
    tagName: 'li',
    properties: {},
    children: [{ type: 'text', value: text }],
  };
  const tree = {
    type: 'root',
    children: [{ type: 'element', tagName: 'ul', properties: {}, children: [li] }],
  };
  rehypeShokaAttrs()(tree);
  return tree.children[0].children[0];
}

test('rehypeShokaAttrs: li 末尾の {.class} は li 自身へ付与', () => {
  const li = transformLi('項目 {.danger}');
  assert.equal(li.properties.class, 'danger');
  assert.deepEqual(li.children, [{ type: 'text', value: '項目' }]);
});

test('rehypeShokaAttrs: li 末尾のインライン [text]{.class} は span にし、li へ付与しない', () => {
  const li = transformLi('円覚寺 [時間足りず]{.label .danger}');
  assert.equal(li.properties.class, undefined);
  assert.equal(li.children[0].value, '円覚寺 ');
  assert.equal(li.children[1].tagName, 'span');
  assert.equal(li.children[1].properties.class, 'label danger');
  assert.deepEqual(li.children[1].children, [{ type: 'text', value: '時間足りず' }]);
});
