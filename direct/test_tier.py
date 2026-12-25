"""The account tier each request declares, over synthetic HTTP below the real pinned SDK."""

import json
import unittest
from unittest.mock import patch

from curl_cffi.requests import AsyncSession
from gemini_webapi.constants import GRPC
from gemini_webapi.types import AvailableModel

import media
import sdk_bridge
import test_ask
from test_ask import Response, worker


class TierWire(test_ask.FindWire):
    flags = ([], [])  # tier flags and capability flags of the account status

    async def request(self, method, url, **kwargs):
        response = await super().request(method, url, **kwargs)
        if (kwargs.get("params") or {}).get("rpcids") != GRPC.GET_USER_STATUS:
            return response
        rows = json.loads(response.text)
        rows[0][2] = json.dumps(json.loads(rows[0][2]) + list(self.flags))
        return Response(json.dumps(rows))


class TierTests(unittest.TestCase):
    enroll = test_ask.AskTests.enroll
    saved = test_ask.AskTests.saved
    call = test_ask.AskTests.call

    def setUp(self):
        test_ask.AskTests.setUp(self)
        self.wire = TierWire()
        self.wire.cited = False
        self.wire.registry = [[media.AUTO_MODE, "Automatic"]]
        self.enterContext(patch.object(AsyncSession, "request", self.wire.request))

    def test_only_an_ultra_account_the_sdk_takes_for_free_changes(self):
        for flags, expected in ((([38, 48], [2, 198]), (6, 12)), (([8, 0, 38], [2]), (2, 12)),
                                (([], []), (1, 12)), (([38, 48], [2]), (1, 12)),
                                # What the SDK recognizes stays the SDK's.
                                (([8], [198]), (2, 12)), (([], [106, 198]), (3, 12)), (([], [115]), (4, 12)),
                                (([21], [198]), (1, 13)), (([22], []), (2, 13))):
            self.assertEqual(sdk_bridge.tier(*flags), expected, flags)

    def declared(self, *flags):
        self.wire.flags = flags
        reply = self.call("search", operation="search", prompt="问", requestId=f"r{len(self.wire.posts)}")
        self.assertTrue(reply["ok"], reply)
        return json.loads(self.wire.natives[-1][1][media.MODEL_HEADER])[11]

    def test_an_ultra_request_declares_ultra(self):
        self.assertEqual(self.declared([38, 48], [2, 198]), 6)

    def test_a_pro_request_declares_what_it_did(self):
        self.assertEqual(self.declared([8, 0, 38], [2, 197]), 2)

    def test_the_sdk_is_left_as_it_was(self):
        self.declared([38, 48], [198])
        self.assertEqual(AvailableModel.compute_capacity([38, 48], [198]), (1, 12))


if __name__ == "__main__":
    unittest.main()
