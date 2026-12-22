"""gemini.learning: quiz and flashcards are ordinary prompts; storybook uses Google's
Storybook Gem. Node builds the prompt and validates the structure. Here the reply text
and, for a storybook, its illustrations are handed over as files.
"""

import re
from urllib.parse import urlsplit

import media

NAME = "gemini.learning"
OPERATIONS = ("storybook", "quiz", "flashcards")
READS = ("get",)
# A three page book took 77 s; longer books draw every page in the same reply.
TIMEOUT = 300
STORY_GEM = "storybook"
MAX_IMAGES = 20


def default_model(models):
    return None  # the account's default model


def meta(data):
    return dict(story=data["operation"] == "storybook", kind=data["operation"])


def chat_options(data):
    return dict(gem=STORY_GEM) if data["operation"] == "storybook" else {}


def rewrite(data):
    return None


def prompt(data):
    return data["prompt"]


async def illustrations(ctx, turn):
    """(image id, file) pairs of the reply. A failed download fails the fetch, to be read back."""
    client = ctx.client
    for frame in reversed(turn.frames):
        pictures = client._parse_candidate(frame, turn.cid, turn.rid, turn.rcid)[3]
        if pictures:
            break
    else:
        return []
    found = []
    with media.downloading(client):
        for index, picture in enumerate(pictures[:MAX_IMAGES], 1):
            number = re.search(r"/(\d+)$", picture.image_id or "")
            if not number:
                return []
            url = picture.url if "=" in urlsplit(picture.url).path else picture.url + "=s1024-rj"
            data = await media.download(client, url)
            name = f"page-{index}.{media.image_extension(data)}"
            found.append((number.group(1), media.write_file(ctx.stage, name, data)))
    return found


async def collect(ctx, turn, meta):
    text = next((value for frame in reversed(turn.frames) if (value := ctx.client._parse_candidate(
        frame, turn.cid, turn.rid, turn.rcid)[0])), "")
    if not text:
        return None
    reply = media.write_file(ctx.stage, "reply.txt", text.encode("utf-8"))
    pictures = await illustrations(ctx, turn) if meta["story"] else []
    # Records made before reads were offered carry no kind.
    kind = meta.get("kind") or ("storybook" if meta["story"] else "flashcards" if '"cards"' in text else "quiz")
    return dict(files=[reply, *(file for _, file in pictures)], images=[number for number, _ in pictures], kind=kind)
