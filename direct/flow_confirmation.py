"""Conservative checks for the agent's own approval question and material assignments."""

import re


# The English layout may put the action before or after the price. A number
# without an explicit spending verb or a named action is not a total.
_PRICE = r"[1-9][0-9]{0,5}\s*(?:AI\s+)?credits?"
_GENERATE = r"generate\s+(?:(?:(?:these|this)\s+)?[1-4]\s+videos?|this video)"
_UPSCALE = r"upscale\s+(?:this|the)\s+video"
_OTHER_AMOUNT = re.compile(r"\d[\d.,]*\s*(?:个?\s*点(?:数)?|(?:AI\s+)?credits?\b|cr\b)", re.I)
_CANCELLED = re.compile(r"取消|撤销|作废|已拒绝|已停止|\b(?:cancel\w*|declined|withdrawn|aborted)\b", re.I)


def total(lines, upscale=False):
    if not lines or any(_CANCELLED.search(line) for line in lines):
        return None
    question = lines[-1]
    action = _UPSCALE if upscale else _GENERATE
    chinese = r"(?:开始)?(?:高清重塑|放大)(?:此视频|这段视频)?" if upscale else r"开始生成这\s*[1-4]\s*个视频"
    if not re.fullmatch(
            rf"要消耗\s*[1-9][0-9]{{0,5}}\s*个点数[，,]\s*{chinese}吗[？?]"
            rf"|this will (?:use|cost) {_PRICE}(?:[.,]\s*{action}\?|\.)"
            rf"|{action} (?:for|using) {_PRICE}\?"
            rf"|{action}\?\s*this will (?:use|cost) {_PRICE}\.", question, re.I):
        return None
    amounts = _OTHER_AMOUNT.findall(question)
    if len(amounts) != 1:
        return None
    price = int(re.match(r"\d+", amounts[0]).group())
    for line in lines[:-1]:
        # A repeated general rate in the older layout is harmless only when
        # identical to the explicit total. Never accept two actionable quotes.
        previous = _OTHER_AMOUNT.findall(line)
        if previous:
            general = re.search(r"一般|通常|\b(?:usually|typically)\b", line, re.I)
            if not general or len(previous) != 1 or not re.match(rf"{price}(?![\d.,])", previous[0]):
                return None
    return price


_CONFLICT = re.compile(
    r"不(?!变)|无(?!声)|没|未|仅|只(?:作|是)|改(?:用|成|为)|换(?:成|用)|默认|随机|另(?:选|一张)|"
    r"实际(?:采用|使用|用)|只用文字|只用文本|忽略|跳过|拒绝|取消|放弃|撤回|舍弃|失效|失败|作废|退回|回退|丢弃|"
    r"纯(?:文字|文本)|文生视频|尝试|可能|建议|但|然而|否则|如果|假如|[?？]|"
    r"\b(?:no|not|never|cannot|unable|unavailable|unsupported|without|instead|default|random|ignore\w*|"
    r"discard\w*|skip\w*|cancel\w*|fall\s*back|replace\w*|switch\w*|rather|only|try|might|maybe|"
    r"failed|disabled|omitted|actually|another|different|disregard\w*|drop\w*|revert\w*|"
    r"but|however|otherwise|except|unless|if|"
    r"text[- ](?:only|to[- ]video))\b|n['’]t\b", re.I)
_FIRST = r"首帧|起始帧|第一帧|(?:first|start|starting|initial)\s+frame\b"
_LAST = r"尾帧|结束帧|末帧|最后一帧|(?:last|end|ending|final)\s+frame\b"
_REFERENCE = r"参考|(?:reference|ingredient)s?\b"
_SECONDS = re.compile(r"(?<![\d.])(\d+(?:\.\d+)?)\s*(?:秒|s(?:ec(?:ond)?s?)?\b)", re.I)


def conflicts(summary):
    # Sound and subject preservation say nothing about attachment roles.
    summary = re.sub(r"\b(?:no|without) (?:sound|audio|music|dialogue)\b", "", summary, flags=re.I)
    return bool(_CONFLICT.search(summary))


def confirms_frames(summary, mode):
    # "Reference image 1 as the first frame" names the upload, not a fallback.
    summary = re.sub(r"参考(?=图)|\breference\s+(?=image|picture|photo)", "", summary, flags=re.I)
    if conflicts(summary) or re.search(_REFERENCE, summary, re.I):
        return False
    # Flow also calls an uploaded frame “第 1 张附件图片”. Reject extra
    # numbered uploads before matching the individual frame assignments.
    if "附件图" in summary:
        limit = 2 if mode == "firstLast" else 1
        numbers = re.findall(r"(第)?\s*([\d一二两三四五六七八九十]+)\s*张", summary)
        allowed = ("1", "一", "2", "二", "两") if limit == 2 else ("1", "一")
        if sum(bool(prefix) for prefix, _ in numbers) > limit or any(n not in allowed for _, n in numbers):
            return False
        summary = re.sub(r"(第\s*[1一2二]\s*张)附件图片?", r"\1图", summary)
    expected = [("1一", "first", _FIRST)]
    if mode == "firstLast":
        summary = re.sub(r"第\s*[1一]\s*张(?:图(?:片)?)?\s*[和与、]\s*第\s*[2二]\s*张(?:图(?:片)?)?"
                         r"\s*分别(?:作为|用作|设为)首帧[和与、]尾帧", "第一张图作为首帧，第二张图作为尾帧", summary)
        summary = re.sub(r"\bimages 1 and 2 as (?:the )?first and last frames,? respectively\b",
                         "image 1 as first frame and image 2 as last frame", summary, flags=re.I)
        expected.append(("2二", "second", _LAST))
    if len(re.findall(_FIRST + "|" + _LAST, summary, re.I)) != len(expected):
        return False
    for digits, ordinal, role in expected:
        number = digits[0]
        picture = rf"(?:image|picture|photo|attachment)\s*#?{number}\b|{ordinal}\s+(?:image|picture|photo|attachment)"
        image = rf"(?:第\s*[{digits}]\s*张(?:图片|图|附件)?|图(?:片)?\s*[{digits}](?!\d))"
        if not re.search(
                rf"{image}\s*(?:作为|用作|设为|是|为|做|当作|作|[:：])\s*(?:{role})"
                rf"|(?:{role})\s*(?:用|使用|采用|[:：])\s*{image}"
                rf"|\b(?:{picture})\s*(?:as|is|will be|will be used as|:)\s+(?:the\s+)?(?:{role})"
                rf"|(?:{role})\s*:\s*(?:{picture})\b",
                summary, re.I):
            return False
    return True


def confirms_material(summary, request):
    if not summary or summary in request["prompt"] or conflicts(summary):
        return False
    seconds = request.get("durationSeconds")
    if request["model"] == "veo-3.1-lite" and not request.get("frameMode"):
        seconds = 8
    if seconds and set(_SECONDS.findall(summary)) != {str(seconds)}:
        return False
    if request.get("frameMode"):
        return confirms_frames(summary, request["frameMode"])
    if re.search(_FIRST + "|" + _LAST, summary, re.I):
        return False
    count = len(request["referenceFiles"])
    words = {"一": 1, "二": 2, "两": 2, "三": 3, "one": 1, "two": 2, "three": 3}
    counts = re.findall(r"(\d+|[一二两三四五六七八九十]|\b(?:one|two|three|four))\s*"
                        r"(?:张(?:参考)?图|(?:reference\s+)?images?\b|references?\b)", summary.lower())
    if any(words.get(n, n) not in (count, str(count)) for n in counts) or (count > 1 and not counts):
        return False
    return bool(re.search(r"参考图|图(?:片)?(?:作为|为|用作|作)参考|参考(?:所附|附带|上传)的?图片|"
                          r"\breference\s+(?:images?|pictures?|photos?)\b|"
                          r"\b(?:images?|pictures?|photos?)\s+as\s+(?:a\s+)?references?\b|"
                          r"\busing\s+(?:the\s+)?(?:attached\s+)?(?:references?|ingredients?)\b", summary, re.I))
