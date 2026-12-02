// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

#include "handshake.h"

#include <absl/log/log.h>
#include <event2/buffer.h>
#include <event2/bufferevent.h>
#include <event2/event.h>
#include <picohttpparser.h>

#include <algorithm>
#include <cstring>
#include <sstream>
#include <string_view>

namespace {

bool EqualsIgnoreCase(std::string_view a, std::string_view b) {
  if (a.size() != b.size()) {
    return false;
  }
  return std::equal(a.begin(), a.end(), b.begin(), [](char char_a, char char_b) {
    return std::tolower(static_cast<unsigned char>(char_a)) == std::tolower(static_cast<unsigned char>(char_b));
  });
}

bool CheckHeader(const phr_header* headers,
                 size_t num_headers,
                 std::string_view target_name,
                 std::string_view target_value) {
  for (size_t i = 0; i < num_headers; ++i) {
    std::string_view name(headers[i].name, headers[i].name_len);
    std::string_view value(headers[i].value, headers[i].value_len);
    if (EqualsIgnoreCase(name, target_name) && EqualsIgnoreCase(value, target_value)) {
      return true;
    }
  }
  return false;
}

bool HasHeader(const phr_header* headers,
               size_t num_headers,
               std::string_view target_name) {
  for (size_t i = 0; i < num_headers; ++i) {
    std::string_view name(headers[i].name, headers[i].name_len);
    if (EqualsIgnoreCase(name, target_name)) {
      return true;
    }
  }
  return false;
}

std::string_view GetHeaderValue(const phr_header* headers,
                                size_t num_headers,
                                std::string_view target_name) {
  for (size_t i = 0; i < num_headers; ++i) {
    std::string_view name(headers[i].name, headers[i].name_len);
    if (EqualsIgnoreCase(name, target_name)) {
      return std::string_view(headers[i].value, headers[i].value_len);
    }
  }
  return {};
}

bool CheckHeaderContains(const phr_header* headers,
                         size_t num_headers,
                         std::string_view target_name,
                         std::string_view target_substring) {
  std::string sub_lower(target_substring);
  std::transform(sub_lower.begin(), sub_lower.end(), sub_lower.begin(), ::tolower);

  for (size_t i = 0; i < num_headers; ++i) {
    std::string_view name(headers[i].name, headers[i].name_len);
    if (EqualsIgnoreCase(name, target_name)) {
      std::string_view value(headers[i].value, headers[i].value_len);
      std::string val_lower(value);
      std::transform(val_lower.begin(), val_lower.end(), val_lower.begin(), ::tolower);
      if (val_lower.find(sub_lower) != std::string::npos) {
        return true;
      }
    }
  }
  return false;
}

bool IsHttpWhitespace(char c) {
  return c == ' ' || c == '\t';
}

std::vector<std::string_view> SplitAndTrim(std::string_view s) {
  std::vector<std::string_view> result;
  size_t start = 0;
  while (start < s.size()) {
    size_t comma = s.find(',', start);
    std::string_view token = (comma == std::string_view::npos) ? s.substr(start) : s.substr(start, comma - start);
    // Trim whitespace
    while (!token.empty() && IsHttpWhitespace(token.front())) {
      token.remove_prefix(1);
    }
    while (!token.empty() && IsHttpWhitespace(token.back())) {
      token.remove_suffix(1);
    }
    if (!token.empty()) {
      result.push_back(token);
    }
    if (comma == std::string_view::npos) {
      break;
    }
    start = comma + 1;
  }
  return result;
}

bool ValidateTransferEncoding(const phr_header* headers, size_t num_headers) {
  for (size_t i = 0; i < num_headers; ++i) {
    std::string_view name(headers[i].name, headers[i].name_len);
    if (EqualsIgnoreCase(name, "transfer-encoding")) {
      std::string_view value(headers[i].value, headers[i].value_len);
      std::vector<std::string_view> tokens = SplitAndTrim(value);
      if (tokens.empty()) {
        VLOG(2) << "Empty Transfer-Encoding header value";

        return false;
      }
      for (std::string_view token : tokens) {
        if (EqualsIgnoreCase(token, "chunked")) {
          // Valid chunked token
        } else {
          VLOG(2) << "Unsupported Transfer-Encoding token: " << token;

          return false;
        }
      }
    }
  }
  return true;
}

bool ValidateHeaders(const phr_header* headers, size_t num_headers) {
  bool has_content_encoding = HasHeader(headers, num_headers, "content-encoding");
  if (has_content_encoding) {
    VLOG(2) << "Content-Encoding support is not implemented yet";

    return false;
  }

  bool has_content_length = HasHeader(headers, num_headers, "content-length");
  if (has_content_length) {
    VLOG(2) << "Content-Length support is not implemented yet";

    return false;
  }

  bool has_connection_close = CheckHeaderContains(headers, num_headers, "connection", "close");
  if (has_connection_close) {
    VLOG(2) << "Connection: close support is not implemented yet";

    return false;
  }

  bool has_connection_upgrade = CheckHeaderContains(headers, num_headers, "connection", "upgrade");
  if (has_connection_upgrade) {
    VLOG(2) << "Connection: upgrade is not supported by web-stream";

    return false;
  }

  bool has_upgrade = HasHeader(headers, num_headers, "upgrade");
  if (has_upgrade) {
    VLOG(2) << "Upgrade header is not supported by web-stream";

    return false;
  }

  bool te_valid = ValidateTransferEncoding(headers, num_headers);
  if (!te_valid) {
    return false;
  }

  return true;
}

}  // namespace

// ---- ClientHandshake Implementation ----

ClientHandshake::ClientHandshake(bufferevent* bev,
                                 OnOpenCallback on_open,
                                 OnErrorCallback on_error,
                                 size_t max_header_size,
                                 int timeout_seconds,
                                 const std::string& path,
                                 HttpHeaders additional_headers,
                                 const std::string& authority)
    : bev_(bev),
      on_open_(std::move(on_open)),
      on_error_(std::move(on_error)),
      max_header_size_(max_header_size),
      timeout_seconds_(timeout_seconds),
      path_(path),
      additional_headers_(NormalizeAdditionalHeaders(std::move(additional_headers))),
      authority_(authority) {}

ClientHandshake::~ClientHandshake() {
  if (bev_) {
    bufferevent_free(bev_);
  }
}

void ClientHandshake::Start() {
  bufferevent_setcb(bev_, ReadCb, nullptr, EventCb, this);

  if (timeout_seconds_ > 0) {
    struct timeval tv = {timeout_seconds_, 0};
    bufferevent_set_timeouts(bev_, &tv, nullptr);
  }

  int enable_rv = bufferevent_enable(bev_, EV_READ | EV_WRITE);
  if (enable_rv != 0) {
    VLOG(1) << "bufferevent_enable() failed";

    InvokeError();

    return;
  }

  std::stringstream ss;
  ss << "POST " << (path_.empty() ? "/" : path_) << " HTTP/1.1\r\n";
  ss << "Host: " << authority_ << "\r\n";
  ss << "Content-Type: application/web-stream\r\n";
  ss << "Transfer-Encoding: chunked\r\n";
  for (const auto& [name, value] : additional_headers_) {
    ss << name << ": " << value << "\r\n";
  }
  ss << "\r\n";
  std::string data = ss.str();
  int write_rv = bufferevent_write(bev_, data.c_str(), data.length());
  if (write_rv != 0) {
    VLOG(3) << "bufferevent_write() failed";

    InvokeError();
  }
}

void ClientHandshake::ReadCb(bufferevent* bev, void* ctx) {
  static_cast<ClientHandshake*>(ctx)->HandleRead();
}

void ClientHandshake::EventCb(bufferevent* bev, short what, void* ctx) {
  static_cast<ClientHandshake*>(ctx)->HandleEvent(what);
}

void ClientHandshake::HandleRead() {
  evbuffer* input = bufferevent_get_input(bev_);

  size_t len = evbuffer_get_length(input);
  if (len == 0) {
    return;
  }

  if (len > max_header_size_) {
    VLOG(2) << "Client handshake header size exceeded limit: " << len;

    InvokeError();

    return;
  }

  const char* data = reinterpret_cast<const char*>(evbuffer_pullup(input, -1));
  if (!data) {
    ABSL_UNREACHABLE();
  }

  int minor_version;
  int status;
  const char* msg;
  size_t msg_len;
  struct phr_header headers[100];
  size_t num_headers = 100;

  int parse_rv = phr_parse_response(data, len, &minor_version, &status, &msg, &msg_len, headers, &num_headers, 0);
  if (parse_rv == -1) {
    VLOG(2) << "Failed to parse client handshake HTTP response";

    InvokeError();

    return;
  }
  if (parse_rv == -2) {
    return;  // Incomplete headers, wait for more data
  }

  if (status != 200) {
    VLOG(2) << "Bad client handshake response status: " << status;

    InvokeError();

    return;
  }

  if (minor_version < 1) {
    VLOG(2) << "HTTP version must be at least 1.1, got 1." << minor_version;

    InvokeError();

    return;
  }

  bool has_valid_ct = CheckHeader(headers, num_headers, "content-type", "application/web-stream");
  if (!has_valid_ct) {
    VLOG(2) << "Client handshake response missing web-stream Content-Type!";

    InvokeError();

    return;
  }

  bool headers_valid = ValidateHeaders(headers, num_headers);
  if (!headers_valid) {
    InvokeError();

    return;
  }

  int drain_rv = evbuffer_drain(input, parse_rv);
  if (drain_rv != 0) {
    VLOG(3) << "evbuffer_drain() failed";

    InvokeError();

    return;
  }

  // The handshake deadline must not become an idle timeout for the stream.
  if (bufferevent_set_timeouts(bev_, nullptr, nullptr) != 0) {
    VLOG(1) << "Failed to clear client handshake timeout";
    InvokeError();
    return;
  }

  // Handshake successful. Hand over bufferevent and trigger success callback.
  bufferevent* bev = bev_;
  bev_ = nullptr;  // Release ownership

  // Disable callbacks on the bufferevent before handing it over
  bufferevent_setcb(bev, nullptr, nullptr, nullptr, nullptr);

  auto on_open = std::move(on_open_);
  on_open(bev);
}

void ClientHandshake::HandleEvent(short what) {
  if (what & BEV_EVENT_CONNECTED) {
    return;
  }

  if (what & BEV_EVENT_ERROR) {
    int err = EVUTIL_SOCKET_ERROR();
    if (err != 0) {
      VLOG(2) << "Error during client handshake: "
              << evutil_socket_error_to_string(err);
    } else {
      VLOG(2) << "Error during client handshake";
    }
  }

  if (what & (BEV_EVENT_EOF | BEV_EVENT_ERROR | BEV_EVENT_TIMEOUT)) {
    InvokeError();
  }
}

void ClientHandshake::InvokeError() {
  auto on_error = std::move(on_error_);
  if (on_error) {
    on_error();
  }
}

// ---- ServerHandshake Implementation ----

ServerHandshake::ServerHandshake(bufferevent* bev,
                                 OnOpenCallback on_open,
                                 OnErrorCallback on_error,
                                 CleanupCallback cleanup,
                                 size_t max_header_size,
                                 int timeout_seconds)
    : ServerHandshake(bev,
          [cb = std::move(on_open)](bufferevent* b, const std::string& path,
                                   const HttpHeaders&) { if (cb) cb(b, path); },
          std::move(on_error), std::move(cleanup), max_header_size, timeout_seconds) {}

ServerHandshake::ServerHandshake(bufferevent* bev,
                                 RequestOnOpenCallback on_open,
                                 OnErrorCallback on_error,
                                 CleanupCallback cleanup,
                                 size_t max_header_size,
                                 int timeout_seconds)
    : bev_(bev),
      on_open_(std::move(on_open)),
      on_error_(std::move(on_error)),
      cleanup_(std::move(cleanup)),
      max_header_size_(max_header_size),
      timeout_seconds_(timeout_seconds) {}

ServerHandshake::ServerHandshake(bufferevent* bev,
                                 LegacyOnOpenCallback on_open,
                                 OnErrorCallback on_error,
                                 CleanupCallback cleanup,
                                 size_t max_header_size,
                                 int timeout_seconds)
    : bev_(bev),
      on_open_([cb = std::move(on_open)](bufferevent* b, const std::string&, const HttpHeaders&) {
        if (cb) cb(b);
      }),
      on_error_(std::move(on_error)),
      cleanup_(std::move(cleanup)),
      max_header_size_(max_header_size),
      timeout_seconds_(timeout_seconds) {}

ServerHandshake::~ServerHandshake() {
  if (bev_) {
    bufferevent_free(bev_);
  }
}

void ServerHandshake::Start() {
  bufferevent_setcb(bev_, ReadCb, nullptr, EventCb, this);

  if (timeout_seconds_ > 0) {
    struct timeval tv = {timeout_seconds_, 0};
    bufferevent_set_timeouts(bev_, &tv, nullptr);
  }

  int enable_rv = bufferevent_enable(bev_, EV_READ | EV_WRITE);
  if (enable_rv != 0) {
    VLOG(1) << "bufferevent_enable() failed";

    InvokeError();

    return;
  }
}

void ServerHandshake::ReadCb(bufferevent* bev, void* ctx) {
  static_cast<ServerHandshake*>(ctx)->HandleRead();
}

void ServerHandshake::EventCb(bufferevent* bev, short what, void* ctx) {
  static_cast<ServerHandshake*>(ctx)->HandleEvent(what);
}

void ServerHandshake::HandleRead() {
  evbuffer* input = bufferevent_get_input(bev_);

  size_t len = evbuffer_get_length(input);
  if (len == 0) {
    return;
  }

  if (len > max_header_size_) {
    VLOG(2) << "Server handshake header size exceeded limit: " << len;

    InvokeError();

    return;
  }

  const char* data = reinterpret_cast<const char*>(evbuffer_pullup(input, -1));
  if (!data) {
    ABSL_UNREACHABLE();
  }

  int minor_version;
  const char* method;
  size_t method_len;
  const char* path;
  size_t path_len;
  struct phr_header headers[100];
  size_t num_headers = 100;

  int parse_rv = phr_parse_request(data, len, &method, &method_len, &path, &path_len, &minor_version, headers, &num_headers, 0);
  if (parse_rv == -1) {
    VLOG(2) << "Failed to parse server handshake HTTP request";

    InvokeError();

    return;
  }
  if (parse_rv == -2) {
    return;  // Incomplete headers, wait for more data
  }

  // Reject obsolete folded fields rather than accepting ambiguous metadata.
  for (size_t i = 0; i < num_headers; ++i) {
    if (!headers[i].name) {
      InvokeError();
      return;
    }
  }

  path_ = std::string(path, path_len);

  if (minor_version < 1) {
    VLOG(2) << "HTTP version must be at least 1.1, got 1." << minor_version;

    InvokeError();

    return;
  }

  bool has_valid_ct = CheckHeader(headers, num_headers, "content-type", "application/web-stream");
  if (!has_valid_ct) {
    VLOG(2) << "Missing web-stream Content-Type!";

    InvokeError();

    return;
  }

  bool headers_valid = ValidateHeaders(headers, num_headers);
  if (!headers_valid) {
    InvokeError();

    return;
  }

  HttpHeaders request_headers;
  for (size_t i = 0; i < num_headers; ++i) {
    std::string name(headers[i].name, headers[i].name_len);
    std::transform(name.begin(), name.end(), name.begin(), [](unsigned char c) {
      return static_cast<char>(std::tolower(c));
    });
    request_headers.emplace_back(std::move(name),
                                std::string(headers[i].value, headers[i].value_len));
  }

  int drain_rv = evbuffer_drain(input, parse_rv);
  if (drain_rv != 0) {
    VLOG(3) << "evbuffer_drain() failed";

    InvokeError();

    return;
  }

  // Send the HTTP 200 response
  std::stringstream ss;
  ss << "HTTP/1.1 200 OK\r\n";
  ss << "Content-Type: application/web-stream\r\n";
  ss << "Transfer-Encoding: chunked\r\n";
  ss << "\r\n";  // End of headers
  std::string response_data = ss.str();
  int write_rv = bufferevent_write(bev_, response_data.c_str(), response_data.length());
  if (write_rv != 0) {
    VLOG(3) << "bufferevent_write() failed";

    InvokeError();

    return;
  }

  // The handshake deadline must not become an idle timeout for the stream.
  if (bufferevent_set_timeouts(bev_, nullptr, nullptr) != 0) {
    VLOG(1) << "Failed to clear server handshake timeout";
    InvokeError();
    return;
  }

  // Handshake successful. Hand over bufferevent and trigger success callback.
  bufferevent* bev = bev_;
  bev_ = nullptr;  // Release ownership

  // Disable callbacks on the bufferevent before handing it over
  bufferevent_setcb(bev, nullptr, nullptr, nullptr, nullptr);

  auto on_open = std::move(on_open_);
  auto cleanup = std::move(cleanup_);
  auto* raw_ptr = this;
  if (on_open) {
    on_open(bev, path_, request_headers);
  }
  if (cleanup) {
    cleanup(raw_ptr);
  }
}

void ServerHandshake::HandleEvent(short what) {
  if (what & BEV_EVENT_ERROR) {
    int err = EVUTIL_SOCKET_ERROR();
    if (err != 0) {
      VLOG(2) << "Error during server handshake: "
              << evutil_socket_error_to_string(err);
    } else {
      VLOG(2) << "Error during server handshake";
    }
  }

  if (what & (BEV_EVENT_EOF | BEV_EVENT_ERROR | BEV_EVENT_TIMEOUT)) {
    InvokeError();
  }
}

void ServerHandshake::InvokeError() {
  auto on_error = std::move(on_error_);
  auto cleanup = std::move(cleanup_);
  auto* raw_ptr = this;
  if (on_error) {
    on_error();
  }
  if (cleanup) {
    cleanup(raw_ptr);
  }
}
