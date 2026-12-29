"""Entry point of one reserved Resenha worker. Spawned only by the room host.

fd 3 carries host -> worker frames and fd 4 carries worker -> host frames.
stdout/stderr stay free for logs and never carry control frames or tickets.
Configuration comes from the host environment, never from the pipes.
"""

import asyncio
import os
import sys
from uuid import UUID

from livekit import api

from .worker import serve_voice


async def pipes():
    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader(limit=1 << 20)
    await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), os.fdopen(3, "rb", 0))
    transport, protocol = await loop.connect_write_pipe(
        lambda: asyncio.StreamReaderProtocol(asyncio.StreamReader()), os.fdopen(4, "wb", 0))
    return reader, asyncio.StreamWriter(transport, protocol, None, loop)


async def main(room_id):
    if str(UUID(room_id)) != room_id:
        raise SystemExit(2)
    sys.path.insert(0, os.environ["RESENHA_DIR"])
    import server  # noqa: E402 - Resenha, imported once per dedicated process

    key, secret = os.environ["LIVEKIT_API_KEY"], os.environ["LIVEKIT_API_SECRET"]
    reader, writer = await pipes()
    async with api.LiveKitAPI(os.environ["LIVEKIT_HTTP_URL"], key, secret) as lk:
        await serve_voice(reader, writer, room_id=room_id, server=server, lk=lk,
                          url=os.environ["LIVEKIT_PUBLIC_URL"], key=key, secret=secret)


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1]))
