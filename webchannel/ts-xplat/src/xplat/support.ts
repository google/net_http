/** Copyright The Closure Library Authors. SPDX-License-Identifier: Apache-2.0
 * Dependency boundary corresponding to Java xplat/Support.java. */
import type {ChannelError} from './channelerror.js';
import {List, StringBuilder, StringMap} from '../support/collections.js';
export {List, StringBuilder, StringMap, RequestSet, LiveStringMap} from '../support/collections.js';
export {ChannelEvent, EventTarget} from '../support/events.js';
export {Stat as RequestStat, ServerReachability} from '../support/requeststats.js';

export abstract class Uri { abstract toString(): string; }
export abstract class UriBuilder {
  abstract addQueryParameter(name: string, value: string): this;
  abstract getAuthority(): string;
  abstract getUri(): Uri;
  abstract clone(): UriBuilder;
  abstract toString(): string;
  // JS: browser host-prefix and port-override support.
  abstract withHostPrefix(prefix: string | null): this;
  abstract withPort(port: number | null): this;
}
export abstract class UrlEncoder { abstract encode(data: unknown): string; }
export abstract class Debugger {
  disableRedact(): void {}
  isEnabled(): boolean { return true; }
  abstract info(text: string): void;
  debug(text: string): void { this.info(text); }
  abstract warning(text: string): void;
  abstract dumpException(error: unknown, message: string): void;
  abstract severe(text: string): void;
  abstract assertCondition(condition: boolean, text: string): void;
  httpRequest(verb: string, uri: UriBuilder, id: string, attempt: number, postData: string | null): void {
    if (this.isEnabled()) this.debug(`HTTP REQ (${id}) [attempt ${attempt}]: ${verb}\n${uri}\n${postData}`);
  }
  httpChannelResponseMetaData(verb: string | null, uri: UriBuilder | null, id: string, attempt: number, readyState: RequestReadyState, status: number): void {
    if (this.isEnabled()) this.debug(`HTTP RESP (${id}) [attempt ${attempt}]: ${verb}\n${uri}\n${readyState} ${status}`);
  }
  httpChannelResponseText(id: string, text: StringBuilder | null, desc: string | null): void {
    if (this.isEnabled()) this.debug(`HTTP TEXT (${id}): ${text}${desc ?? ''}`);
  }
}
export interface RequestReadyStateChangeHandler {onReadyStateChangeEvent(request: HttpRequest): void}
export enum RequestReadyState {UNINITIALIZED, LOADING, LOADED, INTERACTIVE, COMPLETE}
export enum RequestErrorCode {NO_ERROR, ACCESS_DENIED, FILE_NOT_FOUND, FF_SILENT_ERROR, CUSTOM_ERROR, EXCEPTION, HTTP_ERROR, ABORT, TIMEOUT, OFFLINE}
export abstract class HttpRequest {
  private handler: RequestReadyStateChangeHandler | null = null;
  setReadyStateChangeHandler(handler: RequestReadyStateChangeHandler | null): void { this.handler = handler; }
  getReadyStateChangeHandler(): RequestReadyStateChangeHandler | null { return this.handler; }
  protected notifyReadyStateChange(): void { this.handler?.onReadyStateChangeEvent(this); }
  abstract getResponseHeader(name: string): string | null;
  abstract getAllResponseHeadersForDebugging(): Map<string, string>;
  abstract drainResponseText(buffer: StringBuilder | null): void;
  abstract getReadyState(): RequestReadyState;
  abstract getLastErrorCode(): RequestErrorCode;
  abstract getStatus(): number;
  abstract send(uri: UriBuilder, verb: string, postData: string | null, headers: StringMap<string, string> | null): void;
  abstract abort(): void;
  isStreamingResponse(): boolean { return false; }
}
export interface TimeoutHandler {onTimeout(): void}
export interface Throttle {fire(): void; dispose(): void}
export enum RequestChannelType {FORWARD_CHANNEL, BACK_CHANNEL}
export class FailureRecoveryContext {
  private error: ChannelError | null = null;
  private numAttempts = 0;
  private channelType: RequestChannelType | null = null;
  getError(): ChannelError | null { return this.error; }
  setError(error: ChannelError | null): void { this.error = error; }
  getNumAttempts(): number { return this.numAttempts; }
  setNumAttempts(value: number): void { this.numAttempts = value; }
  getRequestChannelType(): RequestChannelType | null { return this.channelType; }
  setRequestChannelType(value: RequestChannelType): void { this.channelType = value; }
}
export abstract class JsonDecoder {
  abstract decodeArray(data: string, maxDepth: number): List<unknown>;
  abstract unwrap(data: unknown): unknown;
  abstract isJsonObjectAndHasKey(value: unknown, key: string): boolean;
  abstract get(value: unknown, key: string): unknown;
  abstract getAnyKey(value: unknown): string | null;
  abstract getJsonObjectFromJsonObject(value: unknown, key: string): unknown;
  abstract getIntFromJsonObject(value: unknown, key: string): number;
  abstract getStringMapFromJsonObject(value: unknown, key: string): StringMap<string, string>;
}
// Retained Java extension points; protocol v8 does not currently use Base64.
export abstract class JsonEncoder {}
export abstract class Base64Encoder { abstract encode(data: Uint8Array): string; }
export abstract class Base64Decoder { abstract decode(data: string): Uint8Array; }
export abstract class Support {
  abstract newUriBuilder(uri: Uri | string): UriBuilder;
  abstract getDebugger(): Debugger;
  abstract newHttpRequest(): HttpRequest;
  abstract newNetworkRequest(uri: UriBuilder | null): {request: HttpRequest; uri: UriBuilder};
  abstract getUrlEncoder(): UrlEncoder;
  abstract getJsonDecoder(): JsonDecoder;
  getJsonEncoder(): JsonEncoder { throw new Error('not needed for now'); }
  abstract getBase64Encoder(): Base64Encoder;
  abstract getBase64Decoder(): Base64Decoder;
  // JS: JSON encoding, time, randomness, scheduling and environment are also injected.
  abstract stringify(value: unknown): string | undefined;
  abstract now(): number;
  abstract random(): number;
  abstract setTimeout(handler: TimeoutHandler, timeout: number, context?: FailureRecoveryContext): unknown;
  abstract clearTimeout(timer: unknown): void;
  abstract run(handler: TimeoutHandler): unknown;
  // JS goog.async.Throttle: leading call, then one trailing call per interval.
  newThrottle(handler: TimeoutHandler, interval: number): Throttle {
    let timer: unknown = null;
    let pending = false;
    const throttle: Throttle = {
      fire: () => {
        if (timer !== null) { pending = true; return; }
        timer = this.setTimeout({onTimeout: () => {
          timer = null;
          if (pending) { pending = false; throttle.fire(); }
        }}, interval);
        handler.onTimeout();
      },
      dispose: () => {
        if (timer !== null) this.clearTimeout(timer);
        timer = null;
        pending = false;
      },
    };
    return throttle;
  }
  abstract isMultiplexed(): boolean;
  abstract sendTerminate(uri: UriBuilder): void;
  abstract parseChunkSize(text: string): number;
  notifyStatEvent(_event: number): void {}
  notifyServerReachabilityEvent(_event: number): void {}
  notifyTimingEvent(_size: number, _rtt: number, _retries: number): void {}
  onStartExecution(): void {}
  onEndExecution(): void {}
}
