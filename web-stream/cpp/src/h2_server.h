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

#ifndef WEB_STREAM_CPP_SRC_H2_SERVER_H_
#define WEB_STREAM_CPP_SRC_H2_SERVER_H_

#include <event2/bufferevent.h>
#include <event2/event.h>
#include <event2/listener.h>
#include <nghttp2/nghttp2.h>

#include <functional>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <utility>

#include "nghttp2_web_stream.h"

constexpr size_t kDefaultMaxH2Connections = 10000;

// H2Server listens for plain (cleartext) HTTP/2 (h2c) connections and
// exposes each incoming web-stream stream to the caller.
class H2Server {
 public:
  // Called once per accepted web-stream stream.  The callback owns no lifetime;
  // the stream is deleted by H2Server when the HTTP/2 stream closes.
  using StreamCallback = std::function<void(WebStream*)>;
  using ErrorCallback = std::function<void(int)>;

  H2Server(event_base* base,
           int port);
  ~H2Server();

  bool Init();
  void SetHost(std::string host) { host_ = std::move(host); }
  void SetOnError(ErrorCallback cb) { on_error_ = std::move(cb); }
  void StopAccepting();
  void SetMaxConcurrentStreams(uint32_t count) { max_streams_ = count; }
  int GetPort() const;
  void SetOnStream(StreamCallback cb);
  void SetMaxConnections(size_t max_connections) { max_connections_ = max_connections; }
  size_t active_connections() const { return active_sessions_count_; }
  int Run();

 private:
  // Per-connection state.
  struct Session {
    struct Http2Stream {
      std::unordered_map<std::string, std::string> headers;
      HttpHeaders request_headers;
      NGHTTP2WebStream* web_stream = nullptr;
    };

    H2Server* server;

    bufferevent* bev;

    nghttp2_session* h2session;

    // Tracks received headers and active web-streams per HTTP/2 stream.
    std::unordered_map<int32_t, Http2Stream> incoming_streams;
    bool transport_closed = false;
  };

  // libevent listener callbacks
  static void AcceptConnCb(evconnlistener*,
                           evutil_socket_t,
                           sockaddr*,
                           int,
                           void*);
  static void AcceptErrorCb(evconnlistener*,
                            void*);

  // libevent bufferevent callbacks
  static void ReadCallback(bufferevent*,
                           void*);
  static void WriteCallback(bufferevent*, void*);
  static void EventCallback(bufferevent*,
                            short,  // NOLINT(runtime/int)
                            void*);

  // nghttp2 session callbacks
  static nghttp2_ssize SendCallback(nghttp2_session*,
                                    const uint8_t*,
                                    size_t,
                                    int,
                                    void*);
  static int OnHeaderCallback(nghttp2_session*,
                              const nghttp2_frame*,
                              const uint8_t*,
                              size_t,
                              const uint8_t*,
                              size_t,
                              uint8_t,
                              void*);
  static int OnFrameRecvCallback(nghttp2_session*,
                                 const nghttp2_frame*,
                                 void*);
  static int OnDataChunkRecvCallback(nghttp2_session*,
                                     uint8_t,
                                     int32_t,
                                     const uint8_t*,
                                     size_t,
                                     void*);
  static int OnStreamCloseCallback(nghttp2_session*,
                                   int32_t,
                                   uint32_t,
                                   void*);

  // nghttp2 data-source read callback (feeds NGHTTP2WebStream output to H2 DATA)
  static nghttp2_ssize DataSourceReadCallback(nghttp2_session*,
                                              int32_t,
                                              uint8_t*,
                                              size_t,
                                              uint32_t*,
                                              nghttp2_data_source*,
                                              void*);

  // Helper: tear down session resources on error or closure.
  static void HandleSessionError(Session* sess);

  // Helper: initialise an nghttp2 server session for a new connection.
  static nghttp2_session* CreateH2Session(Session* sess);

  event_base* base_;

  int port_;
  std::string host_;

  evconnlistener* listener_;

  StreamCallback on_stream_;
  ErrorCallback on_error_;
  std::unordered_set<Session*> sessions_;
  bool accepting_ = true;
  uint32_t max_streams_ = 100;

  size_t max_connections_ = kDefaultMaxH2Connections;
  size_t active_sessions_count_ = 0;
};

#endif  // WEB_STREAM_CPP_SRC_H2_SERVER_H_
