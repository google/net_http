// Copyright 2026 Google LLC
// Licensed under the Apache License, Version 2.0.

#ifndef WEB_STREAM_CPP_SRC_HTTP_HEADERS_H_
#define WEB_STREAM_CPP_SRC_HTTP_HEADERS_H_

#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

// Preserve order and duplicate fields. Names are lowercase; values are bytes.
using HttpHeaders = std::vector<std::pair<std::string, std::string>>;

inline HttpHeaders NormalizeAdditionalHeaders(HttpHeaders headers) {
  for (auto& [name, value] : headers) {
    if (name.empty()) throw std::invalid_argument("Empty HTTP header name");
    for (char& c : name) {
      if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
      if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
            std::string_view("!#$%&'*+-.^_`|~").find(c) != std::string_view::npos)) {
        throw std::invalid_argument("Invalid HTTP header name");
      }
    }
    for (unsigned char c : value) {
      if ((c < 32 && c != '\t') || c == 127) {
        throw std::invalid_argument("Invalid HTTP header value");
      }
    }
    for (const char* reserved : {"host", "content-type", "content-length",
         "transfer-encoding", "content-encoding", "connection", "upgrade",
         "keep-alive", "proxy-connection", "te", "trailer", "expect",
         "web-stream-extensions"}) {
      if (name == reserved) {
        throw std::invalid_argument("HTTP header is managed by web-stream");
      }
    }
  }
  return headers;
}

#endif  // WEB_STREAM_CPP_SRC_HTTP_HEADERS_H_
