/** Copyright The Closure Library Authors. SPDX-License-Identifier: Apache-2.0
 * Port of java/.../xplat/ChannelRequest.java; browser differences are marked JS. */
import {Support, StringBuilder, StringMap, List, RequestReadyState, RequestErrorCode, RequestStat, ServerReachability} from './support.js';
import type {Debugger, HttpRequest, Uri, UriBuilder, RequestReadyStateChangeHandler, TimeoutHandler, Throttle} from './support.js';
import type {Channel} from './channel.js';
import {QueuedMap} from './wire.js';
import {ChannelError} from './channelerror.js';
import {WebChannelConstants} from '../webchannelconstants.js';
enum RequestType {HTTP_REQUEST, CLOSE_REQUEST}
export class ChannelRequest implements RequestReadyStateChangeHandler, TimeoutHandler {

  static readonly TIMEOUT_MS: number = 45 * 1000;

  // JS: cache busting and browser HTTP are supplied by Support.

  private channel: Channel;
  private channelDebug: Debugger;
  private support: Support;
  private responseText: StringBuilder;

  private retryId: number;
  private rid: string;
  private sid: string;

  private extraHeaders: StringMap<string, string> | null = null;
  private successful: boolean = false;

  private timeout: number;
  private watchDogTimer: unknown | null;
  private watchDogTimeoutTime: number;
  private requestStartTime: number;
  private type: RequestType | null;
  private baseUri: Uri | null;
  private requestUri: UriBuilder | null;
  private postData: string | null;

  private pendingMessages: List<QueuedMap>;

  private httpRequest: HttpRequest | null;

  private chunkStart: number;
  private verb: string | null;
  private lastError: ChannelError | null;
  private lastStatusCode: number;
  private cancelled: boolean;
  private readyStateChangeThrottleMs = 0;
  private readyStateChangeThrottle: Throttle | null = null;
  private receivedResponseData = false;
  private errorResponseHeaders: Record<string, string> | undefined;
  private decodeChunks: boolean;

  private decodeInitialResponse: boolean;
  private initialResponseDecoded: boolean;

  private firstByteReceived: boolean;




  constructor(support: Support, channel: Channel, sessionId: string, requestId: string, retryId: number = 1) {
    this.support = support;
    this.channel = channel;
    this.channelDebug = this.support.getDebugger();
    this.sid = sessionId;
    this.rid = requestId;
    this.retryId = retryId;
    this.timeout = ChannelRequest.TIMEOUT_MS;

    this.extraHeaders = null;
    this.successful = false;

    this.watchDogTimer = null;
    this.watchDogTimeoutTime = 0;
    this.requestStartTime = 0;
    this.type = null;
    this.baseUri = null;
    this.requestUri = null;
    this.postData = null;

    this.pendingMessages = new List();

    this.httpRequest = null;
    this.responseText = new StringBuilder();

    this.chunkStart = 0;
    this.verb = null;

    this.lastError = null;
    this.lastStatusCode = -1;

    this.cancelled = false;
    this.decodeChunks = false;

    this.decodeInitialResponse = false;
    this.initialResponseDecoded = false;

    this.firstByteReceived = false;
  }

  public static createChannelRequest(support: Support, channel: Channel, sessionId: string, requestId: string, retryId: number = 1): ChannelRequest {
    return new ChannelRequest(support, channel, sessionId, requestId, retryId);
  }


  public static supportsHttpStreaming(): boolean {
    return true;
  }

  public setExtraHeaders(extraHeaders: StringMap<string, string> | null): void {
    this.extraHeaders = extraHeaders;
  }

  public setReadyStateChangeThrottle(throttle: number): void { this.readyStateChangeThrottleMs = throttle; }

  public setVerb(verb: string): void {
    this.verb = verb;
  }

  public setTimeout(timeout: number): void {
    this.timeout = timeout;
  }

  public cancel(): void {
    this.cancelled = true;
    this.cleanup();
  }

  public resetTimeout(timeout: number): void {
    if (timeout > 0) {
      this.setTimeout(timeout);
    }
    if (this.watchDogTimer != null) {
      this.cancelWatchDogTimer();
      this.ensureWatchDogTimer();
    }
  }

  public isClosed(): boolean {
    return false;
  }

  public getErrorResponseHeaders(): Record<string, string> | undefined { return this.errorResponseHeaders; }

  public getLastStatusCode(): number {
    return this.lastStatusCode;
  }

  public getSuccess(): boolean {
    return this.successful;
  }

  public getLastError(): ChannelError | null {
    return this.lastError;
  }

  public getSessionId(): string {
    return this.sid;
  }

  public getRequestId(): string {
    return this.rid;
  }

  public getHttpRequest(): HttpRequest | null {
    return this.httpRequest;
  }

  public getPostData(): string | null {
    return this.postData;
  }

  public getRequestStartTime(): number {
    return this.requestStartTime;
  }

  public getResponseText(): StringBuilder {
    return this.responseText;
  }

  public static errorStringFromCode(errorCode: ChannelError | null, statusCode: number): string {
    if (errorCode == null) {
      throw new Error("errorCode is null");
    }
    switch (errorCode) {
      case ChannelError.STATUS:
        return "Non-200 return code (" + statusCode + ")";
      case ChannelError.NO_DATA:
        return "HTTP failure (no data)";
      case ChannelError.TIMEOUT:
        return "HttpConnection timeout";
      default:
        return "Unknown error";
    }
  }

  static readonly INVALID_CHUNK = Symbol();

  static readonly INCOMPLETE_CHUNK_ = Symbol();

  public setPendingMessages(messages: List<QueuedMap>): void {
    this.pendingMessages = messages;
  }

  public getPendingMessages(): List<QueuedMap> {
    return this.pendingMessages;
  }

  public httpPost(uri: Uri, postData: string | null, decodeChunks: boolean): void {
    this.type = RequestType.HTTP_REQUEST;
    this.baseUri = uri;
    this.postData = postData;
    this.decodeChunks = decodeChunks;

    this.sendHttp();
  }

  public httpGet(uri: Uri, decodeChunks: boolean): void {
    this.type = RequestType.HTTP_REQUEST;
    this.baseUri = uri;
    this.postData = null;
    this.decodeChunks = decodeChunks;

    this.sendHttp();
  }

  private sendHttp(): void {
    this.requestStartTime = this.support.now();
    this.ensureWatchDogTimer();

    let localBaseUri = this.baseUri;
    if (localBaseUri == null) {
      throw new Error("baseUri is null");
    }

    // JS: channelrequest.js sendXmlHttp_ adds a unique URL before attempt t.
    this.requestUri = this.support.newUriBuilder(localBaseUri)
        .addQueryParameter('zx', this.support.random().toString(36).slice(2) + this.support.now().toString(36))
        .addQueryParameter('t', String(this.retryId));
    let localRequestUri = this.requestUri;
    if (localRequestUri == null) {
      throw new Error("requestUri is null");
    }

    this.chunkStart = 0;

    this.httpRequest = this.channel.createHttpRequest();
    let localHttpRequest = this.httpRequest;
    if (localHttpRequest == null) {
      throw new Error("httpRequest is null");
    }

    localHttpRequest.setReadyStateChangeHandler(this);
    if (this.readyStateChangeThrottleMs > 0) {
      this.readyStateChangeThrottle = this.support.newThrottle({onTimeout: () => {
        if (this.httpRequest !== null) this.processReadyStateChange(this.httpRequest);
      }}, this.readyStateChangeThrottleMs);
    }

    let headers = new StringMap<string, string>();
    if (this.extraHeaders != null) {
      headers.putAll(this.extraHeaders);
    }

    let localVerb = this.verb;
    if (this.postData != null) {
      if (localVerb == null) {
        localVerb = "POST";
      }
      headers.put("Content-Type", "application/x-www-form-urlencoded");
      localHttpRequest.send(localRequestUri, localVerb, this.postData, headers);
    } else {
      localVerb = "GET";
      localHttpRequest.send(localRequestUri, localVerb, null, headers);
    }
    this.verb = localVerb;

    this.support.notifyServerReachabilityEvent(ServerReachability.REQUEST_MADE);
    this.channelDebug.httpRequest(localVerb, localRequestUri, this.rid, this.retryId, this.postData);
  }

  public onReadyStateChangeEvent(request: HttpRequest): void {
    // JS: throttle INTERACTIVE notifications only; COMPLETE bypasses throttling.
    if (request === this.httpRequest && request.getReadyState() === RequestReadyState.INTERACTIVE && this.readyStateChangeThrottle) {
      this.readyStateChangeThrottle.fire();
    } else this.processReadyStateChange(request);
  }

  private processReadyStateChange(request: HttpRequest): void {
    this.support.onStartExecution();

    try {
      if (request == this.httpRequest) {
        this.httpRequest.drainResponseText(this.responseText);
        this.onReadyStateChanged();
      } else {
        this.channelDebug.warning("Called back with an unexpected http request");
      }
    } catch (ex) {
      this.channelDebug.debug("Failed call to onReadyStateChangeEvent.");
      if (this.responseText.length() > 0) {
        if (this.channelDebug.isEnabled()) {
          this.channelDebug.dumpException(ex, "ResponseText: " + this.responseText);
        }
      } else {
        this.channelDebug.dumpException(ex, "No response text");
      }
    } finally {
      this.support.onEndExecution();
    }
  }

  private onReadyStateChanged(): void {
    let localHttpRequest = this.httpRequest;
    if (localHttpRequest == null) {
      throw new Error("httpRequest is null");
    }

    let readyState = localHttpRequest.getReadyState();
    let errorCode = localHttpRequest.getLastErrorCode();
    let statusCode = localHttpRequest.getStatus();

    if (readyState < RequestReadyState.INTERACTIVE
        || (readyState == RequestReadyState.INTERACTIVE
            && this.responseText.length() == 0)) {
      return;
    }

    if (!this.cancelled
        && readyState == RequestReadyState.COMPLETE
        && errorCode != RequestErrorCode.ABORT) {
      if (errorCode == RequestErrorCode.TIMEOUT || statusCode <= 0) {
        this.support.notifyServerReachabilityEvent(ServerReachability.REQUEST_FAILED);
      } else {
        this.support.notifyServerReachabilityEvent(ServerReachability.REQUEST_SUCCEEDED);
      }
    }

    this.cancelWatchDogTimer();

    let status = localHttpRequest.getStatus();
    this.lastStatusCode = status;
    if (this.responseText.length() == 0) {
      if (this.channelDebug.isEnabled()) {
        this.channelDebug.debug(
            "No response text for uri " + this.requestUri + " status " + status);
      }
    }
    this.successful = (status == 200);

    this.channelDebug.httpChannelResponseMetaData(
        this.verb, this.requestUri, this.rid, this.retryId, readyState, status);

    if (!this.successful) {
      // JS: preserve backend error headers before aborting HTTP.
      this.errorResponseHeaders = Object.fromEntries(localHttpRequest.getAllResponseHeadersForDebugging());
      if (status == 400 && this.responseText.indexOf("Unknown SID") > 0) {
        this.lastError = ChannelError.UNKNOWN_SESSION_ID;
        this.support.notifyStatEvent(RequestStat.REQUEST_UNKNOWN_SESSION_ID);
        this.channelDebug.warning("XMLHTTP Unknown SID (" + this.rid + ")");
      } else {
        this.lastError = ChannelError.STATUS;
        this.support.notifyStatEvent(RequestStat.REQUEST_BAD_STATUS);
        this.channelDebug.warning("XMLHTTP Bad status " + status + " (" + this.rid + ")");
      }
      this.cleanup();
      this.dispatchFailure();
      return;
    }

    if (this.shouldCheckInitialResponse()) {
      let initialResponse = this.getInitialResponse();
      if (initialResponse != null) {
        this.channelDebug.httpChannelResponseText(
            this.rid, initialResponse,
            "Initial handshake response via "
                + WebChannelConstants.X_HTTP_INITIAL_RESPONSE);
        this.initialResponseDecoded = true;
        this.safeOnRequestData(initialResponse);
      } else {
        this.successful = false;
        this.lastError = ChannelError.UNKNOWN_SESSION_ID;
        this.support.notifyStatEvent(RequestStat.REQUEST_UNKNOWN_SESSION_ID);
        this.channelDebug.severe("XMLHTTP Missing X_HTTP_INITIAL_RESPONSE (" + this.rid + ")");
        this.cleanup();
        this.dispatchFailure();
        return;
      }
    }

    if (this.decodeChunks) {
      this.decodeNextChunks(readyState, this.responseText);
    } else {
      this.channelDebug.httpChannelResponseText(this.rid, this.responseText, null);
      this.safeOnRequestData(this.responseText);
    }

    if (readyState == RequestReadyState.COMPLETE) {
      this.cleanup();
    }

    if (!this.successful) {
      return;
    }

    if (!this.cancelled) {
      if (readyState == RequestReadyState.COMPLETE) {
        this.channel.onRequestComplete(this);
      } else {
        this.successful = false;
        this.ensureWatchDogTimer();
      }
    }
  }

  private shouldCheckInitialResponse(): boolean {
    return this.decodeInitialResponse && !this.initialResponseDecoded;
  }

  private getInitialResponse(): StringBuilder | null {
    let localHttpRequest = this.httpRequest;
    if (localHttpRequest != null) {
      let value =
          localHttpRequest.getResponseHeader(WebChannelConstants.X_HTTP_INITIAL_RESPONSE);
      if (value != null && value.trim().length !== 0) {
        return new StringBuilder(value);
      } else {
        // Java only
        this.channelDebug.severe("Error debugging: Error fetching X_HTTP_INITIAL_RESPONSE header.");
        this.channelDebug.severe("Error debugging: HTTP request URI: " + this.requestUri);
        this.channelDebug.severe(
            "Error debugging: HTTP response headers: "
                + localHttpRequest.getAllResponseHeadersForDebugging());
      }
    }

    return null;
  }

  public isInitialResponseDecoded(): boolean {
    return this.initialResponseDecoded;
  }

  public setDecodeInitialResponse(): void {
    this.decodeInitialResponse = true;
  }

  private decodeNextChunks(readyState: RequestReadyState, responseText: StringBuilder): void {
    let decodeNextChunksSuccessful = true;
    const hasResponseText = responseText.length() > 0;
    this.receivedResponseData ||= hasResponseText;
    while (!this.cancelled && this.chunkStart < this.responseText.length()) {
      let chunkText = this.getNextChunk(responseText);
      if (chunkText == ChannelRequest.INCOMPLETE_CHUNK_) {
        if (readyState == RequestReadyState.COMPLETE) {
          this.lastError = ChannelError.BAD_DATA;
          this.support.notifyStatEvent(RequestStat.REQUEST_INCOMPLETE_DATA);
          decodeNextChunksSuccessful = false;
        }
        this.channelDebug.httpChannelResponseText(this.rid, null, "[Incomplete Response]");
        break;
      } else if (chunkText == ChannelRequest.INVALID_CHUNK) {
        this.lastError = ChannelError.BAD_DATA;
        this.support.notifyStatEvent(RequestStat.REQUEST_BAD_DATA);
        this.channelDebug.httpChannelResponseText(this.rid, responseText, "[Invalid Chunk]");
        decodeNextChunksSuccessful = false;
        break;
      } else {
        let chunkTextBuffer = new StringBuilder(chunkText as string);
        this.channelDebug.httpChannelResponseText(this.rid, chunkTextBuffer, null);
        this.safeOnRequestData(chunkTextBuffer);
      }
    }
    // JS: discard parsed Fetch chunks, preserving partial UTF-16 frames.
    if (this.httpRequest?.isStreamingResponse() && this.chunkStart !== 0) {
      responseText.deletePrefix(this.chunkStart);
      this.chunkStart = 0;
    }
    if (readyState == RequestReadyState.COMPLETE && !this.receivedResponseData) {
      this.lastError = ChannelError.NO_DATA;
      this.support.notifyStatEvent(RequestStat.REQUEST_NO_DATA);
      decodeNextChunksSuccessful = false;
    }
    this.successful = this.successful && decodeNextChunksSuccessful;
    if (!decodeNextChunksSuccessful) {
      this.channelDebug.httpChannelResponseText(
          this.rid, responseText, "[Invalid Chunked Response]");
      this.cleanup();
      this.dispatchFailure();
    } else {
      if (hasResponseText && !this.firstByteReceived) {
        this.firstByteReceived = true;
        this.channel.onFirstByteReceived(this, responseText);
      }
    }
  }

  private getNextChunk(responseText: StringBuilder): string | symbol {
    let sizeStartIndex = this.chunkStart;
    let sizeEndIndex = this.responseText.indexOf("\n", sizeStartIndex);
    if (sizeEndIndex == -1) {
      return ChannelRequest.INCOMPLETE_CHUNK_;
    }

    let sizeAsString = this.responseText.substring(sizeStartIndex, sizeEndIndex);
    let size: number;
    try {
      size = this.support.parseChunkSize(sizeAsString);
    } catch (ex) {
      // Log invalid chunk parsing failures for debugging.
      this.channelDebug.severe(
          "INVALID_CHUNK: responseText: "
              + responseText
              + "%s, index: "
              + sizeStartIndex
              + "-"
              + sizeEndIndex
              + " Exception: "
              + String(ex));
      return ChannelRequest.INVALID_CHUNK;
    }

    let chunkStartIndex = sizeEndIndex + 1;
    if (chunkStartIndex + size > this.responseText.length()) {
      return ChannelRequest.INCOMPLETE_CHUNK_;
    }

    // Only deviation for malicious lengths: stop an otherwise non-advancing loop.
    if (chunkStartIndex + size <= sizeStartIndex) return ChannelRequest.INVALID_CHUNK;
    let chunkText = this.responseText.slice(chunkStartIndex, chunkStartIndex + size);
    this.chunkStart = chunkStartIndex + size;
    return chunkText;
  }

  private safeOnRequestData(data: StringBuilder): void {
    try {
      this.channel.onRequestData(this, data.toString());
      this.support.notifyServerReachabilityEvent(ServerReachability.BACK_CHANNEL_ACTIVITY);
    } catch (ex) {
      this.channelDebug.dumpException(ex, "Error in httprequest callback");
    }
  }

  private dispatchFailure(): void {
    if (this.channel.isClosed() || this.cancelled) {
      return;
    }

    this.channel.onRequestComplete(this);
  }

  private cleanup(): void {
    this.readyStateChangeThrottle?.dispose();
    this.readyStateChangeThrottle = null;
    this.cancelWatchDogTimer();

    if (this.httpRequest != null) {
      this.httpRequest.setReadyStateChangeHandler(null);

      let request = this.httpRequest;
      this.httpRequest = null;
      request.abort();
    }
  }

  private ensureWatchDogTimer(): void {
    this.watchDogTimeoutTime = this.support.now() + this.timeout;

    if (this.watchDogTimer != null) {
      throw new Error("WatchDog timer not null");
    }

    this.watchDogTimer = this.support.setTimeout(this, this.timeout);
  }

  private cancelWatchDogTimer(): void {
    if (this.watchDogTimer != null) {
      this.support.clearTimeout(this.watchDogTimer);
      this.watchDogTimer = null;
    }
  }

  public sendCloseRequest(uri: UriBuilder): void {
    // JS: beacon/image/HTTP termination is best effort; it must not retain watchdogs.
    this.type = RequestType.CLOSE_REQUEST;
    this.baseUri = uri.getUri();
    this.requestUri = uri;
    this.verb = 'GET';
    this.support.sendTerminate(uri);
  }

  public onTimeout(): void {
    this.watchDogTimer = null;
    let now = this.support.now();
    if (now - this.watchDogTimeoutTime >= 0) {
      this.handleTimeout();
    } else {
      this.channelDebug.warning("WatchDog timer called too early");
      this.startWatchDogTimer(this.watchDogTimeoutTime - now);
    }
  }

  private startWatchDogTimer(timeMs: number): void {
    if (this.watchDogTimer != null) {
      throw new Error("WatchDog timer not null");
    }
    this.watchDogTimer = this.support.setTimeout(this, timeMs);
  }

  private handleTimeout(): void {
    if (this.successful) {
      this.channelDebug.severe("Received watchdog timeout even though request loaded successfully");
    }

    let localRequestUri = this.requestUri;
    this.channelDebug.warning("TIMEOUT: " + localRequestUri);

    if (this.type != RequestType.CLOSE_REQUEST) {
      this.support.notifyServerReachabilityEvent(ServerReachability.REQUEST_FAILED);
      this.support.notifyStatEvent(RequestStat.REQUEST_TIMEOUT);
    }

    this.cleanup();

    this.lastError = ChannelError.TIMEOUT;
    this.dispatchFailure();
  }
}
