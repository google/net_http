/** Copyright The Closure Library Authors. SPDX-License-Identifier: Apache-2.0
 * Java WebChannelBase.Handler, lifted out because TS has no nested classes. */
import {ErrorEnum, type WebChannelBase} from './webchannelbase.js';
import type {ChannelRequest} from './channelrequest.js';
import type {QueuedMap} from './wire.js';
import type {List, StringMap} from './support.js';
export class WebChannelHandler {
  channelHandleMultipleArrays(_channel: WebChannelBase, _data: List<unknown>): void {}
  okToMakeRequest(_channel: WebChannelBase): ErrorEnum { return ErrorEnum.OK; }
  channelOpened(_channel: WebChannelBase): void {}
  channelHandleArray(_channel: WebChannelBase, _data: unknown, _text: string): void {}
  channelSuccess(_channel: WebChannelBase, _request: ChannelRequest): void {}
  channelError(_channel: WebChannelBase, _error: ErrorEnum): void {}
  channelClosed(_channel: WebChannelBase, _pending: List<QueuedMap> | null, _undelivered: List<QueuedMap> | null): void {}
  getAdditionalParams(_channel: WebChannelBase): StringMap<string, string> | null { return null; }
  isActive(_channel: WebChannelBase): boolean { return true; }
  correctHostPrefix(prefix: string | null): string | null { return prefix; }
  badMapError(_channel: WebChannelBase, _data: unknown): void {}
}
