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

#ifndef WEB_STREAM_CPP_SRC_NGHTTP2_WEB_STREAM_H_
#define WEB_STREAM_CPP_SRC_NGHTTP2_WEB_STREAM_H_

#include <event2/buffer.h>
#include <event2/bufferevent.h>
#include <event2/event.h>
#include <nghttp2/nghttp2.h>

#include <functional>
#include <string>
#include <utility>

#include "web_stream.h"

// Forward-declare wslay types to avoid pulling in wslay.h in this header.
extern "C" {
struct wslay_event_context;
struct wslay_event_on_msg_recv_arg;
struct wslay_event_on_frame_recv_start_arg;
}

// NGHTTP2WebStream implements the web-stream protocol over a single HTTP/2 stream.
//
// web-stream framing is layered on top of HTTP/2 DATA frames:
//   - Incoming DATA bytes are buffered and fed to wslay's receive path.
//   - wslay's send path writes framed bytes to an output buffer that is drained
//     by nghttp2's data-source read callback.
//
// The public API mirrors BufferEventWebStream so callers can switch transports with
// minimal changes.
class NGHTTP2WebStream : public BufferedWebStream {
 public:
  // session  : the nghttp2 session that owns this stream (not transferred).
  // stream_id: HTTP/2 stream identifier.
  // is_server: true when this end is the HTTP/2 server.
  NGHTTP2WebStream(nghttp2_session* session,
                   int32_t stream_id,
                   bool is_server);
  ~NGHTTP2WebStream() override;

  bool Init();

  void SetOnMessage(MessageCallback cb) override;
  void SetOnClose(CloseCallback cb) override;
  void SetOnError(ErrorCallback cb) override;

  int SendText(const std::string& msg) override;
  int SendBinary(const std::string& msg) override;
  int SendMetadata(const std::string& msg) override;

  // Signal EOF on the outbound HTTP/2 DATA stream by setting END_STREAM.
  // Returns 0 on success, or -1 if Close() has already been called.
  int Close() override;

  void SetReadEnabled(bool enabled) override;
  void SetMaxMessageSize(size_t bytes) override;
  size_t PendingWriteBytes() const override;
  void SetWriteLowWatermark(size_t bytes) override;
  void SetOnWritable(std::function<void()> callback) override;
  void SetOnDestroy(std::function<void()> callback) override;
  void Abort() override;
  bool IsReset() const override { return reset_ || failed_; }
  const std::string& path() const override { return path_; }
  void set_path(std::string path) { path_ = std::move(path); }

  // The session must disable automatic WINDOW_UPDATE; consumption follows the
  // wslay parser. The session owns both the socket and this stream. Cleanup waits
  // nghttp2 has returned and socket output has drained, including END_STREAM.
  void SetTransport(bufferevent* bev, std::function<void()> cleanup);
  void OnWritable();
  void OnSessionClose(uint32_t error_code);
  void OnTransportClosed();

  int32_t stream_id() const { return stream_id_; }

  // ---- Called by H2Server / H2Client session management ----

  // Append data received in an HTTP/2 DATA frame and run wslay recv.
  void OnDataChunk(const uint8_t* data,
                   size_t len);

  // Signal that the HTTP/2 stream has been closed.
  void OnClose();

  // Signal that the HTTP/2 stream or connection encountered a fatal error.
  void OnError();

  // nghttp2 data-source read callback: drains output_buf_ into the HTTP/2
  // DATA frame buffer.  Returns NGHTTP2_ERR_DEFERRED when no data is ready.
  nghttp2_ssize ReadSendData(uint8_t* buf,
                             size_t length,
                             uint32_t* data_flags);

 private:
  nghttp2_session* h2session_;
  int32_t stream_id_;

  // Bytes received from HTTP/2 DATA frames, consumed by wslay recv.
  evbuffer* input_buf_;
  // Bytes produced by wslay send, consumed by the nghttp2 data provider.
  evbuffer* output_buf_;

  bool is_server_;
  // Set by Close(); causes ReadSendData() to set NGHTTP2_DATA_FLAG_EOF.
  bool close_pending_ = false;
  bool eof_submitted_ = false;
  bool close_fired_ = false;
  bool in_message_ = false;
  wslay_event_context* ctx_;

  MessageCallback on_message_;
  CloseCallback on_close_;
  ErrorCallback on_error_;

  bufferevent* bev_ = nullptr;
  event* notify_ = nullptr;
  bool read_enabled_ = true;
  bool receive_eof_ = false;
  bool session_closed_ = false;
  bool failed_ = false;
  bool reset_ = false;
  std::string path_;
  std::function<void()> cleanup_;
  std::function<void()> on_writable_;
  std::function<void()> on_destroy_;

  static void NotifyCallback(evutil_socket_t, short, void* context);
  void ProcessInput();
  void ScheduleNotify();

  // wslay callbacks
  static ssize_t WslayRecvCallback(wslay_event_context*,
                                   uint8_t*,
                                   size_t,
                                   int,
                                   void*);
  static ssize_t WslaySendCallback(wslay_event_context*,
                                   const uint8_t*,
                                   size_t,
                                   int,
                                   void*);
  static int WslayGenmaskCallback(wslay_event_context*,
                                  uint8_t*,
                                  size_t,
                                  void*);
  static void WslayOnMsgRecvCallback(wslay_event_context*,
                                     const wslay_event_on_msg_recv_arg*,
                                     void*);
  static void WslayOnFrameRecvStartCallback(wslay_event_context*,
                                            const wslay_event_on_frame_recv_start_arg*,
                                            void*);

  int SendMessage(uint8_t opcode, const std::string& msg);
};

#endif  // WEB_STREAM_CPP_SRC_NGHTTP2_WEB_STREAM_H_
