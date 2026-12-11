/** Copyright The Closure Library Authors. SPDX-License-Identifier: Apache-2.0
 * Self-contained implementations of the xplat dependency boundary. */
import {Support, Uri, UriBuilder, UrlEncoder, JsonDecoder, Debugger, HttpRequest,
  RequestReadyState, RequestErrorCode, List, StringMap, StringBuilder,
  Base64Encoder, Base64Decoder, type TimeoutHandler, type FailureRecoveryContext} from '../xplat/support.js';
import {notifyStatEvent, notifyTimingEvent, notifyServerReachabilityEvent} from './requeststats.js';
import type {WebChannelOptions} from '../types.js';

class BrowserUri extends Uri {
  constructor(private readonly value: string) { super(); }
  toString(): string { return this.value; }
}
class BrowserUriBuilder extends UriBuilder {
  private readonly url: URL;
  constructor(value: string) {
    super();
    // JS createDataUri: relative input is a root path, including literal ?/#.
    // Parsing it as a URL relative to the document changes the endpoint.
    if (!/^(?:[a-zA-Z][\w+.-]*:)?\/\//.test(value) && globalThis.location) {
      const location = globalThis.location;
      const encodedPath = encodeURI(value).replace(/[?#]/g, character => '%' + character.charCodeAt(0).toString(16))
        .replace(/%25([0-9a-f]{2})/gi, '%$1');
      value = location.protocol + '//' + location.hostname + (location.port ? ':' + location.port : '')
        + (encodedPath.startsWith('/') ? '' : '/') + encodedPath;
    }
    this.url = new URL(value, globalThis.location?.href);
    this.url.hash = '';
  }
  addQueryParameter(name: string, value: string): this { this.url.searchParams.set(name, value); return this; }
  getAuthority(): string { return this.url.host; }
  getUri(): Uri { return new BrowserUri(this.toString()); }
  clone(): UriBuilder { return new BrowserUriBuilder(this.toString()); }
  toString(): string { return this.url.toString(); }
  withHostPrefix(prefix: string | null): this {
    if (prefix) this.url.hostname = prefix + '.' + this.url.hostname;
    return this;
  }
  withPort(port: number | null): this { if (port !== null) this.url.port = String(port); return this; }
}
class BrowserUrlEncoder extends UrlEncoder {
  encode(value: unknown): string { return encodeURIComponent(String(value)); }
}
class BrowserJsonDecoder extends JsonDecoder {
  decodeArray(text: string, maxDepth: number): List<unknown> {
    const value: unknown = JSON.parse(text);
    if (!Array.isArray(value)) throw new Error('Expected a WebChannel JSON array');
    const convert = (data: unknown, depth: number): unknown => Array.isArray(data) && depth > 0
      ? new List(data.map(item => convert(item, depth - 1))) : data;
    return convert(value, maxDepth) as List<unknown>;
  }
  unwrap(data: unknown): unknown {
    return data instanceof List ? [...data].map(value => this.unwrap(value)) : data;
  }
  isJsonObjectAndHasKey(data: unknown, key: string): boolean {
    return data !== null && typeof data === 'object' && Object.prototype.hasOwnProperty.call(data, key);
  }
  get(data: unknown, key: string): unknown { return (data as Record<string, unknown>)[key]; }
  getAnyKey(data: unknown): string | null { return Object.keys(data as object)[0] ?? null; }
  getJsonObjectFromJsonObject(data: unknown, key: string): unknown { return this.get(data, key); }
  getIntFromJsonObject(data: unknown, key: string): number {
    const value = this.get(data, key);
    if (typeof value !== 'number') throw new TypeError('Expected a JSON number');
    return value;
  }
  getStringMapFromJsonObject(data: unknown, key: string): StringMap<string, string> {
    return new StringMap(Object.entries(this.get(data, key) as Record<string, unknown>).map(([name, value]) => [name, String(value)]));
  }
}
/** Silent by default; replace through Support to enable/redact application logs. */
class BrowserDebugger extends Debugger {
  override isEnabled(): boolean { return false; }
  info(_text: string): void {}
  warning(_text: string): void {}
  dumpException(_error: unknown, _message: string): void {}
  severe(_text: string): void {}
  assertCondition(condition: boolean, message: string): void { if (!condition) throw new Error(message); }
}

/** Adapter for HTTP only: all framing, watchdogs and session state stay in xplat. */
class BrowserHttpRequest extends HttpRequest {
  private state = RequestReadyState.UNINITIALIZED;
  private error = RequestErrorCode.NO_ERROR;
  private status = 0;
  private headers = new Map<string, string>();
  private pendingText = '';
  private stopped = false;
  private xhr?: XMLHttpRequest;
  private controller?: AbortController;
  private reader?: ReadableStreamDefaultReader<Uint8Array>;
  constructor(private readonly options: WebChannelOptions, private readonly headersOnly = false) { super(); }
  getResponseHeader(name: string): string | null { return this.headers.get(name.toLowerCase()) ?? null; }
  getAllResponseHeadersForDebugging(): Map<string, string> { return new Map(this.headers); }
  drainResponseText(buffer: StringBuilder | null): void { buffer?.append(this.pendingText); this.pendingText = ''; }
  override isStreamingResponse(): boolean { return !!this.options.useFetchStreams && !this.options.xmlHttpFactory; }
  getReadyState(): RequestReadyState { return this.state; }
  getLastErrorCode(): RequestErrorCode { return this.error; }
  getStatus(): number { return this.status; }
  send(uri: UriBuilder, verb: string, postData: string | null, headers: StringMap<string, string> | null): void {
    const values = Object.fromEntries(headers ?? []);
    try {
      if (this.options.useFetchStreams && !this.options.xmlHttpFactory) void this.sendFetch(uri, verb, postData, values);
      else this.sendXhr(uri, verb, postData, values);
    } catch { this.fail(RequestErrorCode.EXCEPTION); }
  }
  private fail(error: RequestErrorCode): void {
    if (this.stopped) return;
    this.error = error;
    this.status = 0;
    this.state = RequestReadyState.COMPLETE;
    this.notifyReadyStateChange();
  }
  private readHeaders(xhr: XMLHttpRequest): void {
    if (typeof xhr.getAllResponseHeaders === 'function') {
      for (const line of xhr.getAllResponseHeaders().split(/\r?\n/)) {
        const colon = line.indexOf(':');
        if (colon > 0) this.headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
      }
    } else {
      for (const name of ['X-Client-Wire-Protocol', 'X-HTTP-Session-Id', 'X-HTTP-Initial-Response']) {
        const value = xhr.getResponseHeader(name);
        if (value !== null) this.headers.set(name.toLowerCase(), value);
      }
    }
  }
  private sendXhr(uri: UriBuilder, verb: string, postData: string | null, headers: Record<string, string>): void {
    const xhr = this.options.xmlHttpFactory?.createInstance() ?? new XMLHttpRequest();
    this.xhr = xhr;
    let offset = 0;
    xhr.onreadystatechange = () => {
      if (this.stopped || xhr.readyState < 2) return;
      this.state = xhr.readyState;
      this.status = xhr.status;
      this.readHeaders(xhr);
      if (xhr.readyState >= 3) {
        const text = xhr.responseText;
        this.pendingText += text.slice(offset);
        offset = text.length;
      }
      this.notifyReadyStateChange();
    };
    xhr.onerror = () => this.fail(RequestErrorCode.HTTP_ERROR);
    xhr.ontimeout = () => this.fail(RequestErrorCode.TIMEOUT);
    xhr.onabort = () => this.fail(RequestErrorCode.ABORT);
    xhr.open(verb, uri.toString(), true);
    xhr.withCredentials = !!this.options.supportsCrossDomainXhr;
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.send(postData);
  }
  private async sendFetch(uri: UriBuilder, method: string, body: string | null, headers: Record<string, string>): Promise<void> {
    this.controller = new AbortController();
    try {
      const response = await fetch(uri.toString(), {method, body, headers,
        credentials: this.options.supportsCrossDomainXhr ? 'include' : 'same-origin', signal: this.controller.signal});
      if (this.stopped) return;
      this.status = response.status;
      this.headers = new Map(response.headers.entries());
      this.state = this.headersOnly ? RequestReadyState.COMPLETE : RequestReadyState.LOADED;
      this.notifyReadyStateChange();
      if (this.headersOnly) return;
      if (this.stopped) return;
      if (response.body) {
        const reader = response.body.getReader();
        this.reader = reader;
        const decoder = new TextDecoder();
        try {
          while (!this.stopped) {
            const {value, done} = await reader.read();
            if (this.stopped) return;
            this.pendingText += done ? decoder.decode() : decoder.decode(value, {stream: true});
            if (done) break;
            this.state = RequestReadyState.INTERACTIVE;
            this.notifyReadyStateChange();
          }
        } finally {
          if (this.stopped) await reader.cancel().catch(() => {});
          reader.releaseLock();
          if (this.reader === reader) this.reader = undefined;
        }
      }
      if (this.stopped) return;
      this.state = RequestReadyState.COMPLETE;
      this.notifyReadyStateChange();
    } catch { this.fail(RequestErrorCode.HTTP_ERROR); }
  }
  abort(): void {
    this.stopped = true;
    if (this.xhr) {
      this.xhr.onreadystatechange = this.xhr.onerror = this.xhr.ontimeout = this.xhr.onabort = null;
      this.xhr.abort();
      this.xhr = undefined;
    }
    void this.reader?.cancel().catch(() => {});
    this.reader = undefined;
    this.controller?.abort();
    this.controller = undefined;
  }
}

// JS netutils.js: default connectivity test uses Image, not channel HTTP.
class ImageNetworkRequest extends HttpRequest {
  private image?: HTMLImageElement;
  private state = RequestReadyState.UNINITIALIZED;
  private status = 0;
  getResponseHeader(): null { return null; }
  getAllResponseHeadersForDebugging(): Map<string, string> { return new Map(); }
  drainResponseText(): void {}
  getReadyState(): RequestReadyState { return this.state; }
  getLastErrorCode(): RequestErrorCode { return RequestErrorCode.NO_ERROR; }
  getStatus(): number { return this.status; }
  send(uri: UriBuilder): void {
    const complete = (ok: boolean): void => {
      this.status = ok ? 200 : 0;
      this.state = RequestReadyState.COMPLETE;
      this.notifyReadyStateChange();
    };
    if (typeof Image === 'undefined') { complete(false); return; }
    const image = new Image();
    this.image = image;
    image.onload = () => complete(true);
    image.onerror = image.onabort = () => complete(false);
    image.src = uri.toString();
  }
  abort(): void {
    if (this.image) this.image.onload = this.image.onerror = this.image.onabort = null;
    this.image = undefined;
  }
}

class BrowserBase64Encoder extends Base64Encoder {
  encode(data: Uint8Array): string {
    let binary = '';
    for (const byte of data) binary += String.fromCharCode(byte);
    return btoa(binary);
  }
}
class BrowserBase64Decoder extends Base64Decoder {
  decode(data: string): Uint8Array { return Uint8Array.from(atob(data), value => value.charCodeAt(0)); }
}

type Timer = {cancelled: boolean; native?: ReturnType<typeof setTimeout>};
export class BrowserSupport extends Support {
  private readonly debugger = new BrowserDebugger();
  private readonly encoder = new BrowserUrlEncoder();
  private readonly decoder = new BrowserJsonDecoder();
  constructor(private readonly options: WebChannelOptions = {}) { super(); }
  newUriBuilder(uri: Uri | string): UriBuilder { return new BrowserUriBuilder(String(uri)); }
  getDebugger(): Debugger { return this.debugger; }
  newHttpRequest(): HttpRequest { return new BrowserHttpRequest(this.options); }
  newNetworkRequest(uri: UriBuilder | null): {request: HttpRequest; uri: UriBuilder} {
    // JS netutils.js: default image versus configured Fetch ping, with HTTPS
    // outside HTTP pages. Keep these host decisions outside the state machine.
    const value = new URL(uri?.toString() ?? '//www.google.com/images/cleardot.gif', globalThis.location?.href ?? 'https://localhost/');
    if (globalThis.location?.protocol !== 'http:') value.protocol = 'https:';
    const unique = new BrowserUriBuilder(value.toString()).addQueryParameter('zx', this.random().toString(36).slice(2));
    return {request: uri === null ? new ImageNetworkRequest() : new BrowserHttpRequest({useFetchStreams: true}, true), uri: unique};
  }
  getUrlEncoder(): UrlEncoder { return this.encoder; }
  getJsonDecoder(): JsonDecoder { return this.decoder; }
  getBase64Encoder(): Base64Encoder { return new BrowserBase64Encoder(); }
  getBase64Decoder(): Base64Decoder { return new BrowserBase64Decoder(); }
  stringify(value: unknown): string | undefined { return JSON.stringify(value); }
  now(): number { return Date.now(); }
  random(): number { return Math.random(); }
  setTimeout(handler: TimeoutHandler, timeout: number, _context?: FailureRecoveryContext): unknown {
    const timer: Timer = {cancelled: false};
    timer.native = setTimeout(() => { if (!timer.cancelled) handler.onTimeout(); }, timeout);
    return timer;
  }
  clearTimeout(value: unknown): void {
    const timer = value as Timer;
    timer.cancelled = true;
    clearTimeout(timer.native);
  }
  run(handler: TimeoutHandler): unknown {
    const timer: Timer = {cancelled: false};
    queueMicrotask(() => { if (!timer.cancelled) handler.onTimeout(); });
    return timer;
  }
  isMultiplexed(): boolean {
    // JS forwardchannelrequestpool.js environment test, behind Support.
    if (typeof PerformanceNavigationTiming !== 'undefined') {
      const entries = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
      return entries.length > 0 && ['hq', 'h2'].includes(entries[0].nextHopProtocol);
    }
    const chrome = (globalThis as typeof globalThis & {chrome?: {loadTimes?: () => {wasFetchedViaSpdy?: boolean}}}).chrome;
    return !!chrome?.loadTimes?.().wasFetchedViaSpdy;
  }
  parseChunkSize(text: string): number {
    const size = Number(text);
    if (Number.isNaN(size)) throw new Error('Invalid chunk length');
    return size;
  }
  override notifyStatEvent(stat: number): void { notifyStatEvent(stat); }
  override notifyTimingEvent(size: number, rtt: number, retries: number): void { notifyTimingEvent(size, rtt, retries); }
  override notifyServerReachabilityEvent(event: number): void { notifyServerReachabilityEvent(event); }
  sendTerminate(uri: UriBuilder): void {
    uri.addQueryParameter('zx', this.random().toString(36).slice(2));
    try { if (globalThis.navigator?.sendBeacon?.(uri.toString(), '')) return; } catch { /* fallback */ }
    if (typeof Image !== 'undefined') {
      const image = new Image();
      image.src = uri.toString();
    } else if (this.options.xmlHttpFactory || (!this.options.useFetchStreams && typeof XMLHttpRequest !== 'undefined')) {
      try {
        const xhr = this.options.xmlHttpFactory?.createInstance() ?? new XMLHttpRequest();
        xhr.open('GET', uri.toString(), true);
        xhr.send();
      } catch { /* termination is best effort */ }
    } else if (typeof fetch !== 'undefined') {
      void fetch(uri.toString(), {keepalive: true,
        credentials: this.options.supportsCrossDomainXhr ? 'include' : 'same-origin'}).catch(() => {});
    }
  }
}
