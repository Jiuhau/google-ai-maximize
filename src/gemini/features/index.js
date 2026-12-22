import { definitions } from '../contracts.js';
import { readPage } from '../browser/dom.js';
import { BrowserError, route } from '../browser/session.js';

// Import targets are constants. Neither account configuration nor requests
// can select a file. An absent or broken optional module disables only itself.
const loaders = {
  'gemini.search': () => import('./search.js'),
  'gemini.research': () => import('./research.js'),
  'gemini.analyze': () => import('./analyze.js'),
  'gemini.image': () => import('./image.js'),
  'gemini.video': () => import('./video.js'),
  'gemini.music': () => import('./music.js'),
  'gemini.podcast': () => import('./podcast.js'),
  'gemini.canvas': () => import('./canvas.js'),
  'gemini.slides': () => import('./slides.js'),
  'gemini.learning': () => import('./learning.js'),
  'gemini.agent': () => import('./agent.js'),
  'gemini.schedule': () => import('./schedule.js'),
};

const known = new Map(definitions.map(d => [d.name, d.operations]));

export function verifiedOperations(account, name) {
  const verified = account?.verified?.[name];
  if (account?.enabled !== true || !Array.isArray(verified)) return [];
  return known.get(name)?.filter(op => verified.includes(op)) ?? [];
}

export function isQuery(name, op) {
  return ((name === 'gemini.research' || name === 'gemini.agent') && ['get', 'status'].includes(op))
    || ((name === 'gemini.canvas' || name === 'gemini.slides') && ['get', 'versions'].includes(op))
    || (name === 'gemini.schedule' && ['get', 'list', 'history'].includes(op));
}

export async function loadFeatures(account, modules = loaders) {
  const entries = await Promise.all(Object.keys(loaders).map(async name => {
    const allowed = verifiedOperations(account, name);
    if (!allowed.length || !Object.hasOwn(modules, name)) return;
    try {
      const { operations, execute } = await modules[name]();
      if (!Array.isArray(operations) || typeof execute !== 'function') return;
      const supported = allowed.filter(op => operations.includes(op));
      if (supported.length) return [name, { operations: supported, execute }];
    } catch {
      // Do not leak module paths or retry via another transport.
    }
  }));
  return new Map(entries.filter(Boolean));
}

// Serialized by readPage. No arbitrary text, URLs or tool activations. Only
// toggle an exact Tools / upload popup in the verified empty composer.
function visibleCommands({ all, only, onTarget, options: o }) {
  const editor = only('rich-textarea .ql-editor[contenteditable=true]');
  const area = editor?.closest('input-area-v2, input-area, form');
  const mode = only('button[data-test-id="bard-mode-menu-button"]');
  const label = mode?.innerText.trim();
  const model = /^(自动|Auto)$/i.test(label) ? 'Auto' : label;
  if (!area || !mode || model !== o.model || mode.disabled || mode.ariaDisabled === 'true'
      || editor.innerText.trim() || all('user-query,model-response,[role=dialog],[role=alert],'
        + '[role=alertdialog],.selected-tool,.attachment-chip,.file-preview,[data-test-id="selected-tool-chip"],'
        + '[data-test-id="quota-banner"],button.stop-button').length) return { error: 'unsafe' };

  const name = item => (item.ariaLabel || item.innerText).trim().replace(/\s+/g, ' ').toLowerCase();
  const enabled = item => !item.disabled && item.ariaDisabled !== 'true'
    && !item.closest('[aria-hidden=true],[inert],[aria-disabled=true],:disabled,[aria-busy=true]');
  const safe = root => !/额外用量|达到限额|付费|购买|扣费|升级|积分|充值|超出限额|extra usage|upgrade|credits|payment|limit reached/i
    .test(root.innerText);
  const commands = root => all('button,[role=menuitem],[role=menuitemcheckbox],[role=option]', root).filter(enabled).map(name);
  if (o.step === 'navigation') {
    // Only return availability bits. Never serialize sidebar titles, thread
    // IDs or URLs into a capability report.
    const links = all('nav a[href],aside a[href],[role=navigation] a[href]').filter(link =>
      enabled(link) && !link.closest('model-response,user-query,message-content'));
    const home = location.origin + location.pathname;
    const prefix = home.slice(0, home.lastIndexOf('/') + 1);
    const scheduled = links.filter(link => link.innerText.trim() === 'Scheduled'
      || link.getAttribute('aria-label') === 'Scheduled');
    const link = scheduled.length === 1 && scheduled[0];
    const schedule = !!link && !link.hasAttribute('download') && (!link.target || link.target === '_self')
      && link.href.startsWith(prefix) && /^[a-z0-9-]*schedul[a-z0-9-]*$/i.test(link.href.slice(prefix.length));
    const task = links.some(link => link.href.startsWith(home + '/')
      && /^[a-zA-Z0-9_-]{1,128}$/.test(link.href.slice(home.length + 1))
      && all('img,[role=img]', link).some(icon => ['aria-label', 'title', 'alt']
        .some(attr => ['Ready', 'Needs attention', 'In progress'].includes(icon.getAttribute(attr)))));
    return safe(area) && onTarget() ? { schedule, task } : { error: 'unsafe' };
  }
  const menus = all('[role=menu],[role=listbox]');
  const controls = all('button[aria-haspopup],button[aria-expanded]', area)
    .filter(item => enabled(item) && !(item.type === 'submit' && item.form) && o.trigger.includes(name(item))
      && ['true', 'false'].includes(item.getAttribute('aria-expanded'))
      && ['true', 'menu', 'listbox', null].includes(item.getAttribute('aria-haspopup')));
  const control = controls.length === 1 && controls[0];
  const expanded = control && control.getAttribute('aria-expanded') === 'true';
  if (!safe(area) || !onTarget()) return { error: 'unsafe' };

  if (o.step === 'open') {
    if (menus.length || expanded || controls.length > 1) return { error: 'unsafe' };
    const visible = commands(area);
    if (!control) return { visible };
    const opened = name(control);
    control.click();
    return { visible, opened };
  }
  if (o.step === 'verify') {
    return !menus.length && control && !expanded ? { restored: true } : { error: 'unsafe' };
  }
  // A fresh observation after opening must still show the same owner, the
  // matching menu and the same empty app. Close only the popup we opened.
  if (!expanded || menus.length !== 1) return { error: 'unsafe' };
  const owner = control.getAttribute('aria-controls');
  if (owner && menus[0].id !== owner) return { error: 'unsafe' };
  const unsafe = !safe(menus[0]) || all('[role=menuitemcheckbox][aria-checked=true]', menus[0]).length > 0;
  const visible = unsafe ? [] : commands(menus[0]);
  if (!onTarget()) return { error: 'identity' };
  control.click();
  return { visible, unsafe };
}

// Check browser transport prerequisites as well as visibility. Optional
// uploads (e.g. an image reference for video) are checked by the handler.
export function supportsTransfer(page, name, op) {
  if (['gemini.image', 'gemini.video', 'gemini.music', 'gemini.podcast', 'gemini.slides'].includes(name)
      && typeof page.download !== 'function') return false;
  if (name === 'gemini.analyze' || name === 'gemini.podcast'
      || (name === 'gemini.image' && ['edit', 'blend'].includes(op))) return typeof page.upload === 'function';
  return true;
}

// Visibility of a base mode is only an admission candidate for operations on
// existing objects. The handler must verify the target page and action there.
const modes = {
  'gemini.search': ['google search', 'search the web', 'google 搜索', '搜索网页', '在 google 上搜索', 'search on google'],
  'gemini.research': ['deep research', '深度研究', '深度调研'],
  'gemini.analyze': ['upload files', '上传文件', '上传文件. 文档、数据、代码文件',
    'upload files. documents, data, code files'],
  'gemini.image': ['create images', 'create image', '生成图片', '创建图片', '制作图片'],
  'gemini.video': ['create videos', 'create video', '生成视频', '创建视频', '制作视频'],
  'gemini.music': ['create music', '创作音乐', '生成音乐', '制作音乐'],
  'gemini.podcast': ['audio overview', '音频概览'],
  'gemini.canvas': ['canvas'],
  'gemini.slides': ['create slides', 'create presentation', '生成演示文稿'],
  'gemini.agent': ['gemini agent', 'gemini tasks'],
  'gemini.schedule': ['scheduled actions', '定时任务'],
};
const specific = {
  'gemini.video': { gif: ['create gif', '生成 gif'] },
  'gemini.learning': { storybook: ['storybook', '故事书'], quiz: ['quiz', '测验'], flashcards: ['flashcards', '学习卡片'] },
};

export async function probeNativeModes(page, account, signal, model) {
  if (!/^[0-9a-f]{64}$/.test(account.identity) || !model) throw new BrowserError('Missing Gemini identity or mode.');
  if (!Object.keys(loaders).some(name => verifiedOperations(account, name).length)) return {};
  const read = (trigger, step) => readPage(page, visibleCommands, signal, {
    identity: account.identity, path: route(account, 'app'), phase: 'probe', model, trigger, step,
  });
  const navigation = verifiedOperations(account, 'gemini.schedule').includes('list')
    || verifiedOperations(account, 'gemini.agent').includes('status')
    ? await read([], 'navigation') : {};
  const needsMenu = Object.keys(loaders).some(name => verifiedOperations(account, name).some(op =>
    !(name === 'gemini.schedule' && op === 'list') && !(name === 'gemini.agent' && op === 'status')));
  const trigger = ['upload and tools', '上传和工具', 'tools', 'open tools menu', '工具', '打开工具菜单'];
  if (verifiedOperations(account, 'gemini.analyze').length) {
    trigger.push('add files', 'add files and more', '添加文件', '添加文件及更多内容');
  }
  const visible = new Set();
  if (needsMenu) {
    const first = await read(trigger, 'open');
    for (const label of first.visible) visible.add(label);
    if (first.opened) {
      const menu = await read([first.opened], 'inspect');
      const closed = await read([first.opened], 'verify');
      if (!closed.restored) throw new BrowserError('Cannot verify Gemini menu closed.');
      if (menu.unsafe) throw new BrowserError('Unexpected Gemini menu state.');
      for (const label of menu.visible) visible.add(label);
    }
  }

  const capabilities = {};
  for (const name of Object.keys(loaders)) {
    const available = verifiedOperations(account, name).filter(op => {
      if (name === 'gemini.schedule' && op === 'list') return navigation.schedule === true;
      if (name === 'gemini.agent' && op === 'status') return navigation.task === true;
      return (specific[name]?.[op] ?? modes[name] ?? []).some(label => visible.has(label));
    });
    if (available.length) capabilities[name] = available;
  }
  return capabilities;
}
