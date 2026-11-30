"""Prepare a minimal web-stream image context, excluding local builds and VCS."""

import argparse
from pathlib import Path
import shutil


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[2]
    files = {
        "cpp": ["CMakeLists.txt", "src", "cmake", "patches"],
        "python": ["CMakeLists.txt", "pyproject.toml", "README.md", "src", "web_stream"],
        "python/benchmark": ["runner.py", "webstream.py"],
    }
    for directory, names in files.items():
        for name in names:
            if not (root / directory / name).exists():
                parser.error(f"missing {root / directory / name}")
    args.output.mkdir(parents=True, exist_ok=False)
    for directory, names in files.items():
        destination = args.output / "web-stream" / directory
        destination.mkdir(parents=True, exist_ok=True)
        for name in names:
            source = root / directory / name
            if source.is_dir():
                shutil.copytree(source, destination / name, ignore=shutil.ignore_patterns("__pycache__"))
            else:
                shutil.copy2(source, destination / name)
    shutil.copy2(Path(__file__).with_name("Dockerfile"), args.output / "Dockerfile")
    print(args.output)


if __name__ == "__main__":
    main()
