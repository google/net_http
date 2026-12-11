/** Copyright The Closure Library Authors. SPDX-License-Identifier: Apache-2.0
 * Port of java/.../xplat/WebChannelBase.java; browser differences are marked JS. */
import {Support, List, StringMap, StringBuilder, FailureRecoveryContext, RequestChannelType, RequestStat} from './support.js';
import type {Debugger, HttpRequest, UriBuilder} from './support.js';
import {ChannelRequest} from './channelrequest.js';
import {ForwardChannelRequestPool} from './forwardchannelrequestpool.js';
import {ConnectionState} from './connectionstate.js';
import {WireV8} from './wirev8.js';
import {QueuedMap, RAW_DATA_KEY, LATEST_CHANNEL_VERSION} from './wire.js';
import {ChannelError} from './channelerror.js';
import {NetUtils, type TestNetworkCallback} from './netutils.js';
import {WebChannelHandler} from './webchannelhandler.js';
import type {Channel} from './channel.js';
import type {WebChannelOptions, AckCommitCallback} from '../types.js';
import {WebChannelConstants} from '../webchannelconstants.js';
export enum State { CLOSED, INIT, OPENING, OPENED }
export enum ErrorEnum { OK=0, REQUEST_FAILED=2, LOGGED_OUT=4, NO_DATA=5, UNKNOWN_SESSION_ID=6, STOP=7, NETWORK=8, BAD_DATA=10, BAD_RESPONSE=11 }
export enum ChannelType { FORWARD_CHANNEL, BACK_CHANNEL }
export class WebChannelBase implements Channel, TestNetworkCallback {
  // Shared state machine follows Java. JS browser additions are marked at each site.

  private support: Support;

  private clientVersion: number;
  private serverVersion: number;

  private outgoingMaps: List<QueuedMap>;
  private channelDebug: Debugger;
  private connState: ConnectionState;
  private extraHeaders: StringMap<string, string> | null;
  private initHeaders: StringMap<string, string> | null;
  private extraParams: StringMap<string, string> | null;
  private httpSessionIdParam: string | null;
  private httpSessionId: string | null;
  private backChannelRequest: ChannelRequest | null;
  private path: string | null;
  private forwardChannelUri: UriBuilder | null;
  private backChannelUri: UriBuilder | null;
  private networkTestUri: UriBuilder | null;
  private nextRid: number;
  private nextMapId: number;
  private failFast: boolean;
  private handler: WebChannelHandler | null;
  private forwardChannelTimer: unknown | null;
  private backChannelTimer: unknown | null;
  private deadBackChannelTimer: unknown | null;
  private enableStreaming: boolean;
  private allowStreamingMode: boolean;
  private detectBufferingProxy: boolean;

  private forwardChannelFlushedCallback: AckCommitCallback | null;

  private handshakeRttMs: number;
  private bpDetectionDone: boolean;
  private bpDetectionTimer: unknown | null;

  private lastArrayId: number;
  private lastPostResponseArrayId: number;
  private lastStatusCode: number;
  private forwardChannelRetryCount: number;
  private backChannelRetryCount: number;
  private backChannelAttemptId: number;
  private baseRetryDelayMs: number;
  private retryDelaySeedMs: number;
  private forwardChannelMaxRetries: number;
  private forwardChannelRequestTimeoutMs: number;
  private backChannelRequestTimeoutMs: number;
  private sid: string;
  private forwardChannelRequestPool: ForwardChannelRequestPool;
  private wireCodec: WireV8;
  private nonAckedMapsAtChannelClose: List<QueuedMap> | null;
  private netUtils: NetUtils;
  private fastHandshake: boolean;
  private blockingHandshake: boolean;
  private encodeInitMessageHeaders: boolean;

  private channelVersion: number;
  private state: State;
  // JS-only options and failure metadata.
  private readonly maxMapsPerRequest: number;
  private readonly longPollingTimeout: number;
  private hostPrefix: string | null = null;
  private httpHeadersOverwriteParam: string | null = null;
  private readyStateChangeThrottleMs = 0;
  private allowHostPrefix = true;
  private supportsCrossDomainXhrs = false;
  private errorResponseStatusCode = -1;
  private errorResponseHeaders: Record<string, string> | undefined;

  constructor(support: Support, options: WebChannelOptions, clientVersion: number, conn: ConnectionState | null) {
    const internalChannelParams = options.internalChannelParams ?? {};
    this.support = support;
    this.maxMapsPerRequest = Math.min(options.maxMessagesPerRequest || 1000, 1000);
    this.longPollingTimeout = options.longPollingTimeout || 0;
    this.detectBufferingProxy = false;
    this.clientVersion = clientVersion;
    this.serverVersion = 0;
    this.outgoingMaps = new List();
    this.channelDebug = this.support.getDebugger();
    this.connState = conn == null ? new ConnectionState() : conn;
    this.extraHeaders = null;
    this.initHeaders = null;
    this.extraParams = null;
    this.httpSessionIdParam = null;
    this.httpSessionId = null;
    this.backChannelRequest = null;
    this.path = null;
    this.forwardChannelUri = null;
    this.backChannelUri = null;
    this.nextRid = 0;
    this.nextMapId = 0;
    this.failFast = !!internalChannelParams.failFast;
    this.handler = null;
    this.forwardChannelTimer = null;
    this.backChannelTimer = null;
    this.deadBackChannelTimer = null;
    this.enableStreaming = true; // default changed
    this.allowStreamingMode = true;
    this.forwardChannelFlushedCallback = null;
    this.lastArrayId = -1;
    this.lastPostResponseArrayId = -1;
    this.lastStatusCode = -1;
    this.forwardChannelRetryCount = 0;
    this.backChannelRetryCount = 0;
    this.backChannelAttemptId = 0;
    this.baseRetryDelayMs = (internalChannelParams.baseRetryDelayMs || 5000);
    this.retryDelaySeedMs = (internalChannelParams.retryDelaySeedMs || 10000);
    this.forwardChannelMaxRetries = (internalChannelParams.forwardChannelMaxRetries || 2);
    this.forwardChannelRequestTimeoutMs = (internalChannelParams.forwardChannelRequestTimeoutMs || 20000);
    this.backChannelRequestTimeoutMs = 0;
    this.sid = "";
    this.forwardChannelRequestPool =
        new ForwardChannelRequestPool((options.concurrentRequestLimit || 10), support);
    this.wireCodec = new WireV8(this.support);
    this.nonAckedMapsAtChannelClose = null;
    let networkTestUrl = options.networkTestUrl ?? null;
    this.networkTestUri = networkTestUrl != null ? this.support.newUriBuilder(networkTestUrl) : null;

    this.fastHandshake = !!options.fastHandshake;

    this.encodeInitMessageHeaders = !!options.encodeInitMessageHeaders;
    if (this.fastHandshake && this.encodeInitMessageHeaders) {
      this.channelDebug.warning("Ignore encodeInitMessageHeaders because fastHandshake is set.");
      this.encodeInitMessageHeaders = false;
    }

    this.blockingHandshake = !!options.blockingHandshake;

    if (!!options.disableRedact) {
      this.channelDebug.disableRedact();
    }

    if (!!options.forceLongPolling) {
      this.allowStreamingMode = false;
    }

    if (!this.fastHandshake && this.allowStreamingMode && !!options.detectBufferingProxy) {
      this.detectBufferingProxy = true;
    }

    this.handshakeRttMs = 0;
    this.bpDetectionDone = false;
    this.bpDetectionTimer = null;

    this.channelVersion = LATEST_CHANNEL_VERSION;
    this.state = State.INIT;

    let initializedThis = this;
    this.netUtils = new NetUtils(initializedThis, support);
  }




  static readonly FORWARD_CHANNEL_RETRY_TIMEOUT: number = 20 * 1000;

  static readonly BACK_CHANNEL_MAX_RETRIES: number = 3;

  static readonly RTT_ESTIMATE: number = 3 * 1000;

  static readonly INACTIVE_CHANNEL_RETRY_FACTOR: number = 2;

  static readonly MAX_MAPS_PER_REQUEST: number = 1000;

  static readonly MAX_CHARS_PER_GET: number = 4 * 1024;

  static readonly OUTSTANDING_DATA_BACKCHANNEL_RETRY_CUTOFF: number = 37500;

  public getServerVersion(): number {
    return this.serverVersion;
  }

  public getForwardChannelRequestPool(): ForwardChannelRequestPool {
    return this.forwardChannelRequestPool;
  }

  public getWireCodec(): WireV8 {
    return this.wireCodec;
  }

  public getChannelDebug(): Debugger {
    return this.channelDebug;
  }

  public setChannelDebug(channelDebug: Debugger): void {
    this.channelDebug = channelDebug;
  }

  public getSessionId(): string {
    return this.sid;
  }

  public getExtraHeaders(): StringMap<string, string> | null {
    return this.extraHeaders;
  }

  public setExtraHeaders(extraHeaders: StringMap<string, string> | null): void {
    this.extraHeaders = extraHeaders;
  }

  public getInitHeaders(): StringMap<string, string> | null {
    return this.initHeaders;
  }

  public setInitHeaders(initHeaders: StringMap<string, string> | null): void {
    this.initHeaders = initHeaders;
  }

  public setHttpSessionIdParam(httpSessionIdParam: string): void {
    this.httpSessionIdParam = httpSessionIdParam;
  }

  public getHttpSessionIdParam(): string | null {
    return this.httpSessionIdParam;
  }

  public setHttpSessionId(httpSessionId: string): void {
    this.httpSessionId = httpSessionId;
  }

  public getHttpSessionId(): string | null {
    return this.httpSessionId;
  }

  public getHandler(): WebChannelHandler | null {
    return this.handler;
  }

  public setHandler(handler: WebChannelHandler | null): void {
    this.handler = handler;
  }

  public isBuffered(): boolean {
    return !this.enableStreaming;
  }

  public getAllowChunkedMode(): boolean {
    return this.allowStreamingMode;
  }

  public setAllowChunkedMode(allowChunkedMode: boolean): void {
    this.allowStreamingMode = allowChunkedMode;
  }

  public getForwardChannelMaxRetries(): number {
    return this.failFast ? 0 : this.forwardChannelMaxRetries;
  }

  public setForwardChannelMaxRetries(retries: number): void {
    this.forwardChannelMaxRetries = retries;
  }

  public setForwardChannelRequestTimeout(timeoutMs: number): void {
    this.forwardChannelRequestTimeoutMs = timeoutMs;
  }

  public getBackChannelMaxRetries(): number {
    return WebChannelBase.BACK_CHANNEL_MAX_RETRIES;
  }

  public isClosed(): boolean {
    return this.state == State.CLOSED;
  }

  public getState(): State {
    return this.state;
  }

  public getLastStatusCode(): number {
    return this.errorResponseStatusCode;
  }

  // JS: only terminal HTTP failures expose a status and response headers.
  public getLastResponseHeaders(): Record<string, string> | undefined { return this.errorResponseHeaders; }
  public setHttpHeadersOverwriteParam(name: string): void { this.httpHeadersOverwriteParam = name; }
  public setSupportsCrossDomainXhrs(value: boolean): void { this.supportsCrossDomainXhrs = value; }
  public setReadyStateChangeThrottle(value: number): void { this.readyStateChangeThrottleMs = value; }
  public getAllowHostPrefix(): boolean { return this.allowHostPrefix; }
  public setAllowHostPrefix(value: boolean): void { this.allowHostPrefix = value; }
  public correctHostPrefix(prefix: string | null): string | null {
    if (!this.allowHostPrefix) return null;
    return this.handler ? this.handler.correctHostPrefix(prefix) : prefix;
  }
  public shouldUseSecondaryDomains(): boolean { return this.supportsCrossDomainXhrs; }
  public getAllowStreamingMode(): boolean { return this.allowStreamingMode; }
  public setAllowStreamingMode(value: boolean): void { this.allowStreamingMode = value; }

  public getLastArrayId(): number {
    return this.lastArrayId;
  }

  public hasOutstandingRequests(): boolean {
    return this.getOutstandingRequests() != 0;
  }

  public getOutstandingRequests(): number {
    let count = 0;
    if (this.backChannelRequest != null) {
      count++;
    }
    count += this.forwardChannelRequestPool.getRequestCount();
    return count;
  }

  public connect(channelPath: string, extraParams: StringMap<string, string> | null, oldSessionId: string | null, oldArrayId: string | null): void {
    this.channelDebug.debug("connect()");

    this.support.notifyStatEvent(RequestStat.CONNECT_ATTEMPT);

    this.path = channelPath;
    this.extraParams = extraParams != null ? extraParams : new StringMap<string, string>();

    if (oldSessionId != null && oldArrayId != null) {
      this.extraParams.put("OSID", oldSessionId);
      this.extraParams.put("OAID", oldArrayId);
    }

    this.enableStreaming = this.allowStreamingMode;
    this.connectChannel(channelPath);
  }

  public disconnect(): void {
    this.channelDebug.debug("disconnect()");

    this.cancelRequests();

    if (this.state == State.OPENED) {
      let rid = this.nextRid++;
      if (this.forwardChannelUri == null) {
        throw new Error("Forward channel URI is null");
      }
      let uri = this.forwardChannelUri.clone();
      uri.addQueryParameter("SID", this.sid);
      uri.addQueryParameter("RID", String(rid));
      uri.addQueryParameter("TYPE", "terminate");

      this.addAdditionalParams(uri);

      let request =
          ChannelRequest.createChannelRequest(this.support, this, this.sid, String(rid));
      request.sendCloseRequest(uri);
    }

    this.onClose();
  }

  private addAdditionalParams(uri: UriBuilder): void {
    let localExtraParams = this.extraParams;
    if (localExtraParams != null) {
      for (const key of localExtraParams.keySet()) {
        uri.addQueryParameter(key, localExtraParams.get(key));
      }
    }

    if (this.handler != null) {
      let params = this.handler.getAdditionalParams(this);
      if (params != null) {
        for (const key of params.keySet()) {
          uri.addQueryParameter(key, params.get(key));
        }
      }
    }
  }

  private okToMakeRequest(): boolean {
    if (this.handler != null) {
      let result = this.handler.okToMakeRequest(this);
      if (result != ErrorEnum.OK) {
        this.channelDebug.debug("Handler returned error code from okToMakeRequest");
        this.signalError(result);
        return false;
      }
    }
    return true;
  }

  private signalError(error: ErrorEnum): void {
    this.channelDebug.info("Error code " + error);
    if (error == ErrorEnum.REQUEST_FAILED) {
      // Create a separate Internet connection to check
      // if it's a server error or user's network error.
      this.netUtils.testNetwork(this.getNetworkTestUri());
    } else {
      this.support.notifyStatEvent(RequestStat.ERROR_OTHER);
    }
    this.onError(error);
  }

  public onTestNetworkResult(networkUp: boolean): void {
    if (networkUp) {
      this.channelDebug.info("Successfully pinged google.com");
      this.support.notifyStatEvent(RequestStat.ERROR_OTHER);
    } else {
      this.channelDebug.info("Failed to ping google.com");
      this.support.notifyStatEvent(RequestStat.ERROR_NETWORK);
    }
  }

  private onSuccess(request: ChannelRequest): void {
    if (this.handler != null) {
      this.handler.channelSuccess(this, request);
    }
  }

  private onError(error: ErrorEnum): void {
    this.channelDebug.debug("HttpChannel: error - " + error);
    this.state = State.CLOSED;
    if (this.handler != null) {
      this.handler.channelError(this, error);
    }
    this.onClose();
    this.cancelRequests();
  }

  private onClose(): void {
    this.state = State.CLOSED;
    let newNonAckedMapsAtChannelClose = new List<QueuedMap>();
    let localHandler = this.handler;
    if (localHandler != null) {
      let pendingMessages = this.forwardChannelRequestPool.getPendingMessages();
      if (pendingMessages.isEmpty() && this.outgoingMaps.isEmpty()) {
        localHandler.channelClosed(this, null, null);
      } else {
        if (this.channelDebug.isEnabled()) {
          this.channelDebug.debug(
              "Number of undelivered maps"
                  + ", pending: "
                  + pendingMessages.size()
                  + ", outgoing: "
                  + this.outgoingMaps.size());
        }

        newNonAckedMapsAtChannelClose.addAll(pendingMessages);
        newNonAckedMapsAtChannelClose.addAll(this.outgoingMaps);

        this.forwardChannelRequestPool.clearPendingMessages();

        let copyOfUndeliveredMaps = new List(this.outgoingMaps);
        this.outgoingMaps.clear();

        localHandler.channelClosed(this, pendingMessages, copyOfUndeliveredMaps);
      }
    }
    this.nonAckedMapsAtChannelClose = newNonAckedMapsAtChannelClose;
  }

  private cancelBackChannelRequest(): void {
    let localBackChannelRequest = this.backChannelRequest;
    if (localBackChannelRequest != null) {
      this.clearBpDetectionTimer();
      localBackChannelRequest.cancel();
      this.backChannelRequest = null;
    }
  }

  private cancelRequests(): void {
    this.cancelBackChannelRequest();

    if (this.backChannelTimer != null) {
      this.support.clearTimeout(this.backChannelTimer);
      this.backChannelTimer = null;
    }

    this.clearDeadBackchannelTimer();

    this.forwardChannelRequestPool.cancel();

    if (this.forwardChannelTimer != null) {
      this.support.clearTimeout(this.forwardChannelTimer);
      this.forwardChannelTimer = null;
    }
  }

  private clearDeadBackchannelTimer(): void {
    if (this.deadBackChannelTimer != null) {
      this.support.clearTimeout(this.deadBackChannelTimer);
      this.deadBackChannelTimer = null;
    }
  }

  private connectChannel(channelPath: string): void {
    this.channelDebug.debug("connectChannel(path:) for path: " + channelPath);
    this.ensureInState(State.INIT, State.CLOSED);
    this.forwardChannelUri = this.getForwardChannelUri(channelPath);
    this.ensureForwardChannel();
  }

  private ensureInState(...states: State[]): void {
    for (const state of states) {
      if (this.state == state) {
        return;
      }
    }
    this.channelDebug.assertCondition(false, "Unexpected channel state: " + this.state);
  }

  private ensureForwardChannel(): void {
    if (this.isClosed()) return; // JS: cancel work queued before close/dispose.
    if (this.forwardChannelRequestPool.isFull()) {
      return;
    }

    if (this.forwardChannelTimer != null) {
      return;
    }

    this.forwardChannelTimer =
        this.support.run({onTimeout: () => this.onStartForwardChannelTimer(null)});
    this.forwardChannelRetryCount = 0;
  }

  private onStartForwardChannelTimer(retryRequest: ChannelRequest | null): void {
    this.forwardChannelTimer = null;
    this.startForwardChannel(retryRequest);
  }

  private startForwardChannel(retryRequest: ChannelRequest | null): void {
    if (this.isClosed()) return;
    this.channelDebug.debug("startForwardChannel");
    if (!this.okToMakeRequest()) {
      return; // channel is cancelled
    } else if (this.state == State.INIT) {
      if (retryRequest != null) {
        this.channelDebug.severe("Not supposed to retry the open");
        return;
      }
      this.open();
      this.state = State.OPENING;
    } else if (this.state == State.OPENED) {
      if (retryRequest != null) {
        this.makeForwardChannelRequest(retryRequest);
        return;
      }

      if (this.outgoingMaps.isEmpty()) {
        this.channelDebug.debug("startForwardChannel_ returned: " + "nothing to send");
        return;
      }

      if (this.forwardChannelRequestPool.isFull()) {
        this.channelDebug.severe("startForwardChannel_ returned: " + "connection already in progress");
        return;
      }

      this.makeForwardChannelRequest(null);
      this.channelDebug.debug("startForwardChannel_ finished, sent request");
    }
  }

  public makeForwardChannelRequest(retryRequest: ChannelRequest | null): void {
    let rid: string;
    if (retryRequest != null) {
      rid = retryRequest.getRequestId();
    } else {
      rid = String(this.nextRid++);
    }

    if (this.forwardChannelUri == null) {
      throw new Error("Forward channel URI is null");
    }
    let uri = this.forwardChannelUri.clone();
    uri.addQueryParameter("SID", this.sid);
    uri.addQueryParameter("RID", rid);
    uri.addQueryParameter("AID", String(this.lastArrayId));

    this.addAdditionalParams(uri);

    let request =
        ChannelRequest.createChannelRequest(
            this.support, this, this.sid, rid, this.forwardChannelRetryCount + 1);
    if (this.httpHeadersOverwriteParam === null) request.setExtraHeaders(this.extraHeaders);
    else if (this.extraHeaders !== null) uri.addQueryParameter(this.httpHeadersOverwriteParam, this.headerText(this.extraHeaders));

    let requestText: string;
    if (retryRequest != null) {
      this.requeuePendingMaps(retryRequest);
    }
    requestText = this.dequeueOutgoingMaps(request, this.maxMapsPerRequest);

    request.setTimeout(
        Math.round(this.forwardChannelRequestTimeoutMs * 0.50)
            + Math.round(this.forwardChannelRequestTimeoutMs * 0.50 * this.support.random()));
    request.setReadyStateChangeThrottle(this.readyStateChangeThrottleMs);
    this.forwardChannelRequestPool.addRequest(request);
    request.httpPost(uri.getUri(), requestText, true);
  }

  private open(): void {
    this.channelDebug.debug("open_()");
    this.nextRid = Math.floor(this.support.random() * 100000);

    let rid = this.nextRid++;
    let request =
        ChannelRequest.createChannelRequest(this.support, this, "", String(rid));

    // mix the init headers
    let extraHeaders = this.extraHeaders;
    if (this.initHeaders != null && !this.initHeaders.isEmpty()) {
      if (extraHeaders != null && !extraHeaders.isEmpty()) {
        extraHeaders = new StringMap(extraHeaders);
        extraHeaders.putAll(this.initHeaders);
      } else {
        extraHeaders = this.initHeaders;
      }
    }

    if (this.httpHeadersOverwriteParam === null && !this.encodeInitMessageHeaders) {
      request.setExtraHeaders(extraHeaders);
    }

    let requestText =
        this.dequeueOutgoingMaps(
            request, this.fastHandshake ? this.getMaxNumMessagesForFastHandshake() : this.maxMapsPerRequest);

    if (this.forwardChannelUri == null) {
      throw new Error("Forward channel URI is null");
    }
    let uri = this.forwardChannelUri.clone();
    uri.addQueryParameter("RID", String(rid));
    if (this.clientVersion > 0) {
      uri.addQueryParameter("CVER", String(this.clientVersion));
    }

    let localHttpSessionIdParam = this.getHttpSessionIdParam();
    if (localHttpSessionIdParam != null) {
      uri.addQueryParameter(WebChannelConstants.X_HTTP_SESSION_ID, localHttpSessionIdParam);
    }

    this.addAdditionalParams(uri);

    if (extraHeaders != null && !extraHeaders.isEmpty() && this.encodeInitMessageHeaders) {
      let encodedHeaders = new StringBuilder();
      for (const header of extraHeaders.entrySet()) {
        encodedHeaders.append(header.getKey());
        encodedHeaders.append(":");
        encodedHeaders.append(header.getValue());
        encodedHeaders.append("\r\n");
      }
      requestText = 'headers=' + this.support.getUrlEncoder().encode(encodedHeaders.toString()) + '&' + requestText;
    }

    if (extraHeaders !== null && this.httpHeadersOverwriteParam !== null && !this.encodeInitMessageHeaders) {
      uri.addQueryParameter(this.httpHeadersOverwriteParam, this.headerText(extraHeaders));
    }
    request.setReadyStateChangeThrottle(this.readyStateChangeThrottleMs);
    this.forwardChannelRequestPool.addRequest(request);

    if (this.blockingHandshake) {
      uri.addQueryParameter("TYPE", "init");
    }

    if (this.fastHandshake) {
      uri.addQueryParameter("$req", requestText);

      uri.addQueryParameter("SID", "null");
      request.setDecodeInitialResponse();

      request.httpPost(uri.getUri(), null, true);
    } else {
      request.httpPost(uri.getUri(), requestText, true);
    }
  }

  private getMaxNumMessagesForFastHandshake(): number {
    let total = 0;
    for (let i = 0; i < this.outgoingMaps.size(); i++) {
      let map = this.outgoingMaps.get(i);
      let size = map.getRawDataSize();
      if (size < 0) {
        break;
      }
      total += size;

      if (total > WebChannelBase.MAX_CHARS_PER_GET) {
        return i;
      }

      if (total == WebChannelBase.MAX_CHARS_PER_GET || i == this.outgoingMaps.size() - 1) {
        return i + 1;
      }
    }

    return this.maxMapsPerRequest;
  }

  private requeuePendingMaps(retryRequest: ChannelRequest): void {
    this.outgoingMaps.addAll(0, retryRequest.getPendingMessages());
  }

  private dequeueOutgoingMaps(request: ChannelRequest, maxNum: number): string {
    let count = Math.min(this.outgoingMaps.size(), maxNum);
    let result =
        this.wireCodec.encodeMessageQueue(
            this.outgoingMaps,
            count,
            {
              onBadMessage: (message: unknown): void => {
                if (this.handler != null) {
                  this.handler.badMapError(this, message);
                }
              }
            });

    request.setPendingMessages(new List(this.outgoingMaps.subList(0, count)));
    this.outgoingMaps.subList(0, count).clear();

    return result;
  }

  public sendMap(map: StringMap<string, unknown>, context: unknown | null): void {
    this.channelDebug.assertCondition(
        this.state != State.CLOSED, "Invalid operation: sending map when state is closed");

    if (this.outgoingMaps.size() == WebChannelBase.MAX_MAPS_PER_REQUEST && this.channelDebug.isEnabled()) {
      this.channelDebug.severe(
          "Already have "
              + WebChannelBase.MAX_MAPS_PER_REQUEST
              + " queued maps upon queueing "
              + map.toString());
    }

    this.outgoingMaps.add(new QueuedMap(this.nextMapId++, map, context));
    if (this.state == State.OPENED) {
      this.ensureForwardChannel();
    }
  }

  public setFailFast(failFast: boolean): void {
    this.failFast = failFast;
    this.channelDebug.info("setFailFast: " + failFast);
    if ((this.forwardChannelRequestPool.hasPendingRequest() || this.forwardChannelTimer != null)
        && this.forwardChannelRetryCount > this.getForwardChannelMaxRetries()) {
      if (this.channelDebug.isEnabled()) {
        this.channelDebug.info(
            "Retry count "
                + this.forwardChannelRetryCount
                + " > new maxRetries "
                + this.getForwardChannelMaxRetries()
                + ". Fail immediately!");
      }

      if (!this.forwardChannelRequestPool.forceComplete(
          {
            onComplete: (request: ChannelRequest): void => {
              this.onRequestComplete(request);
            }
          })) {
        if (this.forwardChannelTimer == null) {
          throw new Error("Forward channel timer is null");
        } else {
          this.support.clearTimeout(this.forwardChannelTimer);
        }
        this.forwardChannelTimer = null;
        this.signalError(ErrorEnum.REQUEST_FAILED);
      }
    }
  }

  public onRequestComplete(request: ChannelRequest): void {
    this.channelDebug.debug("Request complete");
    let type: ChannelType;
    let pendingMessages = null;
    if (this.backChannelRequest == request) {
      this.clearDeadBackchannelTimer();
      this.clearBpDetectionTimer();
      this.backChannelRequest = null;
      type = ChannelType.BACK_CHANNEL;
    } else if (this.forwardChannelRequestPool.hasRequest(request)) {
      pendingMessages = request.getPendingMessages();
      this.forwardChannelRequestPool.removeRequest(request);
      type = ChannelType.FORWARD_CHANNEL;
    } else {
      return;
    }

    if (this.state == State.CLOSED) {
      return;
    }

    this.lastStatusCode = request.getLastStatusCode();

    if (request.getSuccess()) {
      if (type == ChannelType.FORWARD_CHANNEL) {
        let postData = request.getPostData();
        let size = postData != null ? postData.length : 0;
        this.support.notifyTimingEvent(
            size,
            this.support.now() - request.getRequestStartTime(),
            this.forwardChannelRetryCount);
        this.ensureForwardChannel();
        this.onSuccess(request);
      } else {
        this.ensureBackChannel();
      }
      return;
    }
    // Else unsuccessful. Fall through.

    let lastError = request.getLastError();
    if (!WebChannelBase.isFatalError(lastError, this.lastStatusCode)) {
      // Maybe retry.
      if (this.channelDebug.isEnabled()) {
        this.channelDebug.debug(
            "Maybe retrying, last error: "
                + ChannelRequest.errorStringFromCode(lastError, this.lastStatusCode));
      }
      if (type == ChannelType.FORWARD_CHANNEL) {
        if (this.maybeRetryForwardChannel(request)) {
          return;
        }
      }
      if (type == ChannelType.BACK_CHANNEL) {
        if (this.maybeRetryBackChannel(lastError)) {
          return;
        }
      }
      this.channelDebug.debug("Exceeded max number of retries");
    } else {
      this.channelDebug.debug("Not retrying due to error type");
      if (this.lastStatusCode > 200) {
        this.errorResponseStatusCode = this.lastStatusCode;
        this.errorResponseHeaders = request.getErrorResponseHeaders();
      }
    }

    if (pendingMessages != null && !pendingMessages.isEmpty()) {
      this.forwardChannelRequestPool.addPendingMessages(pendingMessages);
    }

    this.channelDebug.debug("Error: HTTP request failed");
    if (lastError == null) {
      throw new Error("lastError is null");
    }
    switch (lastError) {
      case ChannelError.NO_DATA:
        this.signalError(ErrorEnum.NO_DATA);
        break;
      case ChannelError.BAD_DATA:
        this.signalError(ErrorEnum.BAD_DATA);
        break;
      case ChannelError.UNKNOWN_SESSION_ID:
        this.signalError(ErrorEnum.UNKNOWN_SESSION_ID);
        break;
      default:
        this.signalError(ErrorEnum.REQUEST_FAILED);
        break;
    }
  }

  private ensureBackChannel(): void {
    if (this.isClosed()) return;
    if (this.backChannelRequest != null) {
      return;
    }

    if (this.backChannelTimer != null) {
      return;
    }

    this.backChannelAttemptId = 1;
    this.backChannelTimer =
        this.support.run({onTimeout: () => this.onStartBackChannelTimer()});
    this.backChannelRetryCount = 0;
  }

  private onStartBackChannelTimer(): void {
    this.backChannelTimer = null;
    this.startBackChannel();

    if (!this.detectBufferingProxy) {
      return;
    }

    if (this.bpDetectionDone) {
      return;
    }

    if (this.backChannelRequest == null || this.handshakeRttMs <= 0) {
      this.channelDebug.warning(
          "Skip bpDetectionTimerId_ " + this.backChannelRequest + " " + this.handshakeRttMs);
      return;
    }

    let bpDetectionTimeout = 4 * this.handshakeRttMs;
    this.channelDebug.info("BP detection timer enabled: " + bpDetectionTimeout);

    this.bpDetectionTimer =
        this.support.setTimeout(
            {
              onTimeout: (): void => {
                this.onBpDetectionTimer();
              }
            },
            bpDetectionTimeout);
  }

  private onBpDetectionTimer(): void {
    if (this.bpDetectionTimer == null) {
      this.channelDebug.warning("Invalid operation.");
      return;
    }

    this.bpDetectionTimer = null;
    this.channelDebug.info("BP detection timeout reached.");

    let localBackChannelRequest = this.backChannelRequest;
    this.channelDebug.assertCondition(
        localBackChannelRequest != null, "Invalid state: no backchannel request");

    if (localBackChannelRequest != null && localBackChannelRequest.getHttpRequest() != null) {
      let responseData = localBackChannelRequest.getResponseText();
      if (responseData.length() > 0) {
        this.channelDebug.warning("Timer should have been cancelled : " + responseData);
      }
    }

    this.channelDebug.info("Buffering proxy detected and switch to long-polling!");
    this.enableStreaming = false;

    this.bpDetectionDone = true;
    this.support.notifyStatEvent(RequestStat.PROXY);

    this.cancelBackChannelRequest();
    this.startBackChannel();
  }

  private clearBpDetectionTimer(): void {
    let localBpDetectionTimer = this.bpDetectionTimer;
    if (localBpDetectionTimer != null) {
      this.channelDebug.debug("Cancel the BP detection timer.");
      this.support.clearTimeout(localBpDetectionTimer);
      this.bpDetectionTimer = null;
    }
  }

  private startBackChannel(): void {
    if (this.isClosed() || this.backChannelRequest !== null) return;
    if (!this.okToMakeRequest()) {
      // channel is cancelled
      return;
    }

    this.channelDebug.debug("Creating new HttpRequest");
    this.backChannelRequest =
        ChannelRequest.createChannelRequest(
            this.support, this, this.sid, "rpc", this.backChannelAttemptId);
    let localBackChannelRequest = this.backChannelRequest;
    localBackChannelRequest.setReadyStateChangeThrottle(this.readyStateChangeThrottleMs);
    if (this.httpHeadersOverwriteParam === null) localBackChannelRequest.setExtraHeaders(this.extraHeaders);

    if (this.backChannelUri == null) {
      throw new Error("backChannelUri is null");
    }
    let uri = this.backChannelUri.clone();
    uri.addQueryParameter("RID", "rpc");
    uri.addQueryParameter("SID", this.sid);
    uri.addQueryParameter("CI", this.enableStreaming ? "0" : "1");
    uri.addQueryParameter("AID", String(this.lastArrayId));
    uri.addQueryParameter("TYPE", "xmlhttp");

    this.addAdditionalParams(uri);
    // JS: long-poll deadline and headers in URL.
    if (!this.enableStreaming && this.longPollingTimeout > 0) uri.addQueryParameter('TO', String(this.longPollingTimeout));
    if (this.httpHeadersOverwriteParam !== null && this.extraHeaders !== null) {
      uri.addQueryParameter(this.httpHeadersOverwriteParam, this.headerText(this.extraHeaders));
    }

    if (this.backChannelRequestTimeoutMs > 0) {
      localBackChannelRequest.setTimeout(this.backChannelRequestTimeoutMs);
    }
    localBackChannelRequest.httpGet(uri.getUri(), true);

    this.channelDebug.debug("New Request created");
  }

  private maybeRetryForwardChannel(request: ChannelRequest): boolean {
    if (this.forwardChannelRequestPool.getRequestCount()
        >= this.forwardChannelRequestPool.getMaxSize()
            - (this.forwardChannelTimer != null ? 1 : 0)) {
      this.channelDebug.severe("Unexpected retry request is scheduled.");
      return false;
    }

    if (this.forwardChannelTimer != null) {
      this.channelDebug.debug("Use the retry request that is already scheduled.");
      this.outgoingMaps.addAll(0, request.getPendingMessages());
      return true;
    }

    if (this.state == State.INIT
        || this.state == State.OPENING
        || (this.forwardChannelRetryCount >= this.getForwardChannelMaxRetries())) {
      return false;
    }

    this.channelDebug.debug("Going to retry POST");

    let context = new FailureRecoveryContext();
    context.setError(request.getLastError());
    context.setNumAttempts(this.forwardChannelRetryCount + 1);
    context.setRequestChannelType(RequestChannelType.FORWARD_CHANNEL);

    this.forwardChannelTimer =
        this.support.setTimeout(
            {
              onTimeout: (): void => {
                this.onStartForwardChannelTimer(request);
              }
            },
            this.getRetryTime(this.forwardChannelRetryCount),
            context);

    this.forwardChannelRetryCount++;
    return true;
  }

  private getRetryTime(retryCount: number): number {
    let retryTime =
        this.baseRetryDelayMs + Math.floor(this.support.random() * this.retryDelaySeedMs);
    if (!this.isActive()) {
      this.channelDebug.debug("Inactive channel");
      retryTime = retryTime * WebChannelBase.INACTIVE_CHANNEL_RETRY_FACTOR;
    }
    // Backoff for subsequent retries
    retryTime *= retryCount;
    return retryTime;
  }

  public setRetryDelay(baseDelayMs: number, delaySeedMs: number): void {
    this.baseRetryDelayMs = baseDelayMs;
    this.retryDelaySeedMs = delaySeedMs;
  }

  private maybeRetryBackChannel(requestError: ChannelError | null): boolean {
    if (this.backChannelRequest != null || this.backChannelTimer != null) {
      this.channelDebug.severe("Request already in progress");
      return false;
    }

    if (this.backChannelRetryCount >= this.getBackChannelMaxRetries()) {
      return false;
    }

    this.channelDebug.debug("Going to retry GET");

    this.backChannelAttemptId++;

    // Only enable faster recovery on request errors
    if (requestError != null) {
      let context = new FailureRecoveryContext();
      context.setError(requestError);
      context.setNumAttempts(this.backChannelAttemptId);
      context.setRequestChannelType(RequestChannelType.BACK_CHANNEL);

      this.backChannelTimer =
          this.support.setTimeout(
              {
                onTimeout: (): void => {
                  this.onStartBackChannelTimer();
                }
              },
              this.getRetryTime(this.backChannelRetryCount),
              context);
    } else {
      this.backChannelTimer =
          this.support.setTimeout(
              {
                onTimeout: (): void => {
                  this.onStartBackChannelTimer();
                }
              },
              this.getRetryTime(this.backChannelRetryCount));
    }

    this.backChannelRetryCount++;
    return true;
  }

  private static isFatalError(error: ChannelError | null, statusCode: number): boolean {
    return error == ChannelError.UNKNOWN_SESSION_ID
        || (error == ChannelError.STATUS && statusCode > 0);
  }

  public onFirstByteReceived(request: ChannelRequest, responseText: StringBuilder): void {
    if (this.backChannelRequest == request && this.detectBufferingProxy) {
      if (!this.bpDetectionDone) {
        this.channelDebug.info(
            "Great, no buffering proxy detected. Bytes received: " + responseText.length());
        this.channelDebug.assertCondition(
            this.bpDetectionTimer != null, "Timer should not have been cancelled.");
        this.clearBpDetectionTimer();
        this.bpDetectionDone = true;
        this.support.notifyStatEvent(RequestStat.NOPROXY);
      }
    }
  }

  public onRequestData(request: ChannelRequest, responseText: string): void {
    if (this.state == State.CLOSED
        || (this.backChannelRequest != request
            && !this.forwardChannelRequestPool.hasRequest(request))) {
      return;
    }
    this.lastStatusCode = request.getLastStatusCode();

    if (!request.isInitialResponseDecoded()
        && this.forwardChannelRequestPool.hasRequest(request)
        && this.state == State.OPENED) {
      let response: List<unknown> | null;
      try {
        response = this.wireCodec.decodeMessage(responseText, 1);
      } catch (ex) {
        this.channelDebug.dumpException(ex, "Failed to decode " + responseText);
        response = null;
      }
      if (response != null && response.size() == 3) {
        this.handlePostResponse(response, request);
        this.onForwardChannelFlushed();
      } else {
        this.channelDebug.debug("Bad POST response data returned");
        this.signalError(ErrorEnum.BAD_RESPONSE);
      }
    } else {
      if (request.isInitialResponseDecoded() || this.backChannelRequest == request) {
        this.clearDeadBackchannelTimer();
      }

      if (responseText != null) {
        responseText = responseText.trim();
        if (responseText.length !== 0) {
          // JS: decoding exceptions escape to ChannelRequest.safeOnRequestData;
          // Java instead signals BAD_RESPONSE here.
          let decodedResponse = this.wireCodec.decodeMessage(responseText, 3);
          this.onInput(decodedResponse, responseText, request);
        }
      }
    }
  }

  private onForwardChannelFlushed(): void {
    if (this.forwardChannelRequestPool.getRequestCount() <= 1) {
      if (this.forwardChannelFlushedCallback != null) {
        try {
          this.forwardChannelFlushedCallback.ackCommit();
        } catch (ex) {
          this.channelDebug.dumpException(ex, "Exception from forwardChannelFlushedCallback");
        }
        this.forwardChannelFlushedCallback = null;
      }
    }
  }

  private applyControlHeaders(request: ChannelRequest): void {
    let req = request.getHttpRequest();
    if (req != null) {
      let clientProtocol = req.getResponseHeader(WebChannelConstants.X_CLIENT_WIRE_PROTOCOL);
      if (clientProtocol != null) {
        this.forwardChannelRequestPool.applyClientProtocol(clientProtocol);
      }

      if (this.getHttpSessionIdParam() != null) {
        let httpSessionIdHeader = req.getResponseHeader(WebChannelConstants.X_HTTP_SESSION_ID);
        if (httpSessionIdHeader != null) {
          this.setHttpSessionId(httpSessionIdHeader);
          let httpSessionIdParam = this.getHttpSessionIdParam();
          if (this.forwardChannelUri == null || httpSessionIdParam == null) {
            throw new Error("forwardChannelUri or httpSessionIdParam is null");
          } else {
            this.forwardChannelUri.addQueryParameter(httpSessionIdParam, httpSessionIdHeader);
          }
        } else {
          this.channelDebug.warning("Missing X_HTTP_SESSION_ID in the handshake response");
        }
      }
    }
  }

  private onInput(responseJsonArray: List<unknown>, responseTextForDebugging: string, request: ChannelRequest): void {
    // JS: optional batching and replay suppression are absent from Java.

    let batch: List<unknown> | null = this.handler?.channelHandleMultipleArrays !== WebChannelHandler.prototype.channelHandleMultipleArrays ? new List<unknown>() : null;

    for (let i = 0; i < responseJsonArray.size(); i++) {
      let nextArray = (responseJsonArray.get(i) as List<unknown>);
      if (nextArray == null) {
        throw new Error("nextArray is null");
      }
      if (this.isClosed()) break;
      // JS: webchannelbase.js onInput_ skips duplicate/older envelopes.
      const incomingArrayId = nextArray.get(0) as number;
      if (incomingArrayId <= this.lastArrayId) continue;
      this.lastArrayId = incomingArrayId;
      let nextArrayObject = nextArray.get(1);
      if (this.state == State.OPENING) {
        nextArray = (nextArrayObject as List<unknown>);
        if (nextArray.get(0) === "c") {
          this.sid = (nextArray.get(1) as string);
          // JS: secondary-domain routing absent from Java.
          this.hostPrefix = this.correctHostPrefix(nextArray.get(2) as string | null);

          if (nextArray.size() >= 4) {
            let negotiatedVersion = (nextArray.get(3) as number);
            if (negotiatedVersion != null) {
              this.channelVersion = negotiatedVersion;
              this.channelDebug.debug("VER=" + this.channelVersion);
            }
          }
          if (nextArray.size() >= 5) {
            let negotiatedServerVersion = (nextArray.get(4) as number);
            if (negotiatedServerVersion != null) {
              this.serverVersion = negotiatedServerVersion;
              this.channelDebug.debug("SVER=" + this.serverVersion);
            }
          }

          if (nextArray.size() >= 6) {
            let serverKeepaliveMs = (nextArray.get(5) as number);
            if (typeof serverKeepaliveMs === "number" && serverKeepaliveMs > 0) {
              let timeout = 1.5 * serverKeepaliveMs; // JS keeps the negotiated duration without Java rounding.
              this.backChannelRequestTimeoutMs = timeout;
              this.channelDebug.debug("backChannelRequestTimeoutMs=" + timeout);
            }
          }

          this.applyControlHeaders(request);

          this.state = State.OPENED;
          if (this.handler != null) {
            this.handler.channelOpened(this);
          }

          if (this.detectBufferingProxy) {
            this.handshakeRttMs = this.support.now() - request.getRequestStartTime();
            this.channelDebug.info("Handshake RTT:" + this.handshakeRttMs + "ms");
          }

          if (this.isClosed()) return;
          this.startBackchannelAfterHandshake(request);

          if (!this.outgoingMaps.isEmpty()) {
            this.ensureForwardChannel();
          }
        } else if (nextArray.get(0) === "stop" || nextArray.get(0) === "close") {
          this.signalError(ErrorEnum.STOP);
        }
      } else if (this.state == State.OPENED) {
        if (nextArrayObject instanceof List) {
          nextArray = (nextArrayObject as List<unknown>);
        }
        if (nextArrayObject instanceof List
            && (nextArray.get(0) === "stop" || nextArray.get(0) === "close")) {
          if (this.handler != null && batch != null && !batch.isEmpty()) {
            this.handler.channelHandleMultipleArrays(this, batch);
            batch.clear();
          }
          if (nextArray.get(0) === "stop") {
            this.signalError(ErrorEnum.STOP);
          } else {
            this.disconnect();
          }
        } else if (nextArrayObject instanceof List && nextArray.get(0) === "noop") {
          // ignore - noop to keep connection happy
        } else {
          if (batch != null) {
            batch.add(nextArray);
          } else if (this.handler != null) {
            this.handler.channelHandleArray(this, nextArrayObject, responseTextForDebugging);
          }
        }
        this.backChannelRetryCount = 0;
      }
    }
    if (this.handler != null && batch != null && !batch.isEmpty()) {
      this.handler.channelHandleMultipleArrays(this, batch);
    }
  }

  private startBackchannelAfterHandshake(request: ChannelRequest): void {
    let localPath = this.path;
    if (localPath == null) {
      throw new Error("path is null");
    }
    this.backChannelUri = this.getBackChannelUri(localPath);

    if (request.isInitialResponseDecoded()) {
      this.channelDebug.debug("Upgrade the handshake request to a backchannel.");
      this.forwardChannelRequestPool.removeRequest(request);
      request.resetTimeout(this.backChannelRequestTimeoutMs);
      this.backChannelRequest = request;
    } else {
      this.ensureBackChannel();
    }
  }

  private handlePostResponse(responseValues: List<unknown>, forwardReq: ChannelRequest): void {
    // The first response value is set to 0 if server is missing backchannel.
    if (responseValues.get(0) != null && responseValues.get(0) == 0) {
      this.handleBackchannelMissing(forwardReq);
      return;
    }
    let secondResponseValue = (responseValues.get(1) as number);
    if (secondResponseValue == null) {
      throw new Error("Second response value is null");
    }
    this.lastPostResponseArrayId = secondResponseValue;
    let outstandingArrays = this.lastPostResponseArrayId - this.lastArrayId;
    if (0 < outstandingArrays) {
      let thirdResponseValue = (responseValues.get(2) as number);
      if (thirdResponseValue == null) {
        throw new Error("Third response value is null");
      }
      let numOutstandingBackchannelBytes = thirdResponseValue;
      this.channelDebug.debug(
          numOutstandingBackchannelBytes
              + " bytes (in "
              + outstandingArrays
              + " arrays) are outstanding on the BackChannel");
      if (!this.shouldRetryBackChannel(numOutstandingBackchannelBytes)) {
        return;
      }
      if (this.deadBackChannelTimer == null) {
        this.deadBackChannelTimer =
            this.support.setTimeout(
                {
                  onTimeout: (): void => {
                    this.onBackChannelDead();
                  }
                },
                2 * WebChannelBase.RTT_ESTIMATE);
      }
    }
  }

  private handleBackchannelMissing(forwardReq: ChannelRequest): void {
    this.channelDebug.debug("Server claims our backchannel is missing.");
    if (this.backChannelTimer != null) {
      this.channelDebug.debug("But we are currently starting the request.");
      return;
    } else if (this.backChannelRequest == null) {
      this.channelDebug.warning("We do not have a BackChannel established");
    } else if (this.backChannelRequest.getRequestStartTime() + WebChannelBase.RTT_ESTIMATE
        < forwardReq.getRequestStartTime()) {
      this.clearDeadBackchannelTimer();
      this.cancelBackChannelRequest();
    } else {
      return;
    }
    this.maybeRetryBackChannel(null);
    this.support.notifyStatEvent(RequestStat.BACKCHANNEL_MISSING);
  }

  private shouldRetryBackChannel(outstandingBytes: number): boolean {
    return outstandingBytes < WebChannelBase.OUTSTANDING_DATA_BACKCHANNEL_RETRY_CUTOFF
        && !this.isBuffered()
        && this.backChannelRetryCount == 0;
  }

  private onBackChannelDead(): void {
    if (this.deadBackChannelTimer != null) {
      this.deadBackChannelTimer = null;
      this.cancelBackChannelRequest();
      this.maybeRetryBackChannel(null);
      this.support.notifyStatEvent(RequestStat.BACKCHANNEL_DEAD);
    }
  }

  public getForwardChannelUri(path: string): UriBuilder {
    let uri = this.createDataUri(path, null);
    this.channelDebug.debug("GetForwardChannelUri: " + uri);
    return uri;
  }

  private getNetworkTestUri(): UriBuilder | null {
    // JS netutils chooses the default image URL; Java uses path + /test.
    return this.networkTestUri;
  }

  public getConnectionState(): ConnectionState {
    return this.connState;
  }

  public createDataUri(path: string, overridePort: number | null): UriBuilder {
    let uri = this.support.newUriBuilder(path).withPort(overridePort);
    this.channelDebug.assertCondition(uri.getAuthority() != null, "No relative path.");

    let httpSessionIdParam = this.getHttpSessionIdParam();
    let httpSessionId = this.getHttpSessionId();
    if (httpSessionIdParam != null && httpSessionId != null) {
      uri.addQueryParameter(httpSessionIdParam, httpSessionId);
    }

    uri.addQueryParameter("VER", String(this.channelVersion));

    this.addAdditionalParams(uri);

    return uri;
  }

  public getBackChannelUri(path: string): UriBuilder {
    let uri = this.createDataUri(path, null).withHostPrefix(this.supportsCrossDomainXhrs ? this.hostPrefix : null);
    this.channelDebug.debug("GetBackChannelUri: " + uri);
    return uri;
  }

  public createHttpRequest(): HttpRequest {
    return this.support.newHttpRequest();
  }

  public isActive(): boolean {
    return this.handler != null && this.handler.isActive(this);
  }

  public getNonAckedMaps(): List<QueuedMap> {
    if (this.state == State.CLOSED) {
      this.channelDebug.assertCondition(
          this.nonAckedMapsAtChannelClose != null,
          "nonAckedMapsAtChannelClose is not set after channel close.");
      return this.nonAckedMapsAtChannelClose != null
          ? this.nonAckedMapsAtChannelClose
          : new List();
    }

    let unackedMaps = new List<QueuedMap>();
    unackedMaps.addAll(this.forwardChannelRequestPool.getPendingMessages());
    unackedMaps.addAll(this.outgoingMaps);
    return unackedMaps;
  }

  // JS: webchannelbase.js getNonAckedMessageGap.
  public getNonAckedMessageGap(): number {
    const maps = this.getNonAckedMaps();
    if (maps.isEmpty()) return 0;
    let minMapId = maps.get(0).mapId;
    for (const map of maps) minMapId = Math.min(minMapId, map.mapId);
    return this.nextMapId - minMapId;
  }
  private headerText(headers: StringMap<string, string>): string {
    let text = '';
    for (const [name, value] of headers) text += name + ':' + value + '\r\n';
    return text;
  }

  public setForwardChannelFlushedCallback(callback: AckCommitCallback): void {
    this.forwardChannelFlushedCallback = callback;
  }

}
