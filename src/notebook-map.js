import { createHash } from 'node:crypto';

// Only this fixed program is executable. The provider's JSON travels as base64.
function viewer() {
  const el = tag => document.createElement(tag);
  const tree = document.querySelector('main');
  const root = JSON.parse(new TextDecoder().decode(Uint8Array.from(
    atob(tree.textContent), ch => ch.charCodeAt(0))));
  tree.textContent = '';
  function branch(node, depth) {
    const group = !!node.children?.length;
    const box = el(group ? 'details' : 'div');
    const label = el(group ? 'summary' : 'span');
    label.textContent = node.name;
    box.append(label);
    if (group) {
      box.open = depth < 2;
      for (const child of node.children) box.append(branch(child, depth + 1));
    }
    return box;
  }
  tree.append(branch(root, 0));
  tree.hidden = false;
  const toggle = open => {
    for (const group of tree.querySelectorAll('details')) group.open = open;
  };
  document.querySelector('#expand').onclick = () => toggle(true);
  document.querySelector('#fold').onclick = () => toggle(false);

  const message = document.querySelector('output');
  const save = document.querySelector('#save');
  const page = document.querySelector('#page');
  tree.addEventListener('toggle', () => { page.value = 1; message.textContent = ''; }, true);

  // Render from the visible tree, without turning external text into markup or loading any images.
  save.onclick = () => {
    const canvas = el('canvas');
    const ctx = canvas.getContext('2d');
    const font = '20px system-ui, sans-serif';
    ctx.font = font;
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    const rows = [];
    let maxDepth = 0;
    function draw(box, depth, rails) {
      maxDepth = Math.max(depth, maxDepth);
      let line = '', width = 0, first = true;
      const flush = () => {
        rows.push({ line, depth, first, rails });
        first = false;
        line = '';
        width = 0;
      };
      const text = box.firstChild.textContent.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
      for (const { segment } of segmenter.segment(text)) {
        if (segment === '\n') { flush(); continue; }
        const amount = ctx.measureText(segment).width;
        if (line && width + amount > 820) flush();
        line += segment;
        width += amount;
      }
      flush();
      if (!box.open) return;
      for (let i = 1; i < box.children.length; i++) {
        draw(box.children[i], depth + 1, [...rails, i < box.children.length - 1]);
      }
    }
    draw(tree.firstChild, 0, []);
    // Keep each PNG below browser canvas limits. Every wrapped line has a page.
    const count = Math.ceil(rows.length / 180);
    const index = Math.min(count, Math.max(1, Math.floor(Number(page.value)) || 1));
    page.value = index;
    const visible = rows.slice((index - 1) * 180, index * 180);
    canvas.width = maxDepth * 36 + 932;
    canvas.height = visible.length * 44 + 36;
    ctx.fillStyle = '#f4faf9';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.font = font;
    ctx.textBaseline = 'middle';
    visible.forEach(({ depth, line, first, rails }, i) => {
      const x = 22 + depth * 36, y = 40 + i * 44;
      ctx.fillStyle = '#73aea6';
      rails.forEach((more, level) => {
        const left = 40 + level * 36;
        if (more) ctx.fillRect(left, y - 22, 2, 44);
        if (first && level === depth - 1) {
          ctx.fillRect(left, y - 22, 2, 22);
          ctx.fillRect(left, y, 18, 2);
        }
      });
      const width = Math.min(850, ctx.measureText(line).width) + 32;
      ctx.fillStyle = depth ? '#d6eee9' : '#006556';
      ctx.fillRect(x, y - 20, width, 40);
      ctx.fillStyle = depth ? '#164652' : '#ffffff';
      ctx.fillText(line, x + 16, y, 850);
    });
    canvas.toBlob(blob => {
      if (!blob) { message.textContent = '图片生成失败，请收起部分分支再试。'; return; }
      const link = el('a');
      link.download = count === 1 ? 'mind-map.png' : 'mind-map-' + index + '.png';
      link.href = URL.createObjectURL(blob);
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
      message.textContent = '已导出第 ' + index + ' 页，共 ' + count + ' 页。';
      if (index < count) page.value = index + 1;
    }, 'image/png');
  };
}

export function mapPage(bytes) {
  const script = '(' + viewer.toString().replaceAll('\r\n', '\n') + ')()';
  const hash = createHash('sha256').update(script).digest('base64');
  return Buffer.from(`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>思维导图</title><style>
body{margin:0;background:#f4faf9;color:#164652;font:17px/1.6 system-ui}
header{position:sticky;top:0;z-index:1;background:#fff;padding:14px;box-shadow:0 2px 12px #14383212}
button{background:#006556;color:white;border:none;border-radius:8px;padding:9px;margin:3px;cursor:pointer}
input{width:5em;padding:5px}main{padding:20px;width:max-content}
details,div{position:relative;padding:6px 0 6px 42px}
details>details:before,details>div:before{content:'';position:absolute;left:18px;top:0;bottom:0;border-left:2px solid #73aea6}
details>details:last-child:before,details>div:last-child:before{height:26px}
details>details:after,details>div:after{content:'';position:absolute;left:18px;top:26px;width:24px;border-top:2px solid #73aea6}
summary,span{display:block;width:fit-content;max-width:min(36rem,75vw);white-space:pre-wrap;overflow-wrap:anywhere;
padding:7px 14px;border:1px solid #94cec5;background:white;border-radius:14px}
summary{display:list-item;list-style-position:inside;cursor:pointer;font-weight:600;color:#006556;background:#d6eee9}
main>details{padding-left:0}main>details>summary{color:white;background:#006556}
</style><header><button id="expand">全部展开</button><button id="fold">全部收起</button>
<label>图片页码 <input type="number" id="page" min="1" value="1"></label>
<button id="save">导出当前视图 PNG</button><output aria-live="polite"></output></header>
<main hidden>${bytes.toString('base64')}</main><script>${script}</script></html>`);
}
