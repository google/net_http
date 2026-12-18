/**
 * Copyright The Closure Library Authors.
 * SPDX-License-Identifier: Apache-2.0
 * Native HTTP and framing replacement for imported_src/channelrequest.js.
 */
import type {Headers, WebChannelOptions} from './types.js';
import type {Support, Uri, HttpRequest, ScheduledTask} from './support.js';
import type {QueuedMap} from './wire.js';
import {ServerReachability, Stat} from './support/requeststats.js';

export enum RequestError {
  STATUS = 0, NO_DATA = 1, TIMEOUT = 2, UNKNOWN_SESSION_ID = 3, BAD_DATA = 4,
}
export interface RequestObserver {
  onHeaders(request: ChannelRequest): void;
  onChunk(request: ChannelRequest, chunk: string): void;
  onFirstByte(request: ChannelRequest): void;
  onComplete(request: ChannelRequest): void;
}

/** Chunk lengths count JavaScript UTF-16 code units, not UTF-8 bytes. */
export class ChunkDecoder {
  private buffer = '';
  private received = false;
  push(text: string, onChunk: (chunk: string) => void, isActive = () => true): void {
    this.received ||= text.length > 0;
    this.buffer += text;
    while (isActive() && this.buffer.length > 0) {
      const newline = this.buffer.indexOf('\n');
      if (newline === -1) return;
      const header = this.buffer.slice(0, newline);
      // Reject negative/fractional/infinite sizes instead of looping or slicing backwards.
      if (!/^\d+$/.test(header)) throw new Error('Invalid WebChannel chunk length');
      const size = Number(header);
      if (!Number.isSafeInteger(size)) throw new Error('Invalid WebChannel chunk length');
      const end = newline + 1 + size;
      if (end > this.buffer.length) return;
      const chunk = this.buffer.slice(newline + 1, end);
      this.buffer = this.buffer.slice(end);
      onChunk(chunk);
    }
  }
  finish(): 'ok' | 'empty' | 'incomplete' {
    return this.buffer.length ? 'incomplete' : this.received ? 'ok' : 'empty';
  }
}

export class ChannelRequest {
  readonly startTime: number;
  readonly messages: QueuedMap[];
  status = -1;
  error: RequestError | null = null;
  successful = false;
  initialResponseDecoded = false;
  responseHeaders: Record<string, string> = {};
  private readonly decoder = new ChunkDecoder();
  private http?: HttpRequest;
  private timer?: ScheduledTask;
  private timeoutMs: number;
  private stopped = false;
  private headersReceived = false;
  private firstByte = false;

  constructor(
    readonly id: string | number,
    readonly attempt: number,
    readonly body: string | null,
    messages: QueuedMap[],
    private readonly observer: RequestObserver,
    private readonly options: WebChannelOptions,
    private readonly support: Support,
    timeoutMs = 45_000,
  ) {
    this.startTime = support.now();
    this.messages = messages;
    this.timeoutMs = timeoutMs;
  }

  start(url: Uri, headers: Headers): void {
    const uri = url.clone();
    uri.setParameter('zx', this.support.random().toString(36).slice(2) + this.support.now().toString(36));
    uri.setParameter('t', String(this.attempt));
    const requestHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) requestHeaders[key] = String(value);
    if (this.body !== null) requestHeaders['Content-Type'] = 'application/x-www-form-urlencoded';
    this.armTimeout();
    this.support.notifyServerReachabilityEvent(ServerReachability.REQUEST_MADE);
    try {
      const http = this.support.newHttpRequest(this.options, {
        onResponse: (status, responseHeaders) => {
          if (this.stopped) return;
          this.status = status;
          if (responseHeaders) {
            this.responseHeaders = responseHeaders;
            if (status === 200) this.headersReady();
          }
        },
        onData: text => this.receive(text),
        onComplete: text => {
          if (this.stopped) return;
          if (this.status === 200) this.finish();
          else this.rejectStatus(text);
        },
        onError: error => this.fail(error === 'timeout' ? RequestError.TIMEOUT : RequestError.STATUS),
      });
      this.http = http;
      http.send(uri, this.body, requestHeaders);
    } catch {
      this.fail(RequestError.STATUS);
    }
  }

  getHeader(name: string): string | null {
    return this.responseHeaders[name.toLowerCase()] ?? null;
  }
  resetTimeout(timeoutMs?: number): void {
    if (timeoutMs !== undefined) this.timeoutMs = timeoutMs;
    this.armTimeout();
  }
  cancel(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.cleanup();
  }
  private armTimeout(): void {
    this.timer?.cancel();
    if (this.stopped) return;
    this.timer = this.support.schedule(() => {
      this.support.notifyStatEvent(Stat.REQUEST_TIMEOUT);
      this.fail(RequestError.TIMEOUT);
    }, this.timeoutMs);
  }
  private headersReady(): void {
    if (this.headersReceived || this.stopped) return;
    this.headersReceived = true;
    this.observer.onHeaders(this);
  }
  private receive(text: string): void {
    if (this.stopped || text.length === 0) return;
    this.armTimeout();
    if (!this.firstByte) {
      this.firstByte = true;
      this.observer.onFirstByte(this);
    }
    try {
      this.decoder.push(text, chunk => {
        this.observer.onChunk(this, chunk);
        this.support.notifyServerReachabilityEvent(ServerReachability.BACK_CHANNEL_ACTIVITY);
      }, () => !this.stopped);
    } catch {
      this.fail(RequestError.BAD_DATA);
    }
  }
  private finish(): void {
    if (this.stopped) return;
    const result = this.decoder.finish();
    if (result !== 'ok') {
      this.fail(result === 'empty' ? RequestError.NO_DATA : RequestError.BAD_DATA,
                result === 'empty' ? Stat.REQUEST_NO_DATA : Stat.REQUEST_INCOMPLETE_DATA);
      return;
    }
    this.successful = true;
    this.stopped = true;
    this.support.notifyServerReachabilityEvent(ServerReachability.REQUEST_SUCCEEDED);
    this.cleanup();
    this.observer.onComplete(this);
  }
  fail(error: RequestError, stat?: number): void {
    if (this.stopped) return;
    this.error = error;
    this.stopped = true;
    const event = stat ?? (error === RequestError.UNKNOWN_SESSION_ID ? Stat.REQUEST_UNKNOWN_SESSION_ID
      : error === RequestError.BAD_DATA ? Stat.REQUEST_BAD_DATA
      : error === RequestError.STATUS ? Stat.REQUEST_BAD_STATUS : undefined);
    if (event !== undefined) this.support.notifyStatEvent(event);
    this.support.notifyServerReachabilityEvent(this.status > 0 ? ServerReachability.REQUEST_SUCCEEDED : ServerReachability.REQUEST_FAILED);
    this.cleanup();
    this.observer.onComplete(this);
  }
  private rejectStatus(text: string): void {
    this.fail(this.status === 400 && text.includes('Unknown SID')
      ? RequestError.UNKNOWN_SESSION_ID : RequestError.STATUS);
  }
  private cleanup(): void {
    this.timer?.cancel();
    this.timer = undefined;
    this.http?.abort();
    this.http = undefined;
  }
}
