"""Windows sharing at the standalone Python login boundary. No browser."""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import login
from vault import Failure


@unittest.skipUnless(os.name == "nt", "Windows file sharing")
class Maintenance(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, GAM_HOME=str(self.home)))
        self.enterContext(patch.object(sys, "argv", ["login.py", "--", "fixture"]))
        for stream in (sys.stdin, sys.stdout, sys.stderr):
            self.enterContext(patch.object(stream, "isatty", return_value=True))
        self.enterContext(patch.object(login, "console_input", return_value=True))
        self.file = self.home / "mcp-maintenance.lock"

    def exclusive(self):
        import _winapi
        handle = _winapi.CreateFile(str(self.file), 0xC0000000, 0, 0, 4, 0, 0)
        self.addCleanup(_winapi.CloseHandle, handle)

    def test_update_excludes_standalone_login(self):
        self.exclusive()
        with patch.object(login, "login_locked") as run, self.assertRaises(Failure) as error:
            login.login()
        run.assert_not_called()
        self.assertEqual(error.exception.error["code"], "MAINTENANCE")
        self.assertNotIn(str(self.home), error.exception.error["message"])
        self.assertFalse((self.home / "direct").exists())

    def test_shared_until_exception(self):
        def run(home, args):
            with login.login_lock(home):
                with self.assertRaises(OSError) as error:
                    self.exclusive()
                self.assertEqual(error.exception.winerror, 32)
            with self.assertRaises(OSError):
                self.exclusive()
            raise KeyboardInterrupt

        with patch.object(login, "login_locked", side_effect=run), self.assertRaises(KeyboardInterrupt):
            login.login()
        self.assertEqual(self.file.stat().st_size, 0)
        self.exclusive()
