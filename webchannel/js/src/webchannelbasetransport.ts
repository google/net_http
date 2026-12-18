/**
 * Copyright The Closure Library Authors.
 * SPDX-License-Identifier: Apache-2.0
 * Adapted from imported_src/webchannelbasetransport.js.
 */
import {ChannelEvent, EventTarget} from './support/events.js';
import type {Headers, MessageData, MessageMap, RuntimeProperties, WebChannelOptions} from './types.js';
import {RAW_DATA_KEY} from './wire.js';
import {WebChannelBase} from './webchannelbase.js';
import type {Support} from './support.js';
import {BrowserSupport} from './support/browsersupport.js';
import {WebChannelConstants} from './webchannelconstants.js';
export {ChannelError} from './webchannelbase.js';

const ChannelEventType = {OPEN: 'a', CLOSE: 'b', ERROR: 'c', MESSAGE: 'd'} as const;
const ErrorStatus = {OK: 0, NETWORK_ERROR: 1, SERVER_ERROR: 2} as const;

export class OpenEvent extends ChannelEvent<'a'> { constructor() { super(ChannelEventType.OPEN); } }
export class CloseEvent extends ChannelEvent<'b'> { constructor() { super(ChannelEventType.CLOSE); } }
export class MessageEvent extends ChannelEvent<'d'> {
  data: unknown;
  headers?: Headers;
  statusCode?: number;
  metadataKey?: string;
  constructor(value: unknown) {
    super(ChannelEventType.MESSAGE);
    if (value !== null && typeof value === 'object') {
      const data = value as Record<string, unknown>;
      if (data.__headers__) {
        this.headers = data.__headers__ as Headers;
        this.statusCode = data.__status__ as number;
        delete data.__headers__;
        delete data.__status__;
      }
      if (data.__sm__ && typeof data.__sm__ === 'object') {
        const metadata = data.__sm__ as Record<string, unknown>;
        this.metadataKey = Object.keys(metadata)[0];
        this.data = this.metadataKey ? metadata[this.metadataKey] : metadata;
        return;
      }
    }
    this.data = value;
  }
}
export class ErrorEvent extends ChannelEvent<'c'> {
  readonly status = ErrorStatus.NETWORK_ERROR;
  constructor(readonly errorCode: number) { super(ChannelEventType.ERROR); }
}
export type WebChannelEvent = OpenEvent | CloseEvent | MessageEvent | ErrorEvent;

/** Public message/event facade over the protocol state machine. */
export class WebChannel extends EventTarget<WebChannelEvent> {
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
  private readonly sendRawJson: boolean;

  constructor(url: string, options: WebChannelOptions = {},
              private readonly support: Support = new BrowserSupport()) {
    super();
    this.channel = new WebChannelBase(url, options, {
      channelOpened: () => this.emit(new OpenEvent()),
      channelHandleArray: (_channel, data) => this.emit(new MessageEvent(data)),
      channelError: (_channel, error) => this.emit(new ErrorEvent(error)),
      channelClosed: () => this.emit(new CloseEvent()),
    }, support);
    this.sendRawJson = !!options.sendRawJson;
  }
  open(): void {
    if (this.isDisposed()) throw new Error('WebChannel can only be opened once');
    this.channel.open();
  }
  close(): void { this.channel.close(); }
  halfClose(): never { throw new Error('Not implemented'); }
  send(message: MessageData): void {
    if (this.channel.isClosed() || this.isDisposed()) throw new Error('Cannot send on a closed WebChannel');
    if (message === null || (typeof message !== 'string' && typeof message !== 'object')) {
      throw new TypeError('Only object or string messages are supported');
    }
    const map = typeof message === 'string' ? {[RAW_DATA_KEY]: message}
      : this.sendRawJson ? {[RAW_DATA_KEY]: this.support.stringifyJson(message)} : message as MessageMap;
    this.channel.sendMap(map, typeof message === 'string' ? message : undefined);
  }
  override dispose(): void {
    if (this.isDisposed()) return;
    // Like the original wrapper, dispose does not dispatch CLOSE.
    this.removeAllListeners();
    this.close();
    super.dispose();
  }
  getRuntimeProperties(): RuntimeProperties {
    return {
      getConcurrentRequestLimit: () => this.channel.getConcurrentRequestLimit(),
      isSpdyEnabled: () => this.channel.getConcurrentRequestLimit() > 1,
      getPendingRequestCount: () => this.channel.getPendingRequestCount(),
      getNonAckedMessages: () => this.channel.getNonAckedMaps().map(item => item.rawString ?? this.toMessage(item.map)),
      getNonAckedMessageGap: () => this.channel.getNonAckedMessageGap(),
      getHttpSessionId: () => this.channel.getHttpSessionId(),
      getLastStatusCode: () => this.channel.getLastStatusCode(),
      getLastResponseHeaders: () => this.channel.getLastResponseHeaders(),
      commit: callback => { this.channel.setForwardChannelFlushCallback(callback); },
    };
  }
  private toMessage(map: MessageMap): MessageData {
    const value = map instanceof Map ? map.get(RAW_DATA_KEY) : map[RAW_DATA_KEY];
    if (typeof value === 'string') return this.sendRawJson ? this.support.parseJson(value) as MessageData : value;
    return map;
  }
  private emit(event: WebChannelEvent): void {
    // WebChannelBase isolates handler/listener exceptions around this callback.
    this.dispatchEvent(event);
  }
}

export interface WebChannelTransport {
  createWebChannel(url: string, options?: WebChannelOptions): WebChannel;
}
/** A factory supplies a fresh execution context for each channel. */
export function createWebChannelTransport(
  supportFactory: (options: WebChannelOptions) => Support = () => new BrowserSupport(),
): WebChannelTransport {
  return {createWebChannel: (url, options = {}) => new WebChannel(url, options, supportFactory(options))};
}
