/*
 * Copyright 2026 Google LLC
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

#ifndef WEB_STREAM_CPP_SRC_TLS_SERVER_H_
#define WEB_STREAM_CPP_SRC_TLS_SERVER_H_

#include <event2/bufferevent.h>
#include <event2/event.h>
#include <event2/listener.h>

#include <functional>
#include <memory>
#include <string>
#include <vector>

#include "tls_context.h"
#include "web_stream.h"

class ServerHandshake;
class BufferEventWebStream;

constexpr size_t kDefaultMaxTlsConnections = 10000;

class TlsServer {
 public:
  using StreamCallback = std::function<void(WebStream*)>;
  using ErrorCallback = std::function<void(int)>;

  TlsServer(event_base* base,
            int port,
            const std::string& ca_file,
            const std::string& cert_file,
            const std::string& key_file);
  ~TlsServer();

  bool Init();
  // Configure before Init(); true enables mTLS.
  void SetRequireClientCertificate(bool required) { require_client_cert_ = required; }
  void SetHost(std::string host) { host_ = std::move(host); }
  int bound_port() const;
  // Event-loop-thread-only: stop accepting, retaining established streams.
  void StopAccepting();
  void SetOnStream(StreamCallback cb);
  void SetOnError(ErrorCallback cb) { on_error_ = std::move(cb); }
  void SetMaxConnections(size_t max_connections) { max_connections_ = max_connections; }
  size_t active_connections() const { return active_handshakes_.size() + active_streams_.size(); }
  int Run();

 private:
  static void AcceptConnCb(evconnlistener* listener,
                           evutil_socket_t fd,
                           sockaddr* address,
                           int socklen,
                           void* ctx);
  static void AcceptErrorCb(evconnlistener* listener,
                            void* ctx);

  void RemoveHandshake(ServerHandshake* handshake);
  void RemoveStream(BufferEventWebStream* stream);

  event_base* base_;

  int port_;
  std::string host_;

  std::string ca_file_;
  std::string cert_file_;
  std::string key_file_;
  bool require_client_cert_ = false;

  evconnlistener* listener_;

  TlsContext tls_ctx_;

  StreamCallback on_stream_;
  ErrorCallback on_error_;

  size_t max_connections_ = kDefaultMaxTlsConnections;

  std::vector<std::unique_ptr<ServerHandshake>> active_handshakes_;
  std::vector<std::unique_ptr<BufferEventWebStream>> active_streams_;
};

#endif  // WEB_STREAM_CPP_SRC_TLS_SERVER_H_
