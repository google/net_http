/** Copyright The Closure Library Authors. SPDX-License-Identifier: Apache-2.0
 * Port of java/.../xplat/ConnectionState.java; browser differences are marked JS. */
import {List} from './support.js';
export class ConnectionState {

  private handshakeResult: List<string> | null = null;

  private bufferingProxyResult: boolean | null = null;

  public getHandshakeResult(): List<string> | null {
    return this.handshakeResult;
  }

  public setHandshakeResult(handshakeResult: List<string>): void {
    this.handshakeResult = handshakeResult;
  }

  public getBufferingProxyResult(): boolean | null {
    return this.bufferingProxyResult;
  }

  public setBufferingProxyResult(bufferingProxyResult: boolean): void {
    this.bufferingProxyResult = bufferingProxyResult;
  }

  constructor() {}
}
