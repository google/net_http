/** Copyright The Closure Library Authors. SPDX-License-Identifier: Apache-2.0 */
import type {Support, Uri, HttpObserver, HttpRequest, ScheduledTask} from '../support.js';
import type {WebChannelOptions} from '../types.js';
import {testNetwork} from './netutils.js';
import {notifyStatEvent, notifyTimingEvent, notifyServerReachabilityEvent} from './requeststats.js';

class BrowserUri implements Uri {
  private readonly url: URL;
  constructor(value: string) {
    this.url = new URL(value, globalThis.location?.href);
    this.url.hash = '';
  }
  clone(): Uri { return new BrowserUri(this.toString()); }
  setParameter(name: string, value: string): void { this.url.searchParams.set(name, value); }
  setHostPrefix(prefix: string): void { this.url.hostname = prefix + '.' + this.url.hostname; }
  toString(): string { return this.url.toString(); }
}

/** Browser dependencies only; framing, deadlines and retries belong to the core. */
export class BrowserSupport implements Support {
  newUri(value: string): Uri { return new BrowserUri(value); }
  newHttpRequest(options: WebChannelOptions, observer: HttpObserver): HttpRequest {
    return new BrowserHttpRequest(options, observer);
  }
  now(): number { return Date.now(); }
  random(): number { return Math.random(); }
  parseJson(text: string): unknown { return JSON.parse(text); }
  stringifyJson(value: unknown): string | undefined { return JSON.stringify(value); }
  encodeUriComponent(value: string): string { return encodeURIComponent(value); }
  schedule(callback: () => void, delay?: number): ScheduledTask {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = (): void => { if (!cancelled) callback(); };
    if (delay === undefined) queueMicrotask(run);
    else timer = setTimeout(run, delay);
    return {cancel() { cancelled = true; clearTimeout(timer); }};
  }
  isMultiplexed(): boolean {
    const navigation = globalThis.performance?.getEntriesByType?.('navigation')[0];
    return !!navigation && 'nextHopProtocol' in navigation &&
      /^(h2|h3|hq)$/.test(String(navigation.nextHopProtocol));
  }
  notifyStatEvent(stat: number): void { notifyStatEvent(stat); }
  notifyTimingEvent(size: number, rtt: number, retries: number): void { notifyTimingEvent(size, rtt, retries); }
  notifyServerReachabilityEvent(reachability: number): void { notifyServerReachabilityEvent(reachability); }
  testNetwork(url?: string): void { testNetwork(url); }
  /** Termination is best effort and must not keep a channel's timers alive. */
  sendTerminate(uri: Uri, options: WebChannelOptions): void {
    uri.setParameter('zx', this.random().toString(36).slice(2));
    const url = uri.toString();
    try {
      if (globalThis.navigator?.sendBeacon?.(url, '')) return;
    } catch { /* fall through to the next transport */ }
    if (typeof Image !== 'undefined') {
      const image = new Image();
      image.src = url;
    } else if (options.xmlHttpFactory || (!options.useFetchStreams && typeof XMLHttpRequest !== 'undefined')) {
      try {
        const xhr = options.xmlHttpFactory?.createInstance() ?? new XMLHttpRequest();
        xhr.open('GET', url, true);
        xhr.send();
      } catch { /* closing must still complete locally */ }
    } else if (typeof fetch !== 'undefined') {
      void fetch(url, {keepalive: true,
        credentials: options.supportsCrossDomainXhr ? 'include' : 'same-origin'}).catch(() => {});
    }
  }
}

class BrowserHttpRequest implements HttpRequest {
  private stopped = false;
  private xhr?: XMLHttpRequest;
  private controller?: AbortController;
  private reader?: ReadableStreamDefaultReader<Uint8Array>;
  constructor(private readonly options: WebChannelOptions, private readonly observer: HttpObserver) {}
  send(uri: Uri, body: string | null, headers: Record<string, string>): void {
    if (this.options.useFetchStreams && !this.options.xmlHttpFactory) {
      void this.sendFetch(uri, body, headers);
    } else {
      this.sendXhr(uri, body, headers);
    }
  }
  abort(): void {
    this.stopped = true;
    if (this.xhr) {
      const xhr = this.xhr;
      this.xhr = undefined;
      xhr.onreadystatechange = xhr.onerror = xhr.ontimeout = xhr.onabort = null;
      xhr.abort();
    }
    void this.reader?.cancel().catch(() => {});
    this.reader = undefined;
    this.controller?.abort();
    this.controller = undefined;
  }
  private sendXhr(uri: Uri, body: string | null, headers: Record<string, string>): void {
    const xhr = this.options.xmlHttpFactory?.createInstance() ?? new XMLHttpRequest();
    this.xhr = xhr;
    let offset = 0;
    let headersReceived = false;
    xhr.onreadystatechange = () => {
      if (this.stopped || xhr.readyState < 2) return;
      if (xhr.status === 200) {
        const responseHeaders = headersReceived ? undefined : this.readXhrHeaders(xhr);
        headersReceived = true;
        this.observer.onResponse(xhr.status, responseHeaders);
        if (this.stopped) return;
        if (xhr.readyState >= 3) {
          const text = xhr.responseText;
          this.observer.onData(text.slice(offset));
          offset = text.length;
        }
        if (xhr.readyState === 4) this.observer.onComplete('');
      } else {
        this.observer.onResponse(xhr.status, xhr.readyState === 4 ? this.readXhrHeaders(xhr) : undefined);
        if (xhr.readyState === 4) this.observer.onComplete(xhr.responseText);
      }
    };
    xhr.onerror = () => this.observer.onError('status');
    xhr.ontimeout = () => this.observer.onError('timeout');
    xhr.onabort = () => this.observer.onError('status');
    xhr.open(body === null ? 'GET' : 'POST', uri.toString(), true);
    xhr.withCredentials = !!this.options.supportsCrossDomainXhr;
    for (const [key, value] of Object.entries(headers)) xhr.setRequestHeader(key, value);
    xhr.send(body);
  }
  private readXhrHeaders(xhr: XMLHttpRequest): Record<string, string> {
    const headers: Record<string, string> = {};
    // Enumerate only CORS-visible headers to avoid unsafe-header probes.
    if (typeof xhr.getAllResponseHeaders !== 'function') {
      for (const name of ['X-Client-Wire-Protocol', 'X-HTTP-Session-Id', 'X-HTTP-Initial-Response']) {
        const value = xhr.getResponseHeader(name);
        if (value !== null) headers[name.toLowerCase()] = value;
      }
    } else {
      for (const line of xhr.getAllResponseHeaders().split(/\r?\n/)) {
        const colon = line.indexOf(':');
        if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
      }
    }
    return headers;
  }
  private async sendFetch(uri: Uri, body: string | null, headers: Record<string, string>): Promise<void> {
    this.controller = new AbortController();
    try {
      const response = await fetch(uri.toString(), {
        method: body === null ? 'GET' : 'POST', body, headers,
        credentials: this.options.supportsCrossDomainXhr ? 'include' : 'same-origin',
        signal: this.controller.signal,
      });
      if (this.stopped) return;
      this.observer.onResponse(response.status, Object.fromEntries(response.headers.entries()));
      if (response.status !== 200) {
        const text = await response.text();
        if (!this.stopped) this.observer.onComplete(text);
        return;
      }
      if (this.stopped) return;
      if (response.body) {
        const reader = response.body.getReader();
        this.reader = reader;
        try {
          const decoder = new TextDecoder();
          while (!this.stopped) {
            const {value, done} = await reader.read();
            if (this.stopped) return;
            if (done) {
              this.observer.onData(decoder.decode());
              break;
            }
            this.observer.onData(decoder.decode(value, {stream: true}));
          }
        } finally {
          if (this.stopped) await reader.cancel().catch(() => {});
          reader.releaseLock();
          if (this.reader === reader) this.reader = undefined;
        }
      }
      if (!this.stopped) this.observer.onComplete('');
    } catch {
      if (!this.stopped) this.observer.onError('status');
    }
  }
}
