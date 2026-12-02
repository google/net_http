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

#include "nghttp2_web_stream.h"

#include <absl/base/optimization.h>
#include <absl/log/log.h>
#include <nghttp2/nghttp2.h>
#include <wslay/wslay.h>

#include <algorithm>
#include <random>

#include "web_stream_opcodes.h"

NGHTTP2WebStream::NGHTTP2WebStream(nghttp2_session* session,
                                   int32_t stream_id,
                                   bool is_server)
    : h2session_(session),
      stream_id_(stream_id),
      is_server_(is_server),
      ctx_(nullptr),
      close_fired_(false),
      input_buf_(evbuffer_new()),
      output_buf_(evbuffer_new()) {}

bool NGHTTP2WebStream::Init() {
  wslay_event_callbacks callbacks = {
      WslayRecvCallback,
      WslaySendCallback,
      WslayGenmaskCallback,
      WslayOnFrameRecvStartCallback,
      nullptr,  // on_frame_recv_chunk_callback
      nullptr,  // on_frame_recv_end_callback
      WslayOnMsgRecvCallback};

  int rv;
  if (is_server_) {
    rv = wslay_event_context_server_init(&ctx_,
                                         &callbacks,
                                         this);
  } else {
    rv = wslay_event_context_client_init(&ctx_,
                                         &callbacks,
                                         this);
  }
  return rv == 0;
}

NGHTTP2WebStream::~NGHTTP2WebStream() {
  if (notify_) event_free(notify_);
  if (on_destroy_) on_destroy_();
  // A reset may discard paused DATA. Return its connection-level credit so
  // other streams on the same HTTP/2 connection can continue.
  if (bev_ && evbuffer_get_length(input_buf_))
    nghttp2_session_consume_connection(h2session_, evbuffer_get_length(input_buf_));
  wslay_event_context_free(ctx_);
  evbuffer_free(input_buf_);
  evbuffer_free(output_buf_);
}

void NGHTTP2WebStream::SetOnMessage(MessageCallback cb) { on_message_ = cb; }

void NGHTTP2WebStream::SetOnClose(CloseCallback cb) { on_close_ = cb; }

void NGHTTP2WebStream::SetOnError(ErrorCallback cb) { on_error_ = cb; }

// ---- Public send methods ----

int NGHTTP2WebStream::SendText(const std::string& msg) {
  return SendMessage(WEB_STREAM_OPCODE_TEXT, msg);
}
int NGHTTP2WebStream::SendBinary(const std::string& msg) {
  return SendMessage(WEB_STREAM_OPCODE_BINARY, msg);
}
int NGHTTP2WebStream::SendMetadata(const std::string& msg) {
  return SendMessage(WEB_STREAM_OPCODE_METADATA, msg);
}

int NGHTTP2WebStream::Close() {
  if (close_pending_ || failed_ || session_closed_) {
    return -1;
  }
  close_pending_ = true;

  // Wake up the deferred data source so ReadSendData() is called immediately;
  // it will set NGHTTP2_DATA_FLAG_EOF now that close_pending_ is true.
  // NGHTTP2_ERR_INVALID_ARGUMENT is returned when the stream is not deferred
  // (data provider already active), which is not an error here.
  int resume_rv = nghttp2_session_resume_data(h2session_, stream_id_);
  if (resume_rv < 0 && resume_rv != NGHTTP2_ERR_INVALID_ARGUMENT) {
    VLOG(1) << "NGHTTP2WebStream::Close: nghttp2_session_resume_data() failed: "
            << nghttp2_strerror(resume_rv);

    return resume_rv;
  }

  int send_rv = nghttp2_session_send(h2session_);
  if (send_rv < 0) {
    VLOG(1) << "NGHTTP2WebStream::Close: nghttp2_session_send() failed: "
            << nghttp2_strerror(send_rv);

    return send_rv;
  }

  return 0;
}

// ---- Session callbacks (called by H2Server / H2Client) ----

void NGHTTP2WebStream::SetTransport(bufferevent* bev,
                                     std::function<void()> cleanup) {
  bev_ = bev;
  cleanup_ = std::move(cleanup);
  notify_ = event_new(bufferevent_get_base(bev_), -1, EV_PERSIST,
                      NotifyCallback, this);
  if (!notify_) throw std::bad_alloc();
  bufferevent_setwatermark(bev_, EV_READ, 0, 64 * 1024);
}

void NGHTTP2WebStream::SetReadEnabled(bool enabled) {
  read_enabled_ = enabled;
  // Keep reading HTTP/2 control frames while application DATA is paused.
  // The session's manual receive windows bound buffered DATA instead.
  if (enabled) {
    if (notify_) ScheduleNotify();
    else ProcessInput();
  }
}

void NGHTTP2WebStream::SetMaxMessageSize(size_t bytes) {
  wslay_event_config_set_max_recv_msg_length(ctx_, bytes);
}

size_t NGHTTP2WebStream::PendingWriteBytes() const {
  return evbuffer_get_length(output_buf_) +
         (bev_ ? evbuffer_get_length(bufferevent_get_output(bev_)) : 0) +
         // A flow-controlled/deferred provider may not have emitted EOF yet.
         (close_pending_ && !eof_submitted_ ? 9 : 0);
}

void NGHTTP2WebStream::SetWriteLowWatermark(size_t bytes) {
  if (bev_) bufferevent_setwatermark(bev_, EV_WRITE, bytes, 0);
}

void NGHTTP2WebStream::SetOnWritable(std::function<void()> callback) {
  on_writable_ = std::move(callback);
}

void NGHTTP2WebStream::SetOnDestroy(std::function<void()> callback) {
  on_destroy_ = std::move(callback);
}

void NGHTTP2WebStream::Abort() {
  if (session_closed_) {
    failed_ = true;  // Local release abandons any unparsed input.
    ScheduleNotify();
    return;
  }
  // OnStreamClose may run during send; owners defer native destruction.
  auto* session = h2session_;
  const int32_t id = stream_id_;
  // Releasing an already flushed request/response is a graceful full close,
  // not cancellation of an in-flight message.
  uint32_t error = close_pending_ && eof_submitted_ && PendingWriteBytes() == 0
                       ? NGHTTP2_NO_ERROR : NGHTTP2_CANCEL;
  nghttp2_submit_rst_stream(session, NGHTTP2_FLAG_NONE, id, error);
  nghttp2_session_send(session);
  failed_ = true;  // This end is released even if the peer had buffered DATA.
  ScheduleNotify();
}

void NGHTTP2WebStream::ScheduleNotify() {
  if (notify_) event_active(notify_, 0, 0);
}

void NGHTTP2WebStream::OnWritable() { ScheduleNotify(); }

void NGHTTP2WebStream::NotifyCallback(evutil_socket_t, short, void* context) {
  auto* self = static_cast<NGHTTP2WebStream*>(context);
  self->ProcessInput();
  if (!self->session_closed_ && nghttp2_session_send(self->h2session_) < 0)
    self->OnError();
  if (self->on_writable_) self->on_writable_();
  if (self->session_closed_ &&
      (self->failed_ || ((self->reset_ || self->PendingWriteBytes() == 0) && self->close_fired_ &&
                        evbuffer_get_length(self->input_buf_) == 0))) {
    auto cleanup = self->cleanup_;
    if (cleanup) cleanup();  // Deletes self; do not access it afterward.
  }
}

void NGHTTP2WebStream::ProcessInput() {
  if (!read_enabled_ || failed_) return;
  if (evbuffer_get_length(input_buf_) &&
      (wslay_event_recv(ctx_) != 0 || !wslay_event_get_read_enabled(ctx_))) {
    OnError();
    nghttp2_submit_rst_stream(h2session_, NGHTTP2_FLAG_NONE, stream_id_,
                              NGHTTP2_PROTOCOL_ERROR);
    return;
  }
  if (read_enabled_ && receive_eof_ && !close_fired_ &&
      evbuffer_get_length(input_buf_) == 0) {
    if (in_message_) OnError();
    else {
      close_fired_ = true;
      if (on_close_) on_close_();
    }
  }
}

void NGHTTP2WebStream::OnDataChunk(const uint8_t* data, size_t len) {
  if (failed_) {
    if (bev_) nghttp2_session_consume(h2session_, stream_id_, len);
    return;
  }
  if (evbuffer_add(input_buf_, data, len) != 0) {
    OnError();
    return;
  }
  ProcessInput();
}

void NGHTTP2WebStream::OnClose() {
  receive_eof_ = true;
  ProcessInput();
}

void NGHTTP2WebStream::OnError() {
  if (failed_) return;
  failed_ = true;
  if (on_error_) on_error_();
}

void NGHTTP2WebStream::OnSessionClose(uint32_t error_code) {
  session_closed_ = true;
  reset_ = !eof_submitted_ || error_code != NGHTTP2_NO_ERROR;
  if (error_code != NGHTTP2_NO_ERROR) OnError();
  else OnClose();
  ScheduleNotify();
}

void NGHTTP2WebStream::OnTransportClosed() {
  // Preserve successful EOF/drain completion when it reached the socket before
  // TCP teardown, even if its deferred notification has not run yet.
  if (!close_pending_ || !eof_submitted_ || PendingWriteBytes() != 0)
    reset_ = true;
  session_closed_ = true;
  // TCP teardown after HTTP EOF must not discard paused, valid DATA or turn
  // a peer's ordinary close into a framing error.
  if (receive_eof_) OnClose();
  else OnError();
  ScheduleNotify();
}

// ---- nghttp2 data-source read callback ----

nghttp2_ssize NGHTTP2WebStream::ReadSendData(uint8_t* buf,
                                             size_t length,
                                             uint32_t* data_flags) {
  size_t avail = evbuffer_get_length(output_buf_);
  if (avail == 0) {
    if (close_pending_) {
      // No more data and Close() was called: signal END_STREAM.
      *data_flags |= NGHTTP2_DATA_FLAG_EOF;
      eof_submitted_ = true;
      return 0;
    }
    // Deferred: wake up with nghttp2_session_resume_data when data arrives.
    return NGHTTP2_ERR_DEFERRED;
  }
  size_t send_len = std::min(avail, length);

  int rv = evbuffer_remove(output_buf_, buf, send_len);
  if (rv < 0) {
    VLOG(3) << "evbuffer_remove() failed";

    // TODO(nlattice): Consider using `NGHTTP2_ERR_TEMPORAL_CALLBACK_FAILURE` instead of `NGHTTP2_ERR_CALLBACK_FAILURE`.
    return NGHTTP2_ERR_CALLBACK_FAILURE;
  }

  // Never set NGHTTP2_DATA_FLAG_EOF: the web-stream stream is long-lived.
  return static_cast<nghttp2_ssize>(send_len);
}

// ---- wslay callbacks ----

ssize_t NGHTTP2WebStream::WslayRecvCallback(wslay_event_context* ctx,
                                            uint8_t* buf,
                                            size_t len,
                                            int /*flags*/,
                                            void* user_data) {
  NGHTTP2WebStream* s = static_cast<NGHTTP2WebStream*>(user_data);

  evbuffer* input = s->input_buf_;

  size_t data_len = evbuffer_get_length(input);
  if (!s->read_enabled_ || data_len == 0) {
    wslay_event_set_error(ctx, WSLAY_ERR_WOULDBLOCK);
    return -1;
  }

  size_t copy_len = std::min(len, data_len);
  int rv = evbuffer_remove(input, buf, copy_len);
  if (rv < 0) {
    VLOG(3) << "evbuffer_remove() failed";

    wslay_event_set_error(ctx, WSLAY_ERR_CALLBACK_FAILURE);

    return -1;
  }
  if (s->bev_)
    nghttp2_session_consume(s->h2session_, s->stream_id_, copy_len);
  return static_cast<ssize_t>(copy_len);
}

ssize_t NGHTTP2WebStream::WslaySendCallback(wslay_event_context* /*ctx*/,
                                            const uint8_t* data,
                                            size_t len,
                                            int /*flags*/,
                                            void* user_data) {
  NGHTTP2WebStream* s = static_cast<NGHTTP2WebStream*>(user_data);

  int rv = evbuffer_add(s->output_buf_, data, len);
  if (rv != 0) {
    VLOG(3) << "evbuffer_add() failed";

    wslay_event_set_error(s->ctx_, WSLAY_ERR_CALLBACK_FAILURE);

    return -1;
  }

  return static_cast<ssize_t>(len);
}

int NGHTTP2WebStream::WslayGenmaskCallback(wslay_event_context* /*ctx*/,
                                           uint8_t* buf,
                                           size_t len,
                                           void* /*user_data*/) {
  ABSL_UNREACHABLE();
  return 0;
}

void NGHTTP2WebStream::WslayOnMsgRecvCallback(wslay_event_context* /*ctx*/,
                                              const wslay_event_on_msg_recv_arg* arg,
                                              void* user_data) {
  NGHTTP2WebStream* s = static_cast<NGHTTP2WebStream*>(user_data);

  if (!wslay_is_ctrl_frame(arg->opcode)) {
    s->in_message_ = false;
  }

  if (s->on_message_) {
    std::string msg(reinterpret_cast<const char*>(arg->msg), arg->msg_length);
    s->on_message_(arg->opcode, msg);
  }
}

void NGHTTP2WebStream::WslayOnFrameRecvStartCallback(wslay_event_context* /*ctx*/,
                                                     const wslay_event_on_frame_recv_start_arg* arg,
                                                     void* user_data) {
  NGHTTP2WebStream* s = static_cast<NGHTTP2WebStream*>(user_data);

  if (!wslay_is_ctrl_frame(arg->opcode)) {
    s->in_message_ = true;
  }
}

// ---- Private helpers ----

int NGHTTP2WebStream::SendMessage(uint8_t opcode,
                                  const std::string& msg) {
  if (close_pending_ || failed_ || session_closed_) return -1;
  wslay_event_msg msg_frame = {
      opcode,
      reinterpret_cast<const uint8_t*>(msg.c_str()),
      msg.length()};
  int queue_msg_rv = wslay_event_queue_msg(ctx_, &msg_frame);
  if (queue_msg_rv != 0) {
    return queue_msg_rv;
  }

  // wslay sends to output_buf_ via WslaySendCallback.
  int ws_send_rv = wslay_event_send(ctx_);
  if (ws_send_rv != 0) {
    return ws_send_rv;
  }

  // Resume the deferred data source and flush the nghttp2 session.
  // NGHTTP2_ERR_INVALID_ARGUMENT is returned when the stream is not deferred,
  // meaning the data provider is already active – that is not an error here.
  int resume_data_rv = nghttp2_session_resume_data(h2session_, stream_id_);
  if (resume_data_rv < 0 &&
      resume_data_rv != NGHTTP2_ERR_INVALID_ARGUMENT) {
    VLOG(1) << "NGHTTP2WebStream: nghttp2_session_resume_data() failed: "
            << nghttp2_strerror(resume_data_rv);

    return resume_data_rv;
  }

  int h2_send_rv = nghttp2_session_send(h2session_);
  if (h2_send_rv < 0) {
    VLOG(1) << "NGHTTP2WebStream: nghttp2_session_send() failed: "
            << nghttp2_strerror(h2_send_rv);

    return h2_send_rv;
  }

  return 0;
}
