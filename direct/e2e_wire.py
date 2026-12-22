"""Test-only worker wrapper copied into a disposable project with synthetic data."""
import asyncio
import json
import os
from pathlib import Path
import secrets
import socket
import sys

from curl_cffi import AsyncCurl, Curl
from curl_cffi.requests import AsyncSession


def deny_network(*args, **kwargs):
    raise AssertionError("Network forbidden in direct integration fixture")


# Windows asyncio creates a loopback socket pair for event-loop wakeups.
# Only the socketpair construction may connect locally. No external sockets.
original_connect = socket.socket.connect
original_pair = socket.socketpair
def local_pair(*args, **kwargs):
    socket.socket.connect = original_connect
    try:
        return original_pair(*args, **kwargs)
    finally:
        socket.socket.connect = deny_network

socket.socketpair = local_pair
socket.socket.connect = deny_network
socket.socket.connect_ex = deny_network
socket.create_connection = deny_network
Curl.perform = deny_network
AsyncCurl.add_handle = deny_network

# This file is only executable in the isolated copy created by e2e.mjs.
assert Path(os.environ["GAM_HOME"]).resolve().parent == Path(__file__).resolve().parents[2]
assert Path(os.environ["GAM_HOME"]).name == "home"
assert Path(__file__).resolve().parents[2].name.startswith(".direct-e2e-")

sys.path.insert(0, str(Path(__file__).resolve().parent))
import worker_impl
sys.modules["worker"] = worker_impl
from test_ask import FindWire
from vault import Vault
import login

wire = FindWire()


async def request(self, method, url, **kwargs):
    from gemini_webapi.constants import Endpoint
    cid = None
    if url == Endpoint.GENERATE:
        native = json.loads(json.loads(kwargs["data"]["f.req"])[1])
        # Search and analysis each start their own conversation; same length keeps framing valid.
        cid = "c_file" if native[0][3] else "c_srch" if "联网" in native[0][0] else None
        wire.cited = cid == "c_srch"

        counter = Path(os.environ["GAM_HOME"]) / "posts.txt"
        with counter.open("a", encoding="utf-8") as stream:
            stream.write("post\n")
    response = await wire.request(method, url, **kwargs)
    if cid:
        response.text = response.text.replace("c_test", cid)
    return response


AsyncSession.request = request

if sys.argv[1:] == ["--enroll-fixture"]:
    vault = Vault("alpha")
    with vault.locked(create=True):
        state = vault.credentials(secrets.token_hex(), secrets.token_hex())
        asyncio.run(login.verify(state), loop_factory=asyncio.SelectorEventLoop)
        vault.save(state)
else:
    worker_impl.main()
