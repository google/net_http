/**
 * Copyright The Closure Library Authors.
 * SPDX-License-Identifier: Apache-2.0
 * Adapted from imported_src/wirev8.js.
 */
import type {MessageMap} from './types.js';
import type {QueuedMap} from './wire.js';
import type {Support} from './support.js';

export class WireV8 {
  constructor(private readonly support: Pick<Support, 'parseJson' | 'stringifyJson' | 'encodeUriComponent'>) {}
  encodeMessage(message: MessageMap, buffer: string[], prefix = ''): void {
    try {
      for (const [key, value] of message instanceof Map ? message : Object.entries(message)) {
        const encoded = value !== null && (typeof value === 'object' || typeof value === 'function')
          ? this.support.stringifyJson(value) : value;
        // Keys are protocol field names: the original codec only escapes values.
        buffer.push(prefix + key + '=' + this.support.encodeUriComponent(String(encoded)));
      }
    } catch (error) {
      buffer.push(prefix + 'type=_badmap');
      throw error;
    }
  }
  encodeMessageQueue(queue: readonly QueuedMap[], count: number,
                     badMapHandler?: (map: MessageMap) => void): string {
    let offset = count > 0 ? queue[0].mapId : 0;
    for (;;) {
      const buffer = ['count=' + count];
      if (count > 0) buffer.push('ofs=' + offset);
      let done = true;
      for (let i = 0; i < count; i++) {
        const item = queue[i];
        if (item.mapId < offset) {
          offset = Math.max(0, item.mapId - 100);
          done = false;
          continue;
        }
        try { this.encodeMessage(item.map, buffer, 'req' + (item.mapId - offset) + '_'); }
        catch { badMapHandler?.(item.map); }
      }
      if (done) return buffer.join('&');
    }
  }
  decodeMessage(text: string): unknown[] {
    const value: unknown = this.support.parseJson(text);
    if (!Array.isArray(value)) throw new Error('Expected an array in WebChannel response');
    return value;
  }
}
