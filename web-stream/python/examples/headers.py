"""Pass application authentication headers to a local server."""

import asyncio

from web_stream import connect, serve


async def authenticate(conn):
    headers = dict(conn.request_headers)
    if headers.get(b"authorization") != b"Bearer trial-token":
        return  # Close the established stream without delivering application data.
    await conn.send("authenticated")


async def main():
    async with serve(authenticate, "127.0.0.1", 0) as server:
        async with connect(f"webstream://127.0.0.1:{server.port}",
                           additional_headers={"Authorization": "Bearer trial-token"}) as conn:
            print(await conn.recv())


if __name__ == "__main__":
    asyncio.run(main())
