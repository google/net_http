/** Copyright The Closure Library Authors. SPDX-License-Identifier: Apache-2.0 */
/** Protocol headers shared by the core and the public WebChannel API. */
export const WebChannelConstants = {
  X_CLIENT_PROTOCOL: 'X-Client-Protocol',
  X_CLIENT_PROTOCOL_WEB_CHANNEL: 'webchannel',
  X_CLIENT_WIRE_PROTOCOL: 'X-Client-Wire-Protocol',
  X_HTTP_SESSION_ID: 'X-HTTP-Session-Id',
  X_HTTP_INITIAL_RESPONSE: 'X-HTTP-Initial-Response',
  X_WEBCHANNEL_CONTENT_TYPE: 'X-WebChannel-Content-Type',
  X_WEBCHANNEL_CLIENT_PROFILE: 'X-WebChannel-Client-Profile',
} as const;
