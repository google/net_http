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

#ifndef WEB_STREAM_CPP_SRC_WEB_STREAM_H_
#define WEB_STREAM_CPP_SRC_WEB_STREAM_H_

#include <cstddef>
#include <cstdint>
#include <functional>
#include <string>

#include "http_headers.h"

// WebStream is the common interface for all web-stream implementations.
//
// Both BufferEventWebStream (HTTP/1.1 upgrade over libevent) and
// NGHTTP2WebStream (HTTP/2 DATA frames) implement this interface so that
// callers can write transport-agnostic code.
//
// Instances are not thread-safe. Send, Close, callback configuration, and
// destruction must be serialized on the owning event-loop thread. Submit work
// from other threads through an event-loop command queue (as the Python Runtime
// does); a thread-safe bufferevent alone does not protect framing or lifetime.
class WebStream {
 public:
  using MessageCallback = std::function<void(uint8_t, const std::string&)>;
  using CloseCallback = std::function<void()>;
  using ErrorCallback = std::function<void()>;

  virtual ~WebStream() = default;

  virtual void SetOnMessage(MessageCallback cb) = 0;

  // Set the callback triggered when the stream closes cleanly.
  //
  // This callback is invoked ONLY when the stream closed at a message boundary
  // (i.e. not in the middle of a message) AND the underlying transport
  // reached EOF cleanly without any errors.
  // If the stream is closed prematurely or an error occurs, SetOnError is
  // fired instead.
  virtual void SetOnClose(CloseCallback cb) = 0;

  // Set the callback triggered when the stream encounters an error or is
  // closed prematurely.
  virtual void SetOnError(ErrorCallback cb) = 0;

  virtual int SendText(const std::string& msg) = 0;
  virtual int SendBinary(const std::string& msg) = 0;
  virtual int SendMetadata(const std::string& msg) = 0;

  // Signal EOF to the underlying HTTP message body.
  // Returns 0 on success, or -1 if Close() has already been called.
  virtual int Close() = 0;

  virtual const std::string& path() const {
    static const std::string empty;
    return empty;
  }

  const HttpHeaders& request_headers() const { return request_headers_; }
  void set_request_headers(HttpHeaders headers) {
    request_headers_ = std::move(headers);
  }

 private:
  HttpHeaders request_headers_;
};

// Event-loop-only buffer and lifetime controls used by asynchronous bindings.
// Keeping this separate leaves custom WebStream implementations unchanged.
class BufferedWebStream : public WebStream {
 public:
  virtual void SetReadEnabled(bool enabled) = 0;
  virtual void SetMaxMessageSize(size_t bytes) = 0;
  virtual size_t PendingWriteBytes() const = 0;
  virtual void SetWriteLowWatermark(size_t bytes) = 0;
  virtual void SetOnWritable(std::function<void()> callback) = 0;
  virtual void SetOnDestroy(std::function<void()> callback) = 0;
  // A peer reset forbids further writes, but buffered inbound data may remain.
  virtual bool IsReset() const { return false; }
  virtual void Abort() = 0;
};

#endif  // WEB_STREAM_CPP_SRC_WEB_STREAM_H_
