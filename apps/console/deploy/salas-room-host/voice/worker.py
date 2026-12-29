"""Private host entry point. The supervisor supplies two dedicated async pipes."""

import asyncio
import json


async def serve(reader, writer, room_id, make_voice):
    # Never log frames. Voice notifies ended only after cleanup of room and mixer.
    ended = asyncio.Event()
    tasks = set()

    async def send(**data):
        frame = json.dumps(dict(runId=room_id, **data), allow_nan=False)
        writer.write((frame + "\n").encode())
        await writer.drain()

    async def left(key):
        await send(left=key)

    async def terminal(ok):
        try:
            await send(ended=True, ok=ok)
        finally:
            ended.set()

    voice = make_voice(left, terminal)

    async def dispatch(message):
        rpc = message["rpc"]
        try:
            output = await voice.call(message)
        except Exception:
            await send(rpc=rpc, ok=False)
        else:
            if not ended.is_set():
                await send(rpc=rpc, ok=True, output=output)

    def complete(task):
        tasks.discard(task)
        if not task.cancelled() and task.exception():
            ended.set()

    terminal_task = asyncio.create_task(ended.wait())
    read = None
    try:
        first = json.loads(await reader.readline())
        if first["runId"] != room_id or first["command"] != "start":
            raise ValueError("reservation mismatch")
        await voice.open()
        await send(rpc=first["rpc"], ok=True)
        while not ended.is_set():
            read = asyncio.create_task(reader.readline())
            await asyncio.wait((read, terminal_task), return_when=asyncio.FIRST_COMPLETED)
            if ended.is_set() or not read.result():
                break
            message = json.loads(read.result())
            if message["runId"] != room_id or message["command"] == "close":
                break
            task = asyncio.create_task(dispatch(message))
            tasks.add(task)
            task.add_done_callback(complete)
    finally:
        if read:
            read.cancel()
        terminal_task.cancel()
        try:
            await voice.close()
        finally:
            remaining = list(tasks)
            for task in remaining:
                task.cancel()
            await asyncio.gather(*remaining, return_exceptions=True)
            writer.close()
            await writer.wait_closed()


async def serve_voice(reader, writer, *, room_id, server, lk, url, key, secret):
    from .resenha import Voice

    await serve(reader, writer, room_id, lambda left, ended: Voice(
        server, lk, url, key, secret, room_id, left, ended))
