"""Public asyncio web-stream API adapter; binary messages, plaintext transport."""

from contextlib import asynccontextmanager
import hashlib
from pathlib import Path
import web_stream
from web_stream import web_stream_ext


def metadata():
    extension = Path(web_stream_ext.__file__)
    return dict(transport="web-stream", wire="binary", tls=False,
                api_source=str(Path(web_stream.__file__).resolve()),
                native_sha256=hashlib.sha256(extension.read_bytes()).hexdigest(),
                python_sources_sha256=hashlib.sha256(b"".join(
                    source.name.encode() + source.read_bytes()
                    for source in sorted(Path(web_stream.__file__).parent.glob("*.py")))).hexdigest())


class Stream:
    def __init__(self, connection):
        self.connection = connection

    async def exchange(self, payload):
        await self.connection.send_binary(payload)
        return await self.connection.recv()


@asynccontextmanager
async def connect(target):
    async with web_stream.connect(f"webstream://{target}") as connection:
        yield Stream(connection)


@asynccontextmanager
async def serve(host, port):
    async def echo(connection):
        async for message in connection:
            await connection.send_binary(message)

    async with web_stream.serve(echo, host, port):
        yield
