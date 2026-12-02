/**
 * Copyright The Closure Library Authors.
 * SPDX-License-Identifier: Apache-2.0
 * Adapted from imported_src/wire.js.
 */
import type {MessageMap} from './types.js';

export const CHANNEL_VERSION = 8;
export const RAW_DATA_KEY = '__data__';

export class QueuedMap {
  constructor(readonly mapId: number, readonly map: MessageMap, readonly rawString?: string) {}
  getRawDataSize(): number | undefined {
    const value = this.map instanceof Map ? this.map.get(RAW_DATA_KEY) : this.map[RAW_DATA_KEY];
    return typeof value === 'string' ? value.length : undefined;
  }
}
