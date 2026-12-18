/** Copyright The Closure Library Authors. SPDX-License-Identifier: Apache-2.0 */
import type {WebChannelOptions} from './types.js';

/** Host services used by the JS-based protocol implementation. */
export interface Support {
  /** Resolve an endpoint synchronously; strip fragments and preserve the adapter's URL policy. */
  newUri(value: string): Uri;
  /** Create without callbacks; callbacks may begin when HttpRequest.send is called. */
  newHttpRequest(options: WebChannelOptions, observer: HttpObserver): HttpRequest;
  now(): number;
  random(): number;
  parseJson(text: string): unknown;
  stringifyJson(value: unknown): string | undefined;
  encodeUriComponent(value: string): string;
  /** Always asynchronous. Omitting delay queues a microtask; cancel is idempotent. */
  schedule(callback: () => void, delay?: number): ScheduledTask;
  isMultiplexed(): boolean;
  sendTerminate(uri: Uri, options: WebChannelOptions): void;
  testNetwork(url?: string): void;
  notifyStatEvent(stat: number): void;
  notifyTimingEvent(size: number, rtt: number, retries: number): void;
  notifyServerReachabilityEvent(reachability: number): void;
}

export interface ScheduledTask {cancel(): void}

/** Mutable request URI. Clones must be independent of the original. */
export interface Uri {
  clone(): Uri;
  /** Replace an existing parameter of this name. */
  setParameter(name: string, value: string): void;
  setHostPrefix(prefix: string): void;
  toString(): string;
}

/** Report response before data/completion. Text is decoded UTF-16, before framing. */
export interface HttpObserver {
  /** Headers are supplied once available; names must be lowercase. */
  onResponse(status: number, headers?: Record<string, string>): void;
  onData(text: string): void;
  /** Non-200 responses supply their error body here, without onData calls. */
  onComplete(errorText: string): void;
  onError(error: 'status' | 'timeout'): void;
}

export interface HttpRequest {
  /** May call the observer synchronously. Null body means GET, otherwise POST. */
  send(uri: Uri, body: string | null, headers: Record<string, string>): void;
  /** Detach callbacks and release HTTP/stream resources. Safe after completion. */
  abort(): void;
}
