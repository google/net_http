/** Copyright The Closure Library Authors. SPDX-License-Identifier: Apache-2.0 */
import type {HttpRequest, UriBuilder} from './support.js';
import type {ChannelRequest} from './channelrequest.js';
import type {ConnectionState} from './connectionstate.js';
import type {WireV8} from './wirev8.js';
import type {StringBuilder} from './support.js';
export interface Channel {
  createHttpRequest(): HttpRequest;
  onRequestComplete(request: ChannelRequest): void;
  isClosed(): boolean;
  onRequestData(request: ChannelRequest, text: string): void;
  onFirstByteReceived(request: ChannelRequest, text: StringBuilder): void;
  isActive(): boolean;
  getForwardChannelUri(path: string): UriBuilder;
  getBackChannelUri(path: string): UriBuilder;
  createDataUri(path: string, overridePort: number | null): UriBuilder;
  getConnectionState(): ConnectionState;
  setHttpSessionIdParam(name: string): void;
  getHttpSessionIdParam(): string | null;
  setHttpSessionId(id: string): void;
  getHttpSessionId(): string | null;
  getWireCodec(): WireV8;
}
