"""gemini.learning: one generation in a new conversation, returned raw.

Quiz and flashcards are ordinary prompts; storybook uses Google's Storybook Gem.
Node builds the prompt and validates the structure. Here the turn is only sent once,
booked like a chat turn, and its story illustrations are fetched.
"""

import asyncio
import base64
import re
from urllib.parse import urlsplit

from curl_cffi.requests import AsyncSession

from vault import Failure, digest, valid

OPERATIONS = ("storybook", "quiz", "flashcards")
STORY_GEM = "storybook"
# A three page book took 77 s; longer books draw every page in the same reply.
STORY_TIMEOUT = 300
MAX_IMAGES = 20
# Keeps the base64 reply inside the parent's 8 MiB line limit.
MAX_IMAGE_BYTES = 5 * 1024 * 1024
IMAGE_HOSTS = (".googleusercontent.com", ".usercontent.google.com")


def validate(data, state):
    bad = Failure("INVALID_REQUEST", "Invalid learning request.")
    if (not isinstance(data, dict) or data.get("operation") not in OPERATIONS
            or not all(valid(data.get(k)) for k in ("prompt", "requestId"))
            or any(data.get(k) is not None for k in ("externalConversationId", "expectedTurnId"))):
        raise bad
    if state["pending"]:
        raise Failure("PENDING", "Prior submission is unresolved.", "unknown")
    if digest(data["requestId"]) in state["requests"]:
        raise Failure("DUPLICATE", "Request already submitted.", "unknown")


# TODO(integration): replace with the shared direct-media download layer.
async def illustrations(client, output, proxy):
    """Download the reply's generated images. The turn is already settled, so never fail it."""
    candidate = output.candidates[output.chosen]
    images, total = [], 0
    try:
        async with AsyncSession(impersonate="chrome", proxy=proxy, cookies=client.cookies) as session:
            for image in candidate.generated_images[:MAX_IMAGES]:
                number = re.search(r"/(\d+)$", image.image_id or "")
                url = image.url if "=" in urlsplit(image.url).path else image.url + "=s1024-rj"
                if not number or not trusted(url):
                    return []
                async with asyncio.timeout(60):
                    reply = await session.get(url, headers={"Referer": "https://gemini.google.com/"})
                total += len(reply.content)
                mime = reply.headers.get("content-type", "").split(";")[0].strip()
                if (reply.status_code != 200 or not trusted(str(reply.url)) or total > MAX_IMAGE_BYTES
                        or mime not in ("image/jpeg", "image/png", "image/webp")):
                    return []
                images.append(dict(id=number.group(1), mime=mime,
                                   data=base64.b64encode(reply.content).decode("ascii")))
    except Exception:
        return []
    return images


def trusted(url):
    parts = urlsplit(url)
    return parts.scheme == "https" and bool(parts.hostname) and parts.hostname.endswith(IMAGE_HOSTS)


async def submit(client, vault, state, data, model, gate):
    """Send exactly one message. `gate` performs the shared quota and binding checks."""
    from sdk_bridge import google_proxy, send_once

    story = data["operation"] == "storybook"
    key = digest(data["requestId"])
    chat = client.start_chat(model=model, **({"gem": STORY_GEM} if story else {}))
    check = await gate(key)
    try:
        output = await send_once(client, chat, data["prompt"], check, refusable=True,
                                 **({"timeout": STORY_TIMEOUT} if story else {}))
        if not check.started:
            raise ValueError
        cid, rid, turn = chat.metadata[:3]
        if (not all(valid(v) for v in (cid, rid, turn, output.text))
                or output.rcid != turn or cid in state["chats"]):
            raise ValueError
    except (Exception, asyncio.CancelledError) as exc:
        if not check.started:
            raise
        if isinstance(exc, Failure) and exc.error["code"] == "QUOTA_EXHAUSTED":
            # Google explicitly refused this turn, so nothing is running remotely.
            state["requests"][key] = True
            state["pending"] = None
            vault.save(state)
            raise
        raise Failure("UNCERTAIN", "Generation outcome unknown. Do not resend.", "unknown") from None
    state["chats"][cid] = chat.metadata
    state["requests"][key] = True
    state["pending"] = None
    vault.save(state)
    return dict(text=output.text, externalConversationId=cid, turnId=turn,
                images=await illustrations(client, output, google_proxy()) if story else [])
