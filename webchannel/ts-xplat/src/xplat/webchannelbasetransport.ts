/** Copyright The Closure Library Authors. SPDX-License-Identifier: Apache-2.0
 * Java WebChannelBaseTransport/InternalChannel split, with the JS browser API.
 * Browser send/events/runtime methods follow imported_src/webchannelbasetransport.js.
 */
import {Support, ChannelEvent, EventTarget, LiveStringMap, StringMap} from './support.js';
import {WebChannelBase, ErrorEnum} from './webchannelbase.js';
import {WebChannelHandler} from './webchannelhandler.js';
import {RAW_DATA_KEY} from './wire.js';
import {WebChannelConstants} from '../webchannelconstants.js';
import type {Headers, MessageData, MessageMap, RuntimeProperties, WebChannelOptions} from '../types.js';

const ChannelEventType = {OPEN: 'a', CLOSE: 'b', ERROR: 'c', MESSAGE: 'd'} as const;
const ErrorStatus = {OK: 0, NETWORK_ERROR: 1, SERVER_ERROR: 2} as const;
export class OpenEvent extends ChannelEvent<'a'> { constructor() { super('a'); } }
export class CloseEvent extends ChannelEvent<'b'> { constructor() { super('b'); } }
export class MessageEvent extends ChannelEvent<'d'> {
  data: unknown;
  headers?: Headers;
  statusCode?: number;
  metadataKey?: string;
  constructor(array: unknown) {
    super('d');
    if (array !== null && typeof array === 'object') {
      const value = array as Record<string, unknown>;
      if (value.__headers__) {
        this.headers = value.__headers__ as Headers;
        this.statusCode = value.__status__ as number;
        delete value.__headers__;
        delete value.__status__;
      }
      const metadata = value.__sm__ as Record<string, unknown> | undefined;
      if (metadata) {
        this.metadataKey = Object.keys(metadata)[0];
        this.data = this.metadataKey ? metadata[this.metadataKey] : metadata;
        return;
      }
    }
    this.data = array;
  }
}
export class ErrorEvent extends ChannelEvent<'c'> {
  readonly status = ErrorStatus.NETWORK_ERROR;
  constructor(readonly errorCode: number) { super('c'); }
}
export type WebChannelEvent = OpenEvent | CloseEvent | MessageEvent | ErrorEvent;

/** Java's InternalChannel; web-specific behavior comes from the JS wrapper. */
export class InternalChannel extends EventTarget<WebChannelEvent> {
  static readonly EventType = ChannelEventType;
  static readonly ErrorStatus = ErrorStatus;
  static readonly MessageEvent = MessageEvent;
  static readonly ErrorEvent = ErrorEvent;
  static readonly X_CLIENT_PROTOCOL = WebChannelConstants.X_CLIENT_PROTOCOL;
  static readonly X_CLIENT_PROTOCOL_WEB_CHANNEL = WebChannelConstants.X_CLIENT_PROTOCOL_WEB_CHANNEL;
  static readonly X_CLIENT_WIRE_PROTOCOL = WebChannelConstants.X_CLIENT_WIRE_PROTOCOL;
  static readonly X_HTTP_SESSION_ID = WebChannelConstants.X_HTTP_SESSION_ID;
  static readonly X_HTTP_INITIAL_RESPONSE = WebChannelConstants.X_HTTP_INITIAL_RESPONSE;
  static readonly X_WEBCHANNEL_CONTENT_TYPE = WebChannelConstants.X_WEBCHANNEL_CONTENT_TYPE;
  static readonly X_WEBCHANNEL_CLIENT_PROFILE = WebChannelConstants.X_WEBCHANNEL_CLIENT_PROFILE;
  private readonly channel: WebChannelBase;
  private readonly channelHandler: Handler;
  private readonly messageUrlParams: StringMap<string, string> | null;
  private readonly runtimeProperties: RuntimePropertiesInternal;

  constructor(readonly support: Support, private readonly url: string, private readonly options: WebChannelOptions = {}) {
    super();
    this.channel = new WebChannelBase(support, options, 22, null);
    this.messageUrlParams = options.messageUrlParams ? new LiveStringMap(options.messageUrlParams as Record<string, string>) : null;
    let messageHeaders = options.messageHeaders ? new LiveStringMap(options.messageHeaders as Record<string, string>) : null;
    if (options.clientProtocolHeaderRequired) {
      messageHeaders ??= new LiveStringMap({});
      messageHeaders.put(WebChannelConstants.X_CLIENT_PROTOCOL, WebChannelConstants.X_CLIENT_PROTOCOL_WEB_CHANNEL);
    }
    this.channel.setExtraHeaders(messageHeaders);
    let initHeaders = options.initMessageHeaders ? new LiveStringMap(options.initMessageHeaders as Record<string, string>) : null;
    if (options.messageContentType) {
      initHeaders ??= new LiveStringMap({});
      initHeaders.put(WebChannelConstants.X_WEBCHANNEL_CONTENT_TYPE, options.messageContentType);
    }
    if (options.clientProfile) {
      initHeaders ??= new LiveStringMap({});
      initHeaders.put(WebChannelConstants.X_WEBCHANNEL_CLIENT_PROFILE, options.clientProfile);
    }
    this.channel.setInitHeaders(initHeaders);
    if (options.httpHeadersOverwriteParam?.trim()) this.channel.setHttpHeadersOverwriteParam(options.httpHeadersOverwriteParam);
    if (options.httpSessionIdParam?.trim()) {
      this.channel.setHttpSessionIdParam(options.httpSessionIdParam);
      this.messageUrlParams?.delete(options.httpSessionIdParam);
    }
    this.channelHandler = new Handler(this);
    this.runtimeProperties = new RuntimePropertiesInternal(this, this.channel);
  }
  open(): void {
    this.channel.setHandler(this.channelHandler);
    this.channel.setSupportsCrossDomainXhrs(!!this.options.supportsCrossDomainXhr);
    this.channel.connect(this.url, this.messageUrlParams, null, null);
  }
  close(): void { this.channel.disconnect(); }
  halfClose(): never { throw new Error('Not implemented'); }
  send(message: MessageData): void { this.channel.sendMap(this.messageToMapObject(message), null); }
  private messageToMapObject(message: MessageData): StringMap<string, unknown> {
    this.support.getDebugger().assertCondition(message !== null && (typeof message === 'object' || typeof message === 'string'), 'only object type or raw string is supported');
    if (typeof message === 'string') return new StringMap([[RAW_DATA_KEY, message]]);
    if (this.options.sendRawJson) return new StringMap([[RAW_DATA_KEY, this.support.stringify(message)]]);
    return new LiveStringMap(message as MessageMap);
  }
  mapObjectToMessage(map: StringMap<string, unknown>): MessageData {
    if (map.has(RAW_DATA_KEY)) {
      const raw = map.get(RAW_DATA_KEY) as string;
      return this.options.sendRawJson ? this.support.getJsonDecoder().unwrap(this.support.getJsonDecoder().decodeArray('[' + raw + ']', 1).get(0)) as MessageData : raw;
    }
    return map instanceof LiveStringMap ? map.source : map;
  }
  override dispose(): void {
    if (this.isDisposed()) return;
    this.channel.setHandler(null);
    this.channel.disconnect();
    super.dispose();
  }
  getRuntimeProperties(): RuntimeProperties { return this.runtimeProperties; }
  emit(event: WebChannelEvent): void {
    // JS wrapper callbacks must not interrupt the protocol's cleanup/progress.
    try { this.dispatchEvent(event); } catch (error) { this.support.getDebugger().dumpException(error, 'WebChannel listener'); }
  }
}

class RuntimePropertiesInternal implements RuntimeProperties {
  constructor(private readonly transportChannel: InternalChannel, private readonly channel: WebChannelBase) {}
  getConcurrentRequestLimit(): number { return this.channel.getForwardChannelRequestPool().getMaxSize(); }
  isSpdyEnabled(): boolean { return this.getConcurrentRequestLimit() > 1; }
  getPendingRequestCount(): number { return this.channel.getForwardChannelRequestPool().getRequestCount(); }
  getNonAckedMessages(): MessageData[] { return [...this.channel.getNonAckedMaps()].map(map => this.transportChannel.mapObjectToMessage(map.map)); }
  getNonAckedMessageGap(): number { return this.channel.getNonAckedMessageGap(); }
  getHttpSessionId(): string | null { return this.channel.getHttpSessionId(); }
  getLastStatusCode(): number { return this.channel.getLastStatusCode(); }
  getLastResponseHeaders(): Record<string, string> | undefined { return this.channel.getLastResponseHeaders(); }
  commit(callback: () => void): void { this.channel.setForwardChannelFlushedCallback({ackCommit: callback}); }
}
class Handler extends WebChannelHandler {
  constructor(private readonly channel: InternalChannel) { super(); }
  override channelOpened(): void { this.channel.emit(new OpenEvent()); }
  override channelClosed(): void { this.channel.emit(new CloseEvent()); }
  override channelError(_channel: WebChannelBase, error: ErrorEnum): void { this.channel.emit(new ErrorEvent(error)); }
  override channelHandleArray(_channel: WebChannelBase, data: unknown): void {
    this.channel.emit(new MessageEvent(this.channel.support.getJsonDecoder().unwrap(data)));
  }
}
export class WebChannelBaseTransport {
  constructor(private readonly supportFactory: (options: WebChannelOptions) => Support) {}
  createWebChannel(url: string, options: WebChannelOptions = {}): InternalChannel {
    return new InternalChannel(this.supportFactory(options), url, options);
  }
}
