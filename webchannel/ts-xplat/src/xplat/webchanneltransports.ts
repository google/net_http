/** Copyright The Closure Library Authors. SPDX-License-Identifier: Apache-2.0 */
import type {Support} from './support.js';
import {WebChannelBaseTransport} from './webchannelbasetransport.js';
export class WebChannelTransports {
  static createTransport(support: Support): WebChannelBaseTransport {
    return new WebChannelBaseTransport(() => support);
  }
}
