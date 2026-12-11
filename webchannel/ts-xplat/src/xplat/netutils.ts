/** Copyright The Closure Library Authors. SPDX-License-Identifier: Apache-2.0
 * Port of java/.../xplat/NetUtils.java; browser differences are marked JS. */
import {Support, RequestReadyState, RequestErrorCode} from './support.js';
import type {HttpRequest, UriBuilder, RequestReadyStateChangeHandler, TimeoutHandler} from './support.js';
export interface TestNetworkCallback {onTestNetworkResult(result: boolean): void}
/**
 * Pings the network to check if an error is a server error or user's network error.
 *
 * <p>NOTE: Designed to be called only once during the lifetime of a WebChannel instance.
 */
export class NetUtils implements RequestReadyStateChangeHandler, TimeoutHandler {
  static readonly NETWORK_TIMEOUT_MS: number = 10 * 1000;

  private callback: TestNetworkCallback;
  private support: Support;

  // JS: release the diagnostic request/timer after its first result.
  private request: HttpRequest | null = null;
  private watchDogTimer: unknown | null;

  // Result of the test network request will only be sent once.
  private isTestNetworkResultCalled: boolean = false;

  constructor(callback: TestNetworkCallback, support: Support) {
    this.callback = callback;
    this.watchDogTimer = null;
    this.support = support;
  }


  public testNetwork(uri: UriBuilder | null): void {
    const {request, uri: networkUri} = this.support.newNetworkRequest(uri);
    this.request = request;
    request.setReadyStateChangeHandler(this);

    this.watchDogTimer = this.support.setTimeout(this, NetUtils.NETWORK_TIMEOUT_MS);
    request.send(networkUri, "GET", null, null);
  }

  public onReadyStateChangeEvent(request: HttpRequest): void {
    let readyState = request.getReadyState();
    let errorCode = request.getLastErrorCode();

    if (readyState != RequestReadyState.COMPLETE) {
      return;
    }

    if (errorCode == RequestErrorCode.TIMEOUT) {
      this.onTestNetworkResult("TestPingServer: timeout", false);
      return;
    }

    let statusCode = request.getStatus();
    if (statusCode >= 200 && statusCode < 300) {
      // Typical status code from `/test?MODE=network` is 204 (No Content).
      this.onTestNetworkResult("TestPingServer: ok", true);
    } else {
      this.onTestNetworkResult("TestPingServer: server error (" + statusCode + ")", false);
    }
  }

  public onTimeout(): void {
    this.onTestNetworkResult("TestPingServer: timeout (timer)", false);
  }

  private onTestNetworkResult(debugMessage: string, result: boolean): void {
    if (this.isTestNetworkResultCalled) {
      return;
    }
    this.isTestNetworkResultCalled = true;
    if (this.watchDogTimer !== null) this.support.clearTimeout(this.watchDogTimer);
    this.watchDogTimer = null;
    this.request?.setReadyStateChangeHandler(null);
    this.request?.abort();
    this.request = null;

    this.support.getDebugger().info(debugMessage);
    this.callback.onTestNetworkResult(result);
  }
}
