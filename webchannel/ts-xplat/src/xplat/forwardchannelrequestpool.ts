/** Copyright The Closure Library Authors. SPDX-License-Identifier: Apache-2.0
 * Port of java/.../xplat/ForwardChannelRequestPool.java; browser differences are marked JS. */
import {List, RequestSet, Support} from './support.js';
import type {QueuedMap} from './wire.js';
import type {ChannelRequest} from './channelrequest.js';
export interface CompletionCallback {onComplete(request: ChannelRequest): void}
export class ForwardChannelRequestPool {

  // Browser protocol detection is supplied by Support.

  static readonly MAX_POOL_SIZE: number = 10;

  private maxPoolSizeConfigured: number;
  private maxSize: number;
  private requestPool: RequestSet<ChannelRequest> | null = null;
  private request: ChannelRequest | null = null;

  private pendingMessages: List<QueuedMap>;

  constructor(maxPoolSize: number, support: Support) {
    if (maxPoolSize <= 0) {
      this.maxPoolSizeConfigured = ForwardChannelRequestPool.MAX_POOL_SIZE;
    } else {
      this.maxPoolSizeConfigured = maxPoolSize;
    }

    // JS: browsers begin with one HTTP/1 slot; Java assumes multiplexing.
    this.maxSize = support.isMultiplexed() ? this.maxPoolSizeConfigured : 1;

    this.requestPool = null;

    if (this.maxSize > 1) {
      this.requestPool = new RequestSet();
    }

    this.request = null;

    this.pendingMessages = new List();
  }

  public applyClientProtocol(clientProtocol: string): void {
    // JS: imported_src/forwardchannelrequestpool.js applyClientProtocol.
    if (this.requestPool !== null) return;
    if (clientProtocol.includes('spdy') || clientProtocol.includes('quic') || clientProtocol.includes('h2')) {
      this.maxSize = this.maxPoolSizeConfigured;
      this.requestPool = new RequestSet();
      if (this.request !== null) {
        this.addRequest(this.request);
        this.request = null;
      }
    }
  }

  public isFull(): boolean {
    if (this.request != null) {
      return true;
    }

    if (this.requestPool != null) {
      return this.requestPool.size >= this.maxSize;
    }

    return false;
  }

  public getMaxSize(): number {
    return this.maxSize;
  }

  public getRequestCount(): number {
    if (this.request != null) {
      return 1;
    }

    if (this.requestPool != null) {
      return this.requestPool.size;
    }

    return 0;
  }

  public hasRequest(req: ChannelRequest): boolean {
    if (this.request != null) {
      return this.request == req;
    }

    if (this.requestPool != null) {
      return this.requestPool.contains(req);
    }

    return false;
  }

  public addRequest(req: ChannelRequest): void {
    if (this.requestPool != null) {
      this.requestPool.add(req);
    } else {
      this.request = req;
    }
  }

  public removeRequest(req: ChannelRequest): boolean {
    if (this.request != null && this.request == req) {
      this.request = null;
      return true;
    }

    if (this.requestPool != null && this.requestPool.contains(req)) {
      this.requestPool.remove(req);
      return true;
    }

    return false;
  }

  public cancel(): void {
    this.pendingMessages = this.getPendingMessages();

    if (this.request != null) {
      this.request.cancel();
      this.request = null;
      return;
    }

    let localRequestPool = this.requestPool;
    if (localRequestPool != null && !localRequestPool.isEmpty()) {
      for (const req of localRequestPool) {
        req.cancel();
      }
      localRequestPool.clear();
    }
  }

  public hasPendingRequest(): boolean {
    return (this.request != null) || (this.requestPool != null && !this.requestPool.isEmpty());
  }

  public getPendingMessages(): List<QueuedMap> {
    let result = new List<QueuedMap>();
    result.addAll(this.pendingMessages);

    if (this.request != null) {
      result.addAll(this.request.getPendingMessages());
      return result;
    }

    if (this.requestPool != null && !this.requestPool.isEmpty()) {
      for (const req of this.requestPool) {
        result.addAll(req.getPendingMessages());
      }
      return result;
    }

    return result;
  }

  public addPendingMessages(messages: List<QueuedMap>): void {
    this.pendingMessages.addAll(messages);
  }

  public clearPendingMessages(): void {
    this.pendingMessages.clear();
  }

  public forceComplete(callback: CompletionCallback): boolean {
    if (this.request != null) {
      this.request.cancel();
      callback.onComplete(this.request);
      return true;
    }

    if (this.requestPool != null && !this.requestPool.isEmpty()) {
      for (const req of this.requestPool) {
        req.cancel();
        callback.onComplete(req);
      }
      return true;
    }

    return false;
  }

}
