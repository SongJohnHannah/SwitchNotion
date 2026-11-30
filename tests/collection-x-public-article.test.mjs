import test from 'node:test';
import assert from 'node:assert/strict';
import parser from '../src/web-parser.cjs';
import model from '../src/collection/model.cjs';

const url = 'https://x.com/example/status/123456';
const image = (id, name, extension = '?format=webp&name=medium') =>
  `<a href="/example/article/123456/media/${id}"><img src="https://pbs.twimg.com/media/${name}${extension}"></a>`;
const html = `<body><main><p>Preview</p><template id="B:0"></template></main>
  <div hidden id="S:0"><article><img src="https://pbs.twimg.com/profile_images/avatar.jpg"><div>
    ${image(1, 'cover')}<h1>Article title</h1><p>Open <strong>the full text</strong>.</p>
    <h3>Fourth section</h3><figure>${image(2, 'first', '.jpg')}</figure>
    <h3>Fifth section</h3><figure>${image(3, 'second', '.jpg')}</figure>
    <h3>Last section</h3><ol><li>Last step</li></ol>
    <div hidden>${image(4, 'hidden')}</div>
  </div></article></div><script>$RC("B:0", "S:0")</script></body>`;
const read = (text, requested = url) => parser.parseDocument(Buffer.from(text), 'text/html; charset=UTF-8', { xArticleUrl: requested });

test('quick collection preserves the order of streamed X text and original pictures', async () => {
  const document = model.normalizeDocument(await read(html));
  assert.equal(document.title, 'Article title');
  assert.equal(document.incomplete, false);
  assert.deepEqual(document.nodes.map(node => node.text || new URL(node.url).pathname), [
    '/media/cover', 'Open the full text.', 'Fourth section', '/media/first.jpg', 'Fifth section', '/media/second.jpg', 'Last section', 'Last step'
  ]);
  const images = document.nodes.filter(node => node.kind === 'image');
  assert.ok(images.every(node => new URL(node.url).searchParams.get('name') === 'orig' && node.platform === 'x-public' && node.direct));
  assert.equal(new URL(images[0].url).searchParams.get('format'), 'jpg');
  assert.ok(document.nodes[1].spans.some(span => span.bold && span.text === 'the full text'));
  assert.equal(document.nodes.at(-1).ordered, true);
});

test('unmatched hidden markup and unsupported media fall back to the collection browser', async () => {
  assert.equal(await read(html.replace('id="B:0"', 'id="B:1"')), null);
  assert.equal(await read(html, url.replace('/123456', '/999')), null);
  assert.equal(await read(html.replace(image(2, 'first', '.jpg'), '<a href="/example/article/123456/media/2"><video></video></a>')), null);
});
