/** Copyright The Closure Library Authors. SPDX-License-Identifier: Apache-2.0 */
import {BrowserSupport} from './support/browsersupport.js';
import {WebChannelBaseTransport} from './xplat/webchannelbasetransport.js';
import type {WebChannelOptions} from './types.js';
export {InternalChannel as WebChannel, OpenEvent, CloseEvent, MessageEvent, ErrorEvent} from './xplat/webchannelbasetransport.js';
export type {WebChannelEvent} from './xplat/webchannelbasetransport.js';
export {ErrorEnum as ChannelError, WebChannelBase} from './xplat/webchannelbase.js';
export {Support} from './xplat/support.js';
export {WebChannelTransports} from './xplat/webchanneltransports.js';
export {BrowserSupport};
export * from './types.js';
export * from './support/requeststats.js';
export {ChannelEvent, EventTarget} from './xplat/support.js';
export function createWebChannelTransport(): WebChannelBaseTransport {
  return new WebChannelBaseTransport((options: WebChannelOptions) => new BrowserSupport(options));
}
export type WebChannelTransport = WebChannelBaseTransport;
// Retained numeric values for consumers of the historical bundle's exports.
export const ErrorCode = {
  NO_ERROR: 0, ACCESS_DENIED: 1, FILE_NOT_FOUND: 2, FF_SILENT_ERROR: 3, CUSTOM_ERROR: 4,
  EXCEPTION: 5, HTTP_ERROR: 6, ABORT: 7, TIMEOUT: 8, OFFLINE: 9,
  getDebugMessage(code: number): string {
    const messages: Record<number, string> = {
      0: 'No Error', 1: 'Access denied to content document', 2: 'File not found',
      3: 'Firefox silently errored', 4: 'Application custom error', 5: 'An exception occurred',
      6: 'Http response at 400 or 500 level', 7: 'Request was aborted',
      8: 'Request timed out', 9: 'The resource is not available offline',
    };
    return messages[code] ?? 'Unrecognized error code';
  },
} as const;
export const EventType = {
  COMPLETE: 'complete', SUCCESS: 'success', ERROR: 'error', ABORT: 'abort', READY: 'ready',
  READY_STATE_CHANGE: 'readystatechange', TIMEOUT: 'timeout', INCREMENTAL_DATA: 'incrementaldata',
  PROGRESS: 'progress', DOWNLOAD_PROGRESS: 'downloadprogress', UPLOAD_PROGRESS: 'uploadprogress',
} as const;
