"""Offline checks of the protocol between src/aimode.js and the AI Mode worker."""

import json
import os
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import aimode
from vault import Failure

REQUEST = dict(accountId="a", action="search", query="光合作用的主要产物是什么")


def run(line):
    """The worker as Node starts it: the request on stdin, the reply on stdout."""
    done = subprocess.run([sys.executable, "-I", str(Path(aimode.__file__))], input=line.encode("utf-8"),
                          capture_output=True, timeout=60, env=dict(os.environ), check=True)
    return [json.loads(part) for part in done.stdout.decode("utf-8").splitlines()]


class ProtocolTests(unittest.TestCase):
    def test_the_transport_is_not_there_and_nothing_is_announced(self):
        [reply] = run(json.dumps(REQUEST, ensure_ascii=False) + "\n")
        self.assertFalse(reply["ok"])
        self.assertEqual((reply["error"]["code"], reply["error"]["remoteState"]), ("NOT_IMPLEMENTED", "notStarted"))

    def test_what_is_not_a_request_is_refused(self):
        for line in ["", "x\n", "[]\n", *(json.dumps({**REQUEST, **change}) + "\n"
                     for change in [dict(action="generate"), dict(query=" "), dict(accountId=None)])]:
            [reply] = run(line)
            self.assertEqual(reply["error"]["code"], "INVALID_REQUEST", line)

    def test_a_failure_after_sending_is_not_taken_for_unsent(self):
        def breaks(request, announce):
            announce()
            raise RuntimeError("lost")
        sent = []
        with patch.object(aimode, "search", breaks):
            reply = aimode.process(REQUEST, lambda: sent.append(True))
        self.assertEqual((reply["error"]["code"], reply["error"]["remoteState"]), ("WORKER_ERROR", "unknown"))
        self.assertEqual(sent, [True])
        with patch.object(aimode, "search", lambda *_: (_ for _ in ()).throw(Failure("LOGIN_REQUIRED", "x"))):
            self.assertEqual(aimode.process(REQUEST)["error"]["remoteState"], "notStarted")


if __name__ == "__main__":
    unittest.main()
