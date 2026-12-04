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

#include "h2_client.h"

#include <absl/log/log.h>
#include <absl/strings/numbers.h>
#include <netinet/tcp.h>

#include <algorithm>
#include <cstring>
#include <string>

#define H2C_MAKE_NV(name, value) \
  {                              \
      (uint8_t*)(name), (uint8_t*)(value), strlen(name), strlen(value), NGHTTP2_NV_FLAG_NONE}

H2Client::H2Client(event_base* base,
                   const std::string& host,
                   int port,
                   const std::string& path)
    : base_(base),
      host_(host),
      path_(path),
      port_(port),
      dns_base_(nullptr),
      session_(nullptr) {}

H2Client::~H2Client() {
  if (session_) {
    if (session_->web_stream) {
      delete session_->web_stream;
    }
    if (session_->h2session) {
      nghttp2_session_del(session_->h2session);
    }
    if (session_->bev) {
      bufferevent_free(session_->bev);
    }
    delete session_;
    session_ = nullptr;
  }

  if (dns_base_) {
    evdns_base_free(dns_base_, 0);
  }
}

bool H2Client::Init() {
  if (!base_) {
    VLOG(1) << "event_base is null";

    return false;
  }

  dns_base_ = evdns_base_new(base_,
                             1);
  if (!dns_base_) {
    VLOG(1) << "evdns_base_new() failed";

    return false;
  }

  bufferevent* bev = bufferevent_socket_new(base_,
                                            -1,
                                            BEV_OPT_CLOSE_ON_FREE);
  if (!bev) {
    VLOG(1) << "bufferevent_socket_new() failed";

    return false;
  }

  session_ = new Session;
  session_->client = this;
  session_->bev = bev;
  session_->h2session = nullptr;
  session_->web_stream = nullptr;
  session_->h2_stream_id = -1;
  session_->response_status = 0;

  bufferevent_setcb(bev,
                    ReadCallback,
                    WriteCallback,
                    EventCallback,
                    session_);

  int enable_rv = bufferevent_enable(bev,
                                     EV_READ | EV_WRITE);
  if (enable_rv != 0) {
    VLOG(1) << "bufferevent_enable() failed";

    return false;
  }

  const int family = host_.find(':') == std::string::npos ? AF_INET : AF_INET6;
  int connect_rv = bufferevent_socket_connect_hostname(bev,
                                                       dns_base_,
                                                       family,
                                                       host_.c_str(),
                                                       port_);
  if (connect_rv < 0) {
    VLOG(1) << "bufferevent_socket_connect_hostname() failed";

    return false;
  }

  return true;
}

void H2Client::SetOnOpen(OpenCallback cb) { on_open_ = cb; }

void H2Client::SetOnError(ErrorCallback cb) { on_error_ = cb; }

int H2Client::Run() {
  return event_base_dispatch(base_);
}

int H2Client::Stop() {
  if (base_) {
    return event_base_loopexit(base_, nullptr);
  }
  return -1;
}

// ---- libevent bufferevent callbacks ----

void H2Client::WriteCallback(bufferevent*, void* context) {
  auto* sess = static_cast<Session*>(context);
  if (sess->web_stream) sess->web_stream->OnWritable();
}

void H2Client::ReadCallback(bufferevent* bev,
                            void* ctx) {
  Session* sess = static_cast<Session*>(ctx);

  if (!sess->h2session) {
    return;
  }

  evbuffer* input = bufferevent_get_input(bev);

  size_t len = evbuffer_get_length(input);
  if (len == 0) {
    return;
  }

  unsigned char* data = evbuffer_pullup(input,
                                        -1);
  ssize_t recv_len = nghttp2_session_mem_recv(sess->h2session,
                                              data,
                                              len);
  if (recv_len < 0) {
    VLOG(1) << "nghttp2_session_mem_recv() failed: "
            << nghttp2_strerror(static_cast<int>(recv_len));

    sess->client->HandleSessionError(sess);

    return;
  }

  int drain_rv = evbuffer_drain(input, static_cast<size_t>(recv_len));
  if (drain_rv != 0) {
    VLOG(3) << "evbuffer_drain() failed";

    sess->client->HandleSessionError(sess);

    return;
  }

  // nghttp2_session_mem_recv() only processes incoming frames; it does not
  // transmit anything. Processing received frames may cause nghttp2 to
  // internally queue outgoing frames (e.g. SETTINGS_ACK, WINDOW_UPDATE).
  // Call nghttp2_session_send() here to flush those queued frames via
  // SendCallback.
  int send_rv = nghttp2_session_send(sess->h2session);
  if (send_rv < 0) {
    VLOG(1) << "nghttp2_session_send() failed: "
            << nghttp2_strerror(send_rv);

    sess->client->HandleSessionError(sess);

    return;
  }
}

void H2Client::EventCallback(bufferevent* bev,
                             short what,  // NOLINT(runtime/int)
                             void* ctx) {
  Session* sess = static_cast<Session*>(ctx);

  if (what & BEV_EVENT_CONNECTED) {
    // Set TCP_NODELAY now that we have the real fd.
    int fd = bufferevent_getfd(bev);
    if (fd >= 0) {
      int one = 1;
      int rv = setsockopt(fd,
                          IPPROTO_TCP,
                          TCP_NODELAY,
                          &one,
                          sizeof(one));
      if (rv != 0) {
        VLOG(1) << "H2Client: setsockopt(TCP_NODELAY) failed";
      }
    }

    sess->client->InitH2Session(sess);

    return;
  }

  if (what & BEV_EVENT_ERROR) {
    VLOG(2) << "BEV_EVENT_ERROR event";
  }

  if (what & (BEV_EVENT_EOF | BEV_EVENT_ERROR)) {
    if (!sess->opened) {
      sess->client->HandleSessionError(sess);
      return;
    }
    bufferevent_disable(bev, EV_READ | EV_WRITE);
    if (sess->web_stream) sess->web_stream->OnTransportClosed();
    evbuffer_drain(bufferevent_get_output(bev),
                   evbuffer_get_length(bufferevent_get_output(bev)));
  }
}

void H2Client::HandleSessionError(Session* sess) {
  if (sess->web_stream) {
    sess->web_stream->OnError();
    delete sess->web_stream;
    sess->web_stream = nullptr;
  }

  if (sess->h2session) {
    nghttp2_session_del(sess->h2session);
    sess->h2session = nullptr;
  }

  if (sess->bev) {
    bufferevent_free(sess->bev);
    sess->bev = nullptr;
  }

  if (on_error_) {
    on_error_();
  }

  if (session_ == sess) {
    session_ = nullptr;
  }
  delete sess;
}

// ---- nghttp2 session callbacks ----

nghttp2_ssize H2Client::SendCallback(nghttp2_session* /*session*/,
                                     const uint8_t* data,
                                     size_t length,
                                     int /*flags*/,
                                     void* user_data) {
  Session* sess = static_cast<Session*>(user_data);

  int rv = bufferevent_write(sess->bev,
                             data,
                             length);
  if (rv != 0) {
    VLOG(3) << "bufferevent_write() failed";

    return NGHTTP2_ERR_CALLBACK_FAILURE;
  }

  return static_cast<nghttp2_ssize>(length);
}

int H2Client::OnHeaderCallback(nghttp2_session* /*session*/,
                               const nghttp2_frame* frame,
                               const uint8_t* name,
                               size_t namelen,
                               const uint8_t* value,
                               size_t valuelen,
                               uint8_t /*flags*/,
                               void* user_data) {
  Session* sess = static_cast<Session*>(user_data);

  // Capture the :status value for our web-stream stream so that
  // OnFrameRecvCallback can verify the server accepted the request.
  if (frame->hd.stream_id == sess->h2_stream_id &&
      absl::string_view(reinterpret_cast<const char*>(name), namelen) == ":status") {
    int parsed = 0;
    // Store -1 for malformed values so the == 200 check in
    // OnFrameRecvCallback never accidentally matches.
    bool valid = absl::SimpleAtoi(
        absl::string_view(reinterpret_cast<const char*>(value), valuelen),
        &parsed);
    sess->response_status = valid ? parsed : -1;
  }

  return 0;
}

int H2Client::OnFrameRecvCallback(nghttp2_session* /*session*/,
                                  const nghttp2_frame* frame,
                                  void* user_data) {
  Session* sess = static_cast<Session*>(user_data);

  if (frame->hd.stream_id != sess->h2_stream_id) {
    return 0;
  }

  // Trigger OnOpen only when the server responds with 200 for our web-stream
  // stream, indicating it accepted the request.  Any other status (e.g. 400,
  // 404, 500) is treated as a rejection and the stream is left unopened.
  if (frame->hd.type == NGHTTP2_HEADERS &&
      frame->headers.cat == NGHTTP2_HCAT_RESPONSE) {
    if (sess->response_status == 200) {
      if (sess->web_stream) {
        sess->opened = true;
        if (sess->client->on_open_) {
          sess->client->on_open_(sess->web_stream);
        }
      }
    } else {
      VLOG(2) << "H2Client: Server rejected stream with status: "
              << sess->response_status;

      // nghttp2_on_frame_recv_callback spec: any nonzero value signals a fatal error.
      return -1;
    }
  }

  // Trigger OnClose if we receive END_STREAM (body EOF) from the peer.
  if ((frame->hd.type == NGHTTP2_DATA || frame->hd.type == NGHTTP2_HEADERS) &&
      (frame->hd.flags & NGHTTP2_FLAG_END_STREAM)) {
    if (sess->web_stream) {
      sess->web_stream->OnClose();
    }
  }

  return 0;
}

int H2Client::OnDataChunkRecvCallback(nghttp2_session* /*session*/,
                                      uint8_t /*flags*/,
                                      int32_t stream_id,
                                      const uint8_t* data,
                                      size_t len,
                                      void* user_data) {
  Session* sess = static_cast<Session*>(user_data);

  if (sess->web_stream && stream_id == sess->h2_stream_id) {
    sess->web_stream->OnDataChunk(data, len);
  }

  return 0;
}

int H2Client::OnStreamCloseCallback(nghttp2_session*, int32_t stream_id,
                                     uint32_t error_code, void* user_data) {
  auto* sess = static_cast<Session*>(user_data);
  if (sess->web_stream && stream_id == sess->h2_stream_id)
    sess->web_stream->OnSessionClose(error_code);
  return 0;
}

// DataSourceReadCallback looks up the NGHTTP2WebStream via stream user-data so
// that the stream object can be created after nghttp2_submit_request2 returns
// the real stream_id (the id is not known before that call).
nghttp2_ssize H2Client::DataSourceReadCallback(nghttp2_session* session,
                                               int32_t stream_id,
                                               uint8_t* buf,
                                               size_t length,
                                               uint32_t* data_flags,
                                               nghttp2_data_source* /*source*/,
                                               void* /*user_data*/) {
  NGHTTP2WebStream* web_stream = static_cast<NGHTTP2WebStream*>(
      nghttp2_session_get_stream_user_data(session, stream_id));
  if (!web_stream) {
    return NGHTTP2_ERR_DEFERRED;
  }

  return web_stream->ReadSendData(buf,
                                  length,
                                  data_flags);
}

// ---- Helper: initialise nghttp2 after TCP connection ----

void H2Client::InitH2Session(Session* sess) {
  nghttp2_session_callbacks* cbs;

  int cb_new_rv = nghttp2_session_callbacks_new(&cbs);
  if (cb_new_rv != 0) {
    VLOG(1) << "nghttp2_session_callbacks_new() failed: " << nghttp2_strerror(cb_new_rv);

    HandleSessionError(sess);

    return;
  }

  nghttp2_session_callbacks_set_send_callback2(cbs,
                                               SendCallback);
  nghttp2_session_callbacks_set_on_header_callback(cbs,
                                                   OnHeaderCallback);
  nghttp2_session_callbacks_set_on_frame_recv_callback(cbs,
                                                       OnFrameRecvCallback);
  nghttp2_session_callbacks_set_on_data_chunk_recv_callback(cbs,
                                                            OnDataChunkRecvCallback);
  nghttp2_session_callbacks_set_on_stream_close_callback(cbs,
                                                         OnStreamCloseCallback);

  nghttp2_option* options = nullptr;
  if (nghttp2_option_new(&options) != 0) {
    nghttp2_session_callbacks_del(cbs);
    HandleSessionError(sess);
    return;
  }
  nghttp2_option_set_no_auto_window_update(options, 1);
  int session_new_rv = nghttp2_session_client_new2(&sess->h2session,
                                                   cbs, sess, options);
  nghttp2_option_del(options);
  nghttp2_session_callbacks_del(cbs);
  if (session_new_rv != 0) {
    VLOG(1) << "nghttp2_session_client_new() failed: " << nghttp2_strerror(session_new_rv);

    HandleSessionError(sess);

    return;
  }

  nghttp2_settings_entry iv[] = {
      {NGHTTP2_SETTINGS_INITIAL_WINDOW_SIZE, 1 << 20}};
  int submit_settings_rv = nghttp2_submit_settings(sess->h2session,
                                                   NGHTTP2_FLAG_NONE,
                                                   iv,
                                                   1);
  if (submit_settings_rv != 0) {
    VLOG(1) << "nghttp2_submit_settings failed: " << nghttp2_strerror(submit_settings_rv);

    HandleSessionError(sess);

    return;
  }
  int set_local_window_size_rv = nghttp2_session_set_local_window_size(sess->h2session,
                                                                       NGHTTP2_FLAG_NONE,
                                                                       0,
                                                                       1 << 20);
  if (set_local_window_size_rv != 0) {
    VLOG(1) << "nghttp2_session_set_local_window_size failed: " << nghttp2_strerror(set_local_window_size_rv);

    HandleSessionError(sess);

    return;
  }

  // Construct the :authority pseudo-header value (variable-length host:port).
  std::string authority =
      (host_.find(':') == std::string::npos ? host_ : "[" + host_ + "]") +
      ":" + std::to_string(port_);
  nghttp2_nv authority_nv = {
      (uint8_t*)":authority",
      reinterpret_cast<uint8_t*>(const_cast<char*>(authority.data())),
      sizeof(":authority") - 1,
      authority.size(),
      NGHTTP2_NV_FLAG_NONE};

  // Submit the web-stream request.
  // The data provider uses stream user-data (set below) so source.ptr can remain null here.
  std::vector<nghttp2_nv> hdrs = {
      H2C_MAKE_NV(":method", "POST"),
      H2C_MAKE_NV(":path", path_.c_str()),
      H2C_MAKE_NV(":scheme", "http"),
      authority_nv,
      H2C_MAKE_NV("content-type", "application/web-stream"),
  };

  for (const auto& [name, value] : additional_headers_) {
    hdrs.push_back({
        reinterpret_cast<uint8_t*>(const_cast<char*>(name.data())),
        reinterpret_cast<uint8_t*>(const_cast<char*>(value.data())),
        name.size(), value.size(), NGHTTP2_NV_FLAG_NONE});
  }

  nghttp2_data_provider2 data_prd;
  data_prd.source.ptr = nullptr;  // resolved via stream user-data below
  data_prd.read_callback = DataSourceReadCallback;

  int32_t stream_id = nghttp2_submit_request2(sess->h2session,
                                              nullptr,
                                              hdrs.data(),
                                              hdrs.size(),
                                              &data_prd,
                                              nullptr);
  if (stream_id < 0) {
    VLOG(1) << "H2Client: nghttp2_submit_request2() failed: "
            << nghttp2_strerror(stream_id);

    HandleSessionError(sess);

    return;
  }
  sess->h2_stream_id = stream_id;

  // Create the NGHTTP2WebStream now that the real stream_id is known.
  sess->web_stream = new NGHTTP2WebStream(sess->h2session,
                                          stream_id,
                                          false);

  if (!sess->web_stream->Init()) {
    VLOG(1) << "H2Client: NGHTTP2WebStream::Init() failed";

    HandleSessionError(sess);

    return;
  }

  sess->web_stream->set_path(path_);
  sess->web_stream->SetTransport(sess->bev, [sess] {
    auto* stream = sess->web_stream;
    sess->web_stream = nullptr;
    nghttp2_session_set_stream_user_data(sess->h2session, sess->h2_stream_id, nullptr);
    delete stream;
  });

  // Register the stream object as stream user-data so DataSourceReadCallback
  // can find it.  This must happen before nghttp2_session_send().
  int set_stream_user_data_rv = nghttp2_session_set_stream_user_data(sess->h2session,
                                                                     stream_id,
                                                                     sess->web_stream);
  if (set_stream_user_data_rv != 0) {
    VLOG(1) << "nghttp2_session_set_stream_user_data failed: " << nghttp2_strerror(set_stream_user_data_rv);

    HandleSessionError(sess);

    return;
  }

  int send_rv = nghttp2_session_send(sess->h2session);
  if (send_rv < 0) {
    VLOG(1) << "H2Client: nghttp2_session_send() failed: "
            << nghttp2_strerror(send_rv);

    HandleSessionError(sess);
  }
}
