/**
 * Copyright The Closure Library Authors.
 * SPDX-License-Identifier: Apache-2.0
 * Adapted from imported_src/forwardchannelrequestpool.js.
 */
import type {ChannelRequest} from './channelrequest.js';
import type {Support} from './support.js';

/** Starts conservatively on HTTP/1 and upgrades after the server handshake. */
export class ForwardChannelRequestPool {
  readonly requests = new Set<ChannelRequest>();
  private limit = 1;
  constructor(private readonly configuredLimit: number, support: Pick<Support, 'isMultiplexed'>) {
    if (support.isMultiplexed()) this.limit = configuredLimit;
  }
  applyClientProtocol(protocol: string): void {
    if (/spdy|quic|h2|h3/i.test(protocol)) this.limit = this.configuredLimit;
  }
  getMaxSize(): number { return this.limit; }
  isFull(): boolean { return this.requests.size >= this.limit; }
}
