"""Edit a single known MCP registration without executing client commands."""
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import tomllib
import uuid

NAME = 'google_ai_maximize'


def unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError()
    return result


def reject(value):
    raise ValueError()


def parse(text, codex):
    if codex:
        data = tomllib.loads(text)
    else:
        data = json.loads(text, object_pairs_hook=unique, parse_constant=reject)
    if not isinstance(data, dict):
        raise ValueError()
    return data


def member(text, start, key):
    """Locate the exact JSON value. The complete document was already validated."""
    decoder = json.JSONDecoder()
    pos = text.index('{', start) + 1
    while True:
        pos = re.compile(r'\s*').match(text, pos).end()
        if text[pos] == '}':
            return pos, pos
        name, pos = decoder.raw_decode(text, pos)
        pos = re.compile(r'\s*:\s*').match(text, pos).end()
        _, end = decoder.raw_decode(text, pos)
        if name == key:
            return pos, end
        comma = re.compile(r'\s*,').match(text, end)
        pos = comma.end() if comma else end


def patch(text, data, key, entry):
    servers = data.get(key, {})
    if key == 'mcp_servers':
        section = f'[{key}.{NAME}]'
        encode = lambda v: json.dumps(v, ensure_ascii=False)
        body = section + '\ncommand = ' + encode(entry['command']) + '\nargs = ' + encode(entry['args']) + '\n'
        if NAME not in servers:
            return text + '\n' + body
        # Only rewrite our two plain lines. Reject inline tables and custom layouts.
        pattern = re.escape(section) + r'[ \t]*\r?\ncommand[ \t]*=[^\r\n]+\r?\nargs[ \t]*=[^\r\n]+(?:\r?\n|$)'
        matches = list(re.finditer('^' + pattern, text, re.M))
        if len(matches) != 1 or '#' in matches[0][0]:
            raise ValueError()
        return text[:matches[0].start()] + body + text[matches[0].end():]
    start, end = member(text, 0, key)
    if key in data:
        start, end = member(text, start, NAME)
        owner, name, value = servers, NAME, entry
    else:
        owner, name, value = data, key, {NAME: entry}
    fragment = json.dumps(value, ensure_ascii=False)
    if start == end:
        fragment = (',' if owner else '') + json.dumps(name) + ': ' + fragment
    return text[:start] + fragment + text[end:]


def publish(path, old, new):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        temp = Path(f.name)
        try:
            f.write(new)
            f.flush()
            os.fsync(f.fileno())
        finally:
            f.close()
    try:
        if old is None:
            # Exclusive creation even if the client just created its own file.
            os.link(temp, path)
        else:
            backup = path.with_name(path.name + '.gam-' + uuid.uuid4().hex + '.bak')
            with backup.open('xb') as out:
                out.write(old)
                out.flush()
                os.fsync(out.fileno())
            if backup.read_bytes() != old or path.read_bytes() != old:
                raise ValueError()
            os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


def inspect(client, filename, node, bridge, action):
    path = Path(filename)
    codex = client == 'codex'
    key = 'mcp_servers' if codex else 'mcpServers'
    if (client not in ('codex', 'cursor', 'claude') or action not in ('inspect', 'install', 'repair')
            or filename.startswith(('\\\\', '//'))):
        raise ValueError()
    if not path.is_absolute() or path.is_symlink() or path.parent.is_symlink() or path.parent.is_junction():
        raise ValueError()
    try:
        if path.stat().st_size > 16 * 1024 * 1024 or not path.is_file() or path.stat().st_nlink != 1:
            raise ValueError()
        old = path.read_bytes()
    except FileNotFoundError:
        old = None
    text = old.decode('utf-8-sig') if old is not None else ('' if codex else '{}')
    data = parse(text, codex)
    servers = data.get(key, {})
    if not isinstance(servers, dict) or (client == 'cursor' and key not in data and data):
        raise ValueError()
    if any(k != key and k.lower().replace('_', '') == 'mcpservers' for k in data):
        raise ValueError()
    if any(not isinstance(value, dict) for value in servers.values()):
        raise ValueError()
    if any(k != NAME and k.lower() == NAME for k in servers):
        raise ValueError()
    entry = {'command': node, 'args': [bridge]}
    if client == 'claude':
        entry.update(type='stdio', env={})
    state = 'missing'
    if NAME in servers:
        current = servers[NAME]
        if not isinstance(current, dict) or current.get('type', 'stdio') != 'stdio':
            raise ValueError()
        cmd, args = current.get('command'), current.get('args')
        if not isinstance(cmd, str) or not isinstance(args, list) or len(args) != 1 or not isinstance(args[0], str):
            raise ValueError()
        exe, script = Path(cmd), Path(args[0])
        if (not exe.is_absolute() or not script.is_absolute() or cmd.startswith(('\\\\', '//'))
                or args[0].startswith(('\\\\', '//')) or exe.name.lower() not in ('node.exe', 'node')
                or script.parts[-2:] != ('src', 'stdio.js')):
            return 'custom'
        if current.get('env', {}) != {} or current.keys() - {'command', 'args', 'type', 'env'}:
            return 'custom'
        if exe.is_file() and script.is_file():
            return 'ready' if exe == Path(node) and script == Path(bridge) else 'other'
        state = 'stale'
    if action == 'inspect' or (state == 'stale' and action != 'repair'):
        return state
    result = patch(text, data, key, entry)
    data.setdefault(key, {})[NAME] = entry
    if parse(result, codex) != data:
        raise ValueError()
    new = result.encode('utf-8-sig' if old and old.startswith(b'\xef\xbb\xbf') else 'utf-8')
    publish(path, old, new)
    return 'changed' if path.read_bytes() == new else 'unknown'


if __name__ == '__main__':
    try:
        print(inspect(*sys.argv[1:]))
    except Exception:
        print('unknown')
