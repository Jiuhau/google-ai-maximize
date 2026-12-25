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
# The web client's 宽高比 and 分辨率 menus (read 2026-12-25), each with its web tool chip.
ASPECTS = {"1:1": 61, "9:16": 59, "3:4": 60, "4:3": 62, "16:9": 63}
SIZES = {"1K": 80, "2K": 81}

PROMPTS = {
    "generate": "请直接生成图片（使用图片生成功能，不要只用文字回答）。要求：\n",
    "edit": "请以附带的图片为基础进行修改，并直接生成修改后的新图片。修改要求：\n",
    "blend": "请按下面的要求融合附带的几张图片，并直接生成一张新图片。要求：\n",
}


default_model = media.auto_model


def accepts(data):
    return data.get("aspectRatio") in (None, *ASPECTS) and data.get("size") in (None, *SIZES)


def meta(data):
    return {"size": data["size"]} if data.get("size") else {}


def rewrite(data):
    aspect, size = data.get("aspectRatio"), data.get("size")

    def layout(inner, headers):
        # What the web client sends; without a choice, its menus are untouched.
        message = inner[0] + [None] * (10 - len(inner[0]))
        options = [None] * 10 + [3]
        inner[54], inner[55] = [], []
        if aspect or size:
            options[1] = [None, aspect, None, None, size]
            inner[55] = [[chip for chip in (ASPECTS.get(aspect), SIZES.get(size)) if chip]]
        message[9] = [None] * 6 + [options]
        inner[0] = message

    return media.web_tool(TOOL_MODE, layout)


def prompt(data):
    return PROMPTS[data["operation"]] + data["prompt"]


async def fetch(client, picture, size=None):
    """Original size through the download RPC, else the 2048 px preview.

    The RPC doubles a 1K picture (864x1152 came back as 1728x2304, 2026-12-25), so when 1K was
    asked for the preview is taken, which holds all of it.
    """
    try:
        original = size != "1K" and await client._get_full_size_image(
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
            data = await fetch(client, picture, meta.get("size"))
            files.append(media.write_file(
                ctx.stage, f"image-{index}.{media.image_extension(data)}", data))
    return dict(files=files)
