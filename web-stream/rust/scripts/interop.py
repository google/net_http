#!/usr/bin/env python3
"""Optional bidirectional smoke test against an already-built Python package."""
import argparse
import asyncio
import pathlib
import sys


async def main(args):
    sys.path.insert(0, str(args.python_package.resolve()))
    from web_stream import connect, serve, ConnectionClosedOK

    async def echo(connection):
        try:
            while True:
                message = await connection.recv_message()
                if message.opcode == 1:
                    await connection.send_text(message.data.decode())
                elif message.opcode == 2:
                    await connection.send_binary(message.data)
                elif message.opcode == 3:
                    await connection.send_metadata(message.data)
                else:
                    raise AssertionError(message.opcode)
        except ConnectionClosedOK:
            pass

    async with serve(echo, "127.0.0.1", 0) as server:
        client = await asyncio.create_subprocess_exec(
            str(args.binaries / "exchange"), f"http://127.0.0.1:{server.port}/interop",
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await client.communicate()
        assert client.returncode == 0, stderr.decode()
        assert stdout.strip() == b"exchange ok"
        print("Rust client -> Python/C++ server: text, binary, metadata, half-close passed")

    server = await asyncio.create_subprocess_exec(
        str(args.binaries / "echo_server"), stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    try:
        address = (await server.stdout.readline()).decode().strip()
        assert address, (await server.stderr.read()).decode()
        async with connect(f"http://{address}/interop") as client:
            for opcode, payload in [(1, "hello 日本語".encode()), (2, b"\0\xff"), (3, b"metadata")]:
                if opcode == 1:
                    await client.send_text(payload.decode())
                elif opcode == 2:
                    await client.send_binary(payload)
                else:
                    await client.send_metadata(payload)
                received = await client.recv_message()
                assert (received.opcode, received.data) == (opcode, payload)
            await client.write_eof()
            try:
                await client.recv_message()
                raise AssertionError("expected clean EOF")
            except ConnectionClosedOK:
                pass
        server.stdin.write(b"\n")
        await server.stdin.drain()
        await server.wait()
        assert server.returncode == 0, (await server.stderr.read()).decode()
        print("Python/C++ client -> Rust server: text, binary, metadata, half-close passed")
    finally:
        if server.returncode is None:
            server.kill()
            await server.wait()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--python-package", type=pathlib.Path, required=True,
                        help="directory containing the already-built web_stream package")
    parser.add_argument("--binaries", type=pathlib.Path, required=True)
    arguments = parser.parse_args()
    asyncio.run(asyncio.wait_for(main(arguments), 30))
