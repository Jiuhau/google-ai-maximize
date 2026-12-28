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
  document.querySelector('#save').onclick = () => {
    message.textContent = '';
    const canvas = el('canvas');
    const ctx = canvas.getContext('2d');
    const font = '20px sans-serif';
    ctx.font = font;
    const rows = [];
    function draw(box, depth) {
      const x = 24 + depth * 26;
      let line = '';
      let width = 0;
      for (const ch of box.firstChild.textContent) {
        const amount = ctx.measureText(ch).width;
        if (width + amount > 850 || ch === '\n') {
          rows.push({ x, line, depth });
          width = 0;
          line = '';
        }
        if (rows.length > 480) throw Error();
        if (ch !== '\n') { line += ch; width += amount; }
      }
      rows.push({ x, line, depth });
      if (box.open) for (const child of Array.from(box.children).slice(1)) draw(child, depth + 1);
    }
    try { draw(tree.firstChild, 0); }
    catch { message.textContent = '展开内容过长，请收起部分分支再导出。'; return; }
    canvas.width = Math.max(...rows.map(row => row.x)) + 930;
    canvas.height = rows.length * 32 + 40;
    ctx.fillStyle = '#f4faf9';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.font = font;
    rows.forEach(({ x, line, depth }, i) => {
      const y = 42 + i * 32;
      ctx.fillStyle = depth ? '#164652' : '#006556';
      if (depth) ctx.fillRect(x - 13, y - 12, 6, 6);
      ctx.fillText(line, x, y, 895);
    });
    canvas.toBlob(blob => {
      if (!blob) { message.textContent = '图片过大，请收起部分分支再试。'; return; }
      const link = el('a');
      link.download = 'mind-map.png';
      link.href = URL.createObjectURL(blob);
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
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
header{position:sticky;top:0;background:#fff;padding:14px;box-shadow:0 2px 12px #14383212}
button{background:#006556;color:white;border:none;border-radius:8px;padding:9px;margin:3px;cursor:pointer}
main{padding:20px}details,div{margin:8px 0 8px 20px;border-left:2px solid #94cec5;padding-left:14px}
summary{cursor:pointer;font-weight:600;color:#006556}summary,span{white-space:pre-wrap;overflow-wrap:anywhere}
</style><header><button id="expand">全部展开</button><button id="fold">全部收起</button>
<button id="save">导出当前视图 PNG</button><output></output></header>
<main hidden>${bytes.toString('base64')}</main><script>${script}</script></html>`);
}
