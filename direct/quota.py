"""Read-only Gemini Apps usage observation for an already authenticated client."""

import asyncio
from datetime import UTC, datetime
from importlib.metadata import version
import json
import time


class UsageUnavailable(RuntimeError):
    """A fresh, trustworthy Apps usage observation could not be obtained."""


def _normalize(body):
    metrics = {}
    for row in body[1]:
        kind = {1: '5h', 2: 'week'}.get(row[2]) if type(row[2]) is int else None
        if kind is None:
            continue
        used = row[1]
        if kind in metrics or type(used) not in (int, float) or not 0 <= used <= 1:
            raise ValueError('Invalid usage metric')
        window = {'kind': kind, 'remainingPercent': (1 - used) * 100}
        if len(row) > 3 and row[3] not in (None, [], [[]]):
            seconds = row[3][0][0]
            if type(seconds) is not int or seconds <= 0:
                raise ValueError('Invalid reset time')
            window['resetAt'] = datetime.fromtimestamp(seconds, UTC).isoformat()
        metrics[kind] = window
    if set(metrics) != {'5h', 'week'}:
        raise ValueError('Incomplete usage windows')
    overage = body[2] if len(body) > 2 else None
    return {
        'windows': [metrics['5h'], metrics['week']],
        'paidFallbackDisabled': not overage if type(overage) is bool else None,
    }


async def observe_usage(client) -> dict:
    """Fetch current Apps usage once, using only the caller's live SDK session.

    Raises UsageUnavailable on unsupported SDK versions, inactive sessions, or
    unsuccessful/incomplete responses. The caller owns authentication and must
    keep the client open for the duration of this call.
    """
    try:
        from gemini_webapi import GeminiClient
        from gemini_webapi.constants import GRPC
        from gemini_webapi.types import RPCData
        from gemini_webapi.utils import extract_json_from_response

        if version('gemini-webapi') != '2.1.1' or not isinstance(client, GeminiClient):
            raise ValueError('Unsupported SDK')
        if not client._running or client.client is None or not client._check_account_status():
            raise ValueError('Inactive account')

        # 2.1.1's batch decorator can close and reinitialize the client after
        # HTTP failures. Retain the SDK's transport but perform a single call
        # with its explicit live-session and account checks above.
        rpc = GRPC.GET_USAGE_INFO
        async with asyncio.timeout(10):
            reply = await GeminiClient._batch_execute.__wrapped__(
                client, [RPCData(rpcid=rpc, payload='[]')],
                source_path='/usage', close_on_error=False, allow_redirects=False,
            )
        rows = extract_json_from_response(reply.text)
        matches = [row for row in rows if isinstance(row, list) and len(row) > 2 and row[1] == rpc]
        if len(matches) != 1 or not client._running or not client._check_account_status():
            raise ValueError('Missing usage response')
        row = matches[0]
        if len(row) > 5 and row[5] not in (None, [], [0]):
            raise ValueError('Usage request rejected')
        usage = _normalize(json.loads(row[2]))
        checked = time.time_ns() // 1_000_000
        return {**usage, 'checkedAt': checked, 'expiresAt': checked + 15_000}
    except Exception:
        # Provider or transport exceptions may contain session information.
        # Keep raw exceptions and responses outside the public error surface.
        pass
    raise UsageUnavailable('Gemini Apps usage unavailable; an active authorized SDK session and both usage windows are required.')
