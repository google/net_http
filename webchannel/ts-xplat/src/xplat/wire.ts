/** Copyright The Closure Library Authors. SPDX-License-Identifier: Apache-2.0 */
import {StringMap} from './support.js';
export const LATEST_CHANNEL_VERSION = 8;
export const RAW_DATA_KEY = '__data__';
export class QueuedMap {
  constructor(public mapId: number, public map: StringMap<string, unknown>, public context: unknown = null) {}
  getRawDataSize(): number {
    const value = this.map.get(RAW_DATA_KEY);
    return typeof value === 'string' ? value.length : -1;
  }
}
export interface BadMessageHandler {onBadMessage(message: unknown): void}
