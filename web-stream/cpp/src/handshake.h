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

#ifndef WEB_STREAM_CPP_SRC_HANDSHAKE_H_
#define WEB_STREAM_CPP_SRC_HANDSHAKE_H_

#include <event2/buffer.h>
#include <event2/bufferevent.h>

#include <functional>
#include <memory>
#include <string>

#include "http_headers.h"

constexpr size_t kDefaultMaxHeaderSize = 64 * 1024;       // 64 KB
constexpr int kDefaultHandshakeTimeoutSeconds = 10;    // 10 seconds

class ClientHandshake {
 public:
  using OnOpenCallback = std::function<void(bufferevent*)>;
  using OnErrorCallback = std::function<void()>;

  ClientHandshake(bufferevent* bev, OnOpenCallback on_open, OnErrorCallback on_error,
                  size_t max_header_size = kDefaultMaxHeaderSize,
                  int timeout_seconds = kDefaultHandshakeTimeoutSeconds,
                  const std::string& path = "/",
                  HttpHeaders additional_headers = {},
                  const std::string& authority = "localhost");
  ~ClientHandshake();

  void Start();

 private:
  static void ReadCb(bufferevent* bev, void* ctx);
  static void EventCb(bufferevent* bev, short what, void* ctx);

  void HandleRead();
  void HandleEvent(short what);
  void InvokeError();

  bufferevent* bev_;

  OnOpenCallback on_open_;
  OnErrorCallback on_error_;
  size_t max_header_size_;
  int timeout_seconds_;
  std::string path_;
  HttpHeaders additional_headers_;
  std::string authority_;
};

class ServerHandshake {
 public:
  using OnOpenCallback = std::function<void(bufferevent*, const std::string& path)>;
  using LegacyOnOpenCallback = std::function<void(bufferevent*)>;
  using RequestOnOpenCallback =
      std::function<void(bufferevent*, const std::string&, const HttpHeaders&)>;
  using OnErrorCallback = std::function<void()>;
  using CleanupCallback = std::function<void(ServerHandshake*)>;

  ServerHandshake(bufferevent* bev, OnOpenCallback on_open, OnErrorCallback on_error,
                  CleanupCallback cleanup = nullptr,
                  size_t max_header_size = kDefaultMaxHeaderSize,
                  int timeout_seconds = kDefaultHandshakeTimeoutSeconds);

  ServerHandshake(bufferevent* bev, RequestOnOpenCallback on_open, OnErrorCallback on_error,
                  CleanupCallback cleanup = nullptr,
                  size_t max_header_size = kDefaultMaxHeaderSize,
                  int timeout_seconds = kDefaultHandshakeTimeoutSeconds);

  ServerHandshake(bufferevent* bev, LegacyOnOpenCallback on_open, OnErrorCallback on_error,
                  CleanupCallback cleanup = nullptr,
                  size_t max_header_size = kDefaultMaxHeaderSize,
                  int timeout_seconds = kDefaultHandshakeTimeoutSeconds);
  ~ServerHandshake();

  void Start();

  const std::string& path() const { return path_; }

 private:
  static void ReadCb(bufferevent* bev, void* ctx);
  static void EventCb(bufferevent* bev, short what, void* ctx);

  void HandleRead();
  void HandleEvent(short what);
  void InvokeError();

  bufferevent* bev_;

  RequestOnOpenCallback on_open_;
  OnErrorCallback on_error_;
  CleanupCallback cleanup_;
  size_t max_header_size_;
  int timeout_seconds_;
  std::string path_;
};

#endif  // WEB_STREAM_CPP_SRC_HANDSHAKE_H_
