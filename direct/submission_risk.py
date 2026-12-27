"""Explicit Google verification notices, separate from content and quota errors."""
import re

ACTIVITY = re.compile(
    r"unusual(?:\s+|_)activity|异常(?:的)?活动|异常行为|不寻常的活动|異常(?:的)?活動|異常行為", re.I)
