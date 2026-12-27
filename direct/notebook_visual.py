"""Notebook Studio visual artifacts for the pinned web SDK (0.8.7)."""

import asyncio
import json
import os
import re
from pathlib import Path
from tempfile import TemporaryDirectory

from notebooklm._artifact.creation import InteractiveMindMapCreationRequest
from notebooklm._web.rows.artifacts import decode_artifact, extract_interactive_tree_leaf
from notebooklm.rpc.types import RPCMethod as RPC
from notebooklm.types import Artifact, ArtifactDownloadRequest, ArtifactType

from notebook_visual_files import media_format

_KINDS = {3: "video", 4: "mindMap", 7: "infographic"}
_CLIENT = [2, None, None, [1] + [None] * 9 + [[1]], [[1, 4, 8, 2, 3, 6]]]


def _prompt(language, instructions):
    # Interactive maps on the web only have a free-text prompt.
    return (instructions + "\n" if instructions else "") + "Output language: " + language


async def generate(client, notebook, kind, sources, options):
    if not sources or options.get("later") is not False:
        raise ValueError
    api = client.artifacts
    if kind == "mindMap":
        # Use the SDK's Studio creation path directly. The public mind_maps
        # facade performs an extra aggregate read (including notes) before
        # returning the ID, even with wait=False.
        language = options["language"]
        request = InteractiveMindMapCreationRequest(
            notebook, tuple(sources), language, _prompt(language, options.get("instructions"))
        )
        return await api._create_artifact(request)
    create = {"video": api.generate_video, "infographic": api.generate_infographic}[kind]
    return await create(notebook, source_ids=sources, **options)


def matches(action, expected, method, params):
    """Pin the entire immediate write independently of SDK serialization."""
    if method != RPC.CREATE_ARTIFACT or not isinstance(expected, dict):
        return False
    ids = expected.get("sourceIds")
    book = expected.get("notebookId")
    lang = expected.get("language", "zh_Hans")
    prompt = expected.get("instructions")
    if (expected.get("later", False) is not False or expected.get("action", action) != action
            or not isinstance(ids, list) or not ids or not isinstance(lang, str) or not lang
            or not all(isinstance(i, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,256}", i) for i in [book, *ids])
            or (prompt is not None and not isinstance(prompt, str))):
        return False
    sources = [[i] for i in ids]
    if action == "studioVideo":
        code, extra = 3, [None] * 4 + [[None, None, [sources, lang, prompt, None, 1, 1]]]
    elif action == "studioInfographic":
        code, extra = 7, [None] * 10 + [[[prompt, lang, None, 1, 2, 1]]]
    elif action == "studioMindMap":
        code, extra = 4, [None] * 5 + [[None, [4, None, _prompt(lang, prompt)]]]
    else:
        return False
    data = [None, None, code, [[i] for i in sources], *extra]
    # JSON equality keeps true, 1 and 1.0 distinct.
    return json.dumps(params) == json.dumps([_CLIENT, book, data])


def _visual(raw):
    if not isinstance(raw, list) or len(raw) < 5 or type(raw[2]) is not int or raw[2] not in _KINDS:
        return None
    if type(raw[4]) is not int:
        raise ValueError
    item = decode_artifact(Artifact, raw)
    if raw[2] == 4 and not item.is_interactive_mind_map:
        return None
    return item


async def rows(api, notebook, kind=None):
    # api.list() merges notes and Studio. Only read the owned Studio collection.
    result = []
    for raw in await api._list_raw(notebook):
        item = _visual(raw)
        if item and (kind is None or _KINDS[raw[2]] == kind):
            result.append(item)
    return result


def _node(node, depth=0):
    if depth > 64 or not isinstance(node, dict):
        raise ValueError
    name, children = node.get("name"), node.get("children", [])
    if not isinstance(name, str) or not name.strip() or not isinstance(children, list):
        raise ValueError
    return dict(name=name, children=[_node(child, depth + 1) for child in children])


async def _tree(api, notebook, artifact):
    result = await api._rpc.rpc_call(
        RPC.GET_INTERACTIVE_HTML, [artifact], source_path=f"/notebook/{notebook}", allow_null=True
    )
    raw, = result
    if raw[0] != artifact or not (item := _visual(raw)) or not item.is_interactive_mind_map or not item.is_completed:
        raise ValueError
    leaf = extract_interactive_tree_leaf(result, source="notebook_visual")
    if not isinstance(leaf, str) or len(leaf) > 8 * 1024 * 1024:
        raise ValueError
    tree = _node(json.loads(leaf))
    if not tree["children"]:
        raise ValueError
    return json.dumps(tree, ensure_ascii=False).encode("utf-8")


async def download(api, stage, notebook, artifact, kind):
    from notebook_studio_files import stage_for

    stage_for(str(stage))
    with TemporaryDirectory(dir=stage) as scratch:
        path = Path(scratch) / "output"
        async with asyncio.timeout(180):
            if kind == "mindMap":
                raw, = [r for r in await api._list_raw(notebook) if r and r[0] == artifact]
                item = _visual(raw)
                if not item or not item.is_interactive_mind_map or not item.is_completed:
                    raise ValueError
                data = await _tree(api, notebook, artifact)
                with path.open("xb") as stream:
                    stream.write(data)
                name, mime = "mind-map.json", "application/json"
            else:
                media = {"video": ArtifactType.VIDEO, "infographic": ArtifactType.INFOGRAPHIC}[kind]
                listing = await api.prepare_downloads(ArtifactDownloadRequest(notebook, media))
                selection, = [s for s in listing.selections if s.artifact_id == artifact]
                if selection.notebook_id != notebook or selection.kind != media:
                    raise ValueError
                await api.download(selection, str(path))
        if path.is_symlink() or not path.is_file() or path.stat().st_nlink != 1:
            raise ValueError
        size = path.stat().st_size
        if kind != "mindMap":
            name, mime = media_format(path, size, kind)
        os.link(path, stage / name)
        return dict(name=name, mimeType=mime, sizeBytes=size)
