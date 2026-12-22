// Reads the JSON a command was given, and refuses text the shell damaged on the way
// before anything is submitted, so that no quota is spent on it.
import { readFile } from 'node:fs/promises';

const encodingHelp = [
  'Windows PowerShell 5.1 默认按 ASCII 往管道里写，中文会变成 ?。先执行下面这行，再重发：',
  '  $OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  '或者把参数存成 UTF-8 文件，用 --input <文件> 代替管道。',
].join('\n');

function decode(bytes) {
  // Windows PowerShell 5.1 writes UTF-16 by default and prefixes piped input with a BOM.
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes).replace(/^\uFEFF+/, '');
  } catch {
    throw new Error('参数不是 UTF-8 编码，没有提交。\n' + encodingHelp);
  }
}

// Where a JSON text first goes wrong; the engine's own message does not always say.
function errorOffset(text) {
  const string = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
  const scalar = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;
  let at = 0;
  const fail = () => { throw at; };
  const space = () => { while (/[ \t\r\n]/.test(text[at] ?? '')) at++; };
  const take = pattern => {
    pattern.lastIndex = at;
    if (!pattern.exec(text)) fail();
    at = pattern.lastIndex;
  };
  function value(depth) {
    space();
    const open = text[at];
    if ((open !== '{' && open !== '[') || depth > 100) return take(open === '"' ? string : scalar);
    const close = open === '{' ? '}' : ']';
    at++;
    space();
    if (text[at] === close) return at++;
    for (;;) {
      if (open === '{') {
        space();
        take(string);
        space();
        if (text[at] !== ':') fail();
        at++;
      }
      value(depth + 1);
      space();
      if (text[at] === ',') { at++; continue; }
      if (text[at] !== close) fail();
      return at++;
    }
  }
  try {
    value(0);
    space();
  } catch (offset) {
    if (typeof offset !== 'number') throw offset;
    return offset;
  }
  return at;
}

function jsonError(text, inline) {
  if (!text.trim()) return new Error('Invalid JSON input.（没有收到任何内容）');
  const offset = errorOffset(text);
  const before = text.slice(0, offset).split('\n');
  const near = (text.slice(Math.max(0, offset - 20), offset) + '⟨这里⟩' + text.slice(offset, offset + 20))
    .replace(/[\r\n]+/g, ' ');
  let message = `Invalid JSON input.（第 ${before.length} 行第 ${before.at(-1).length + 1} 列附近：${near}）`;
  if (offset >= text.length) message += '\n写到结尾还不完整，检查引号和括号是否成对。';
  if (/^\s*\{\s*[A-Za-z_]\w*\s*:/.test(text)) {
    message += inline
      ? '\n字段名没有双引号。Windows PowerShell 5.1 给程序传参数时会去掉双引号：改用管道（参数写 -）或 --input <文件>。'
      : '\n字段名要用双引号括起来。';
  } else if (/^\s*'/.test(text)) {
    message += '\n开头多了单引号（cmd 不认单引号）。改用 --input <文件>。';
  }
  return new Error(message);
}

function* strings(value) {
  if (typeof value === 'string') yield value;
  else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) yield* strings(item);
  }
}

// Chinese written as ASCII turns into runs of question marks. Text that still holds any
// non-ASCII character came through intact, so its question marks are the sender's own.
function damaged(value, piped) {
  const items = [...strings(value)];
  const ascii = piped && !items.some(item => /[^\x00-\x7f]/.test(item));
  for (const item of items) {
    if (item.includes('\uFFFD')) return true;
    if (ascii && (/\?{3,}/.test(item) || /^\s*\?\?/.test(item) || (/\?\?/.test(item) && !/[A-Za-z]/.test(item)))) {
      return true;
    }
  }
  return false;
}

// `source` is the inline argument, "-" for stdin, or unused when `file` names one.
export async function readInput({ source, file, keepQuestionMarks = false }) {
  const inline = file === undefined && source !== '-';
  let text;
  if (file !== undefined) {
    let bytes;
    try {
      bytes = await readFile(file);
    } catch (error) {
      throw new Error(`读不到参数文件 ${file}（${error.code ?? '未知错误'}）。`);
    }
    text = decode(bytes);
  } else if (source === '-') {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    text = decode(Buffer.concat(chunks));
  } else {
    text = source.replace(/^\uFEFF+/, '');
  }

  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw jsonError(text, inline);
  }
  if (damaged(value, !inline && !keepQuestionMarks)) {
    throw new Error('参数里的文字已经被编码弄坏（出现一串 ? 或替换字符），没有提交，不耗额度。\n' + encodingHelp
      + '\n问号本来就是你要发的内容时，加 --keep-question-marks。');
  }
  return value;
}
