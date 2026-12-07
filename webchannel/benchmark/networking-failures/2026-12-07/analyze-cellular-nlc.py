#!/usr/bin/env python3
"""Summarize an operator-controlled cellular NLC observation."""
import argparse
import importlib.util
import json
from pathlib import Path


def analyze(folder):
    spec = importlib.util.spec_from_file_location('nlc_analysis', Path(__file__).with_name('analyze-nlc.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    summary = module.analyze(folder)
    result = json.loads((folder / 'result.json').read_text())
    summary.pop('wifiProbeOutcomes', None)
    summary['cellularProbeOutcomes'] = result.get('cellularProbeOutcomes')
    return summary


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('folder', type=Path)
    args = parser.parse_args()
    print(json.dumps(analyze(args.folder), indent=2))
