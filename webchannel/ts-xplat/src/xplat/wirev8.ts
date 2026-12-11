/** Copyright The Closure Library Authors. SPDX-License-Identifier: Apache-2.0
 * Port of java/.../xplat/WireV8.java; browser differences are marked JS. */
import {Support, List, StringMap, StringBuilder} from './support.js';
import type {JsonDecoder} from './support.js';
import type {QueuedMap, BadMessageHandler} from './wire.js';
export class WireV8 {
  private support: Support;

  constructor(support: Support) {
    this.support = support;
  }

  public encodeMessage(message: StringMap<string, unknown>, buffer: List<string>, prefix: string): void {
    let prefix_field = prefix == null ? "" : prefix;
    try {
      for (const key of message.keySet()) {
        buffer.add(prefix_field + key + "=" + this.support.getUrlEncoder().encode(
            // JS: unlike Java's serialized-string-only API, object values use JSON.
            message.get(key) !== null && ['object', 'function'].includes(typeof message.get(key))
              ? this.support.stringify(message.get(key)) : message.get(key)));
      }
    } catch (ex) {
      buffer.add(prefix + "type=" + this.support.getUrlEncoder().encode("_badmap"));
      throw ex;
    }
  }

  public encodeMessageQueue(messageQueue: List<QueuedMap>, count: number, badMessageHandler: BadMessageHandler): string {
    let offset = -1;
    while (true) {
      let buffer = new List<string>();
      buffer.add("count=" + count);
      if (offset == -1) {
        if (count > 0) {
          offset = messageQueue.get(0).mapId;
          buffer.add("ofs=" + offset);
        } else {
          offset = 0;
        }
      } else {
        buffer.add("ofs=" + offset);
      }

      let done = true;
      for (let i = 0; i < count; i++) {
        let mapId = messageQueue.get(i).mapId;
        let map = messageQueue.get(i).map;
        mapId -= offset;
        if (mapId < 0) {
          offset = Math.max(0, messageQueue.get(i).mapId - 100);
          done = false;
          continue;
        }
        try {
          this.encodeMessage(map, buffer, "req" + mapId + '_');
        } catch (ex) {
          if (badMessageHandler != null) {
            badMessageHandler.onBadMessage(map);
          }
        }
      }

      if (done) {
        let sb = new StringBuilder();
        for (const item of buffer) {
          if (sb.length() == 0) {
            sb.append(item);
          } else {
            sb.append("&").append(item);
          }
        }

        return sb.toString();
      }
    }
  }

  public decodeMessage(messageText: string, arrayLevel: number): List<unknown> {
    const jsonDecoder: JsonDecoder = this.support.getJsonDecoder();
    return jsonDecoder.decodeArray(messageText, arrayLevel);
  }
}
