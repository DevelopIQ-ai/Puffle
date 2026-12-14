/** A script may run 300 seconds, so the relay and its preview port outlive it by two minutes. */
export const RELAY_TTL_SECONDS = 420;

/** VM-side byte relay. The provider endpoint and credentials never enter this process. */
export const CLOUD_BROWSER_RELAY_SOURCE = String.raw`
import asyncio
import contextlib
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
from websockets.asyncio.server import serve

root = Path(sys.argv[1])
peers = {}
ready = asyncio.Event()
finished = asyncio.Event()

async def connection(ws):
    role = ws.request.path
    if role not in ("/runtime", "/browser") or role in peers:
        await ws.close(code=1008)
        return
    peers[role] = ws
    if len(peers) == 2:
        ready.set()
    try:
        # Waiting for the other peer must also notice a disconnected runtime.
        waiter = asyncio.create_task(ready.wait())
        closed = asyncio.create_task(ws.wait_closed())
        done, pending = await asyncio.wait((waiter, closed), return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        if closed in done:
            return
        other = peers["/browser" if role == "/runtime" else "/runtime"]
        async for message in ws:
            if not isinstance(message, str):
                break
            await other.send(message)
    finally:
        finished.set()

async def main():
    loop = asyncio.get_running_loop()
    loop.add_signal_handler(signal.SIGTERM, finished.set)
    async with serve(connection, "0.0.0.0", 0, max_size=16 * 1024 * 1024,
                     max_queue=4, write_limit=65536, close_timeout=1) as server:
        (root / "port").write_text(str(server.sockets[0].getsockname()[1]))
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(finished.wait(), timeout=${String(RELAY_TTL_SECONDS)})
        for peer in list(peers.values()):
            await peer.close()

try:
    asyncio.run(main())
finally:
    # Harness detaches its daemon; stopping the relay alone does not reap it.
    try:
        subprocess.run(["/opt/puffle/browser-harness/.venv/bin/browser-harness", "--reload"],
                       env=os.environ, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30, check=True)
    except Exception:
        # Keep daemon ownership evidence if cleanup could not finish.
        pass
    else:
        shutil.rmtree(root, ignore_errors=True)
`;
