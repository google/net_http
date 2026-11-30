# Build context: repository root. Tag/pin the resulting image digest per experiment.
FROM python:3.13-slim-bookworm AS builder
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential cmake git ninja-build ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY web-stream/cpp/ web-stream/cpp/
COPY web-stream/python/ web-stream/python/
ENV CMAKE_BUILD_PARALLEL_LEVEL=4
RUN python -m pip wheel --no-deps --wheel-dir /wheels ./web-stream/python

FROM python:3.13-slim-bookworm
COPY --from=builder /wheels/ /wheels/
RUN python -m pip install --no-cache-dir /wheels/*.whl && rm -rf /wheels
COPY web-stream/python/benchmark/runner.py /benchmark/runner.py
COPY web-stream/python/benchmark/webstream.py /benchmark/transport.py
ENTRYPOINT ["python", "/benchmark/runner.py", "--adapter", "/benchmark/transport.py"]
