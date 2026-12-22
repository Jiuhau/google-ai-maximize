"""gemini.image: an ordinary turn that asks for a picture. Edits and blends attach files."""

import media

NAME = "gemini.image"
OPERATIONS = ("generate", "edit", "blend")
READS = ()
TIMEOUT = 240

PROMPTS = {
    "generate": "请直接生成图片（使用图片生成功能，不要只用文字回答）。要求：\n",
    "edit": "请以附带的图片为基础进行修改，并直接生成修改后的新图片。修改要求：\n",
    "blend": "请按下面的要求融合附带的几张图片，并直接生成一张新图片。要求：\n",
}


def default_model(models):
    return None  # the account's default model generates images


def meta(data):
    return {}


def rewrite(data):
    return None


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
    with media.transport(client, downloads=True):
        for index, picture in enumerate(pictures[:4], 1):
            data = await fetch(client, picture)
            files.append(media.write_file(
                ctx.stage, f"image-{index}.{media.image_extension(data)}", data))
    return dict(files=files)
