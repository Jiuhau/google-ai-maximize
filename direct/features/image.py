"""gemini.image: the web client's 制作图片 tool (inner[49]=14). Edits and blends attach files.

Request layout read from the web client on 2026-12-23. As an ordinary message, without the tool,
the model decided for itself whether to draw and at times answered that it only handles text.
"""

import media

NAME = "gemini.image"
OPERATIONS = ("generate", "edit", "blend")
READS = ("get",)
TIMEOUT = 240
TOOL_MODE = 14

PROMPTS = {
    "generate": "请直接生成图片（使用图片生成功能，不要只用文字回答）。要求：\n",
    "edit": "请以附带的图片为基础进行修改，并直接生成修改后的新图片。修改要求：\n",
    "blend": "请按下面的要求融合附带的几张图片，并直接生成一张新图片。要求：\n",
}


default_model = media.auto_model


def meta(data):
    return {}


def layout(inner, headers):
    # The options the web client sends while its aspect ratio and resolution menus are untouched.
    message = inner[0] + [None] * (10 - len(inner[0]))
    message[9] = [None] * 6 + [[None] * 10 + [3]]
    inner[0] = message
    inner[54], inner[55] = [], []


def rewrite(data):
    return media.web_tool(TOOL_MODE, layout)


def prompt(data):
    return PROMPTS[data["operation"]] + data["prompt"]


async def fetch(client, picture):
    """Original size through the download RPC, else the 2048 px preview."""
    try:
        original = await client._get_full_size_image(
            picture.cid, picture.rid, picture.rcid, picture.image_id)
        if original:
            data = await media.download(client, f"{original}=d-I?alr=yes")
            media.image_extension(data)
            return data
    except Exception:
        pass
    url = picture.url.replace("=s1024-rj", "")
    return await media.download(client, url if "=s2048-rj" in url else url + "=s2048-rj")


async def collect(ctx, turn, meta):
    client = ctx.client
    for frame in reversed(turn.frames):
        pictures = client._parse_candidate(frame, turn.cid, turn.rid, turn.rcid)[3]
        if pictures:
            break
    else:
        return None
    files = []
    with media.downloading(client):
        for index, picture in enumerate(pictures[:4], 1):
            data = await fetch(client, picture)
            files.append(media.write_file(
                ctx.stage, f"image-{index}.{media.image_extension(data)}", data))
    return dict(files=files)
