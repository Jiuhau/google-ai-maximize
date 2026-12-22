import json
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock

from gemini_webapi import GeminiClient
from gemini_webapi.constants import AccountStatus, GRPC

# `direct.quota` must resolve whether the tests start at the repository root or inside direct/.
sys.path.append(str(Path(__file__).resolve().parents[1]))
from direct.quota import UsageUnavailable, observe_usage


def sample(overage=None):
    return [2, [[100, 0.25, 1, [[1800000000]]], [200, 0.75, 2], [9, None, 3]], overage]


def response(body, rejection=None):
    return SimpleNamespace(status_code=200, text=json.dumps([
        ['wrb.fr', GRPC.GET_USAGE_INFO, json.dumps(body), None, None, rejection]
    ]))


class UsageTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.client = GeminiClient()
        self.client._running = True
        self.client.client = SimpleNamespace(post=AsyncMock())
        self.post = self.client.client.post

    async def test_sdk_transport_and_normalization(self):
        for overage, expected in [(False, True), (True, False), (None, None), (0, None)]:
            with self.subTest(overage=overage):
                self.post.reset_mock()
                self.post.return_value = response(sample(overage))
                result = await observe_usage(self.client)
                self.assertEqual(result['windows'], [
                    {'kind': '5h', 'remainingPercent': 75, 'resetAt': '2027-01-15T08:00:00+00:00'},
                    {'kind': 'week', 'remainingPercent': 25},
                ])
                self.assertIs(result['paidFallbackDisabled'], expected)
                self.assertEqual(result['expiresAt'] - result['checkedAt'], 15000)
                self.post.assert_awaited_once()
                kwargs = self.post.await_args.kwargs
                self.assertEqual(kwargs['params']['rpcids'], GRPC.GET_USAGE_INFO)
                self.assertEqual(kwargs['params']['source-path'], '/usage')
                self.assertEqual(json.loads(kwargs['data']['f.req'])[0][0][1], '[]')

    async def test_inactive_and_unauthorized(self):
        self.client._running = False
        with self.assertRaises(UsageUnavailable):
            await observe_usage(self.client)
        self.client._running = True
        self.client.account_status = AccountStatus.UNAUTHENTICATED
        with self.assertRaises(UsageUnavailable):
            await observe_usage(self.client)
        self.post.assert_not_awaited()

    async def test_bad_response_and_no_cached_fallback(self):
        self.post.return_value = response(sample())
        await observe_usage(self.client)
        for reply in [response([2, []]), response(sample(), [7]),
                      response([2, [[0, 1.1, 1], [0, 0, 2]]]),
                      response([2, [[0, True, 1], [0, 0, 2]]]),
                      SimpleNamespace(status_code=200, text='invalid'),
                      SimpleNamespace(status_code=403, text='ignored')]:
            self.post.reset_mock()
            self.post.return_value = reply
            with self.assertRaises(UsageUnavailable):
                await observe_usage(self.client)
            self.post.assert_awaited_once()
        self.assertTrue(self.client._running)

    async def test_transport_error_is_redacted(self):
        self.post.side_effect = RuntimeError('synthetic private detail')
        with self.assertRaises(UsageUnavailable) as error:
            await observe_usage(self.client)
        self.assertNotIn('synthetic private detail', str(error.exception))
        self.assertIsNone(error.exception.__context__)
        self.post.assert_awaited_once()
