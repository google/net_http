// Copyright 2026 Google LLC
// Licensed under the Apache License, Version 2.0.

#include <event2/event.h>
#include <event2/thread.h>
#include <nanobind/nanobind.h>
#include <nanobind/stl/optional.h>
#include <nanobind/stl/string.h>

#include <algorithm>
#include <cstdint>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <unordered_map>

#include "buffer_event_web_stream.h"
#include "h2_client.h"
#include "h2_server.h"
#include "plain_client.h"
#include "plain_server.h"
#include "tls_client.h"
#include "tls_server.h"

namespace nb = nanobind;
namespace {

struct Limits {
  size_t message;
  std::optional<size_t> send;
  size_t receive;
  size_t receive_low;
  size_t receive_messages;
  size_t messages_low;
  size_t write_high;
  size_t write_low;

  void Validate() const {
    if (!write_high || write_low > write_high || receive_low > receive ||
        messages_low > receive_messages) {
      throw std::invalid_argument("Invalid flow-control watermarks");
    }
  }
};

// No Python objects occur in commands or stream state. All networking state is
// confined to Run(); only Post(), Stop(), and the command queue use a mutex.
class NativeRuntime {
 public:
  explicit NativeRuntime(nb::object callback) : callback_(std::move(callback)) {
    base_ = event_base_new();
    if (!base_) throw std::runtime_error("Failed to create event_base");
    wake_ = event_new(base_, -1, EV_PERSIST, Wake, this);
    if (!wake_ || evthread_make_base_notifiable(base_) != 0) {
      if (wake_) event_free(wake_);
      event_base_free(base_);
      throw std::runtime_error("Failed to initialize runtime events");
    }
  }

  ~NativeRuntime() {
    // The Python call to run() retains this instance until the loop returns.
    states_.clear();
    listeners_.clear();
    event_free(wake_);
    event_base_free(base_);
  }

  void Run() {
    {
      std::lock_guard<std::mutex> lock(mu_);
      if (started_) throw std::runtime_error("Runtime can only run once");
      started_ = true;
    }
    event_active(wake_, 0, 0);
    Emit("started", 0, 0, "");
    event_base_loop(base_, EVLOOP_NO_EXIT_ON_EMPTY);
    Shutdown();
    {
      std::lock_guard<std::mutex> lock(mu_);
      accepting_ = false;
      commands_.clear();
    }
    Emit("stopped", 0, 0, "Runtime stopped");
    nb::gil_scoped_acquire acquire;
    callback_ = nb::object();
  }

  void Stop() {
    std::lock_guard<std::mutex> lock(mu_);
    if (!accepting_) return;
    accepting_ = false;
    commands_.emplace_back([this] { event_base_loopbreak(base_); });
    event_active(wake_, 0, 0);
  }

  void Connect(int64_t id, int64_t op, const std::string &host, int port,
               bool tls, const std::string &ca, const std::string &cert,
               const std::string &key, const std::string &path, bool h2,
               Limits limits, nb::iterable header_items, nb::tuple default_trust) {
    limits.Validate();
    HttpHeaders headers;
    for (nb::handle item : header_items) {
      auto pair = nb::cast<nb::tuple>(item);
      auto name = nb::cast<nb::bytes>(pair[0]);
      auto value = nb::cast<nb::bytes>(pair[1]);
      headers.emplace_back(std::string(name.c_str(), name.size()),
                           std::string(value.c_str(), value.size()));
    }
    headers = NormalizeAdditionalHeaders(std::move(headers));
    const bool supplied_trust = default_trust.size() != 0;
    std::vector<std::string> roots;
    std::string ca_directory;
    if (supplied_trust) {
      auto trust = nb::cast<nb::tuple>(default_trust);
      for (nb::handle item : nb::cast<nb::tuple>(trust[0])) {
        auto der = nb::cast<nb::bytes>(item);
        roots.emplace_back(der.c_str(), der.size());
      }
      ca_directory = nb::cast<std::string>(trust[1]);
    }
    Post(op, [=] {
      auto state = std::make_unique<State>();
      state->limits = limits;
      state->opening = op;
      auto *raw = state.get();
      states_.emplace(id, std::move(state));
      auto opened = [this, id](WebStream *stream) { Attach(id, stream); };
      auto failed = [this, id] {
        Terminal(id, "connect",
                 "Connection failed during DNS, TCP, TLS, or HTTP handshake");
      };
      bool ok;
      if (h2) {
        if (tls) throw std::invalid_argument("h2c does not support TLS");
        raw->h2 = std::make_unique<H2Client>(base_, host, port, path);
        raw->h2->SetAdditionalHeaders(headers);
        raw->h2->SetOnOpen(opened);
        raw->h2->SetOnError(failed);
        ok = raw->h2->Init();
      } else if (tls) {
        raw->tls =
            std::make_unique<TlsClient>(base_, host, port, ca, cert, key, path);
        if (supplied_trust) raw->tls->SetDefaultTrust(roots, ca_directory);
        // The asyncio caller owns the deadline, including DNS and TLS setup.
        raw->tls->SetHandshakeTimeout(0);
        raw->tls->SetAdditionalHeaders(headers);
        raw->tls->SetOnOpen(opened);
        raw->tls->SetOnError(failed);
        ok = raw->tls->Init();
      } else {
        raw->plain = std::make_unique<PlainClient>(base_, host, port, path);
        raw->plain->SetHandshakeTimeout(0);
        raw->plain->SetAdditionalHeaders(headers);
        raw->plain->SetOnOpen(opened);
        raw->plain->SetOnError(failed);
        ok = raw->plain->Init();
      }
      if (!ok) Terminal(id, "connect", "Client initialization failed");
    });
  }

  void Listen(int64_t id, int64_t op, int port, bool tls, const std::string &ca,
              const std::string &cert, const std::string &key, bool h2, Limits limits,
              size_t max_connections, const std::string &host,
              bool require_client_cert) {
    limits.Validate();
    Post(op, [=] {
      auto listener = std::make_unique<Listener>();
      listener->limits = limits;
      auto accepted = [this, id, limits](WebStream *stream) {
        int64_t stream_id = next_accepted_--;
        auto state = std::make_unique<State>();
        state->listener = id;
        state->limits = limits;
        states_.emplace(stream_id, std::move(state));
        Attach(stream_id, stream);
      };
      auto failed = [this, id](int error) {
        auto it = listeners_.find(id);
        if (it != listeners_.end()) {
          if (it->second->plain) it->second->plain->StopAccepting();
          if (it->second->tls) it->second->tls->StopAccepting();
          if (it->second->h2) it->second->h2->StopAccepting();
        }
        Emit("listener_error", id, error, evutil_socket_error_to_string(error));
      };
      bool ok;
      if (h2) {
        if (tls) throw std::invalid_argument("h2c does not support TLS");
        listener->h2 = std::make_unique<H2Server>(base_, port);
        listener->h2->SetHost(host);
        listener->h2->SetMaxConnections(max_connections);
        listener->h2->SetMaxConcurrentStreams(1);
        listener->h2->SetOnStream(accepted);
        listener->h2->SetOnError(failed);
        ok = listener->h2->Init();
      } else if (tls) {
        listener->tls = std::make_unique<TlsServer>(base_, port, ca, cert, key);
        listener->tls->SetRequireClientCertificate(require_client_cert);
        listener->tls->SetHost(host);
        listener->tls->SetMaxConnections(max_connections);
        listener->tls->SetOnStream(accepted);
        listener->tls->SetOnError(failed);
        ok = listener->tls->Init();
      } else {
        listener->plain = std::make_unique<PlainServer>(base_, port);
        listener->plain->SetHost(host);
        listener->plain->SetMaxConnections(max_connections);
        listener->plain->SetOnStream(accepted);
        listener->plain->SetOnError(failed);
        ok = listener->plain->Init();
      }
      if (!ok) {
        Emit("result", op, 1, "listen: Server initialization failed");
        return;
      }
      int bound_port = listener->h2 ? listener->h2->GetPort()
                      : listener->tls ? listener->tls->bound_port()
                                      : listener->plain->bound_port();
      listeners_.emplace(id, std::move(listener));
      Emit("result", op, 0, std::to_string(bound_port));
    });
  }

  void StopAccepting(int64_t id, int64_t op) {
    Post(op, [=] {
      auto it = listeners_.find(id);
      if (it != listeners_.end()) {
        if (it->second->plain) it->second->plain->StopAccepting();
        if (it->second->tls) it->second->tls->StopAccepting();
        if (it->second->h2) it->second->h2->StopAccepting();
      }
      Emit("result", op, 0, "");
    });
  }

  void RemoveListener(int64_t id, int64_t op) {
    Post(op, [=] {
      for (auto &entry : states_) {
        if (entry.second->listener == id) {
          Terminal(entry.first, "closed", "Server stopped");
        }
      }
      listeners_.erase(id);
      for (auto it = states_.begin(); it != states_.end();) {
        if (it->second->listener == id)
          it = states_.erase(it);
        else
          ++it;
      }
      Emit("result", op, 0, "");
    });
  }

  void Operation(int64_t id, int64_t op, int opcode, std::string data) {
    Post(op, [=, data = std::move(data)]() mutable {
      auto it = states_.find(id);
      if (it == states_.end() || !it->second->stream || it->second->stream->IsReset()) {
        Emit("result", op, 1, "closed: Connection is closed");
        return;
      }
      auto &state = *it->second;
      if (opcode > 0 && state.limits.send &&
          data.size() > *state.limits.send) {
        Emit("result", op, 1, "limit: Message exceeds configured limit");
        return;
      }
      state.operations.push_back({op, opcode, std::move(data), false});
      Progress(state);
    });
  }

  void Consume(int64_t id, size_t bytes) {
    Post(0, [=] {
      auto it = states_.find(id);
      if (it == states_.end()) return;
      auto &state = *it->second;
      state.received -= std::min(bytes, state.received);
      if (state.received_messages) --state.received_messages;
      if (state.stream && state.paused &&
          (!state.limits.receive || state.received <= state.limits.receive_low) &&
          (!state.limits.receive_messages ||
           state.received_messages <= state.limits.messages_low)) {
        state.paused = false;
        state.stream->SetReadEnabled(true);
      }
    });
  }

  void Release(int64_t id, int64_t op) {
    Post(op, [=] {
      auto it = states_.find(id);
      if (it != states_.end()) {
        auto *stream = it->second->core;
        Terminal(id, "closed", "Connection closed locally");
        if (stream) {
          stream->SetOnDestroy({});
          stream->SetOnMessage({});
          stream->SetOnClose({});
          stream->SetOnError({});
          stream->Abort();
        }
        states_.erase(it);
      }
      Emit("result", op, 0, "");
    });
  }

  nb::object callback_;

 private:
  struct OperationState {
    int64_t id;
    int opcode;  // 1..3 send; 0 drain; -1 write EOF
    std::string data;
    bool submitted;
  };
  struct State {
    Limits limits{};
    BufferedWebStream *stream = nullptr;
    // Retain the cleanup handle after Terminal() disables operations. The
    // HTTP/2 owner may defer actual destruction until a later event-loop turn.
    BufferedWebStream *core = nullptr;
    std::unique_ptr<PlainClient> plain;
    std::unique_ptr<TlsClient> tls;
    std::unique_ptr<H2Client> h2;
    int64_t listener = 0;
    int64_t opening = 0;
    size_t received = 0;
    size_t received_messages = 0;
    bool paused = false;
    bool eof = false;
    std::deque<OperationState> operations;
  };
  struct Listener {
    Limits limits{};
    std::unique_ptr<PlainServer> plain;
    std::unique_ptr<TlsServer> tls;
    std::unique_ptr<H2Server> h2;
  };

  event_base *base_ = nullptr;
  event *wake_ = nullptr;
  std::mutex mu_;
  bool accepting_ = true;
  bool started_ = false;
  std::deque<std::function<void()>> commands_;
  std::unordered_map<int64_t, std::unique_ptr<State>> states_;
  std::unordered_map<int64_t, std::unique_ptr<Listener>> listeners_;
  int64_t next_accepted_ = -1;

  void Post(int64_t op, std::function<void()> command) {
    {
      std::lock_guard<std::mutex> lock(mu_);
      if (!accepting_) throw std::runtime_error("Runtime is stopped");
      commands_.emplace_back([this, op, command = std::move(command)] {
        try {
          command();
        } catch (const std::exception &e) {
          Emit("result", op, 1, std::string("runtime: ") + e.what());
        }
      });
    }
    // Wake can take mu_ immediately. If Stop wins the race to notify, its
    // loop break is already queued behind this command.
    event_active(wake_, 0, 0);
  }

  static void Wake(evutil_socket_t, short, void *context) noexcept {
    auto &self = *static_cast<NativeRuntime *>(context);
    std::deque<std::function<void()>> commands;
    {
      std::lock_guard<std::mutex> lock(self.mu_);
      commands.swap(self.commands_);
    }
    for (auto &command : commands) command();
  }

  void Emit(const char *kind, int64_t id, int64_t number,
            const std::string &payload, bool binary = false,
            const HttpHeaders* headers = nullptr) noexcept {
    nb::gil_scoped_acquire acquire;
    if (!callback_.is_valid() || callback_.is_none()) return;
    try {
      if (headers) {
        nb::list fields;
        for (const auto& [name, value] : *headers) {
          fields.append(nb::make_tuple(nb::bytes(name.data(), name.size()),
                                       nb::bytes(value.data(), value.size())));
        }
        callback_(kind, id, number, nb::make_tuple(payload, fields));
      } else if (binary)
        callback_(kind, id, number, nb::bytes(payload.data(), payload.size()));
      else
        callback_(kind, id, number, payload);
    } catch (nb::python_error &e) {
      e.restore();
      PyErr_WriteUnraisable(callback_.ptr());
    }
  }

  void Attach(int64_t id, WebStream *stream) {
    auto &state = *states_.at(id);
    state.stream = static_cast<BufferedWebStream *>(stream);
    state.core = state.stream;
    state.stream->SetMaxMessageSize(state.limits.message);
    state.stream->SetOnWritable([this, id] {
      auto it = states_.find(id);
      if (it != states_.end()) Progress(*it->second);
    });
    state.stream->SetOnDestroy([this, id] {
      auto it = states_.find(id);
      if (it == states_.end()) return;
      auto &state = *it->second;
      bool flushed =
          state.eof && state.stream && !state.stream->IsReset() &&
          state.stream->PendingWriteBytes() == 0;
      bool peer_closed = state.stream && state.stream->IsReset();
      state.stream = nullptr;
      state.core = nullptr;
      // A clean bidirectional EOF can destroy the core before the next write
      // observes zero output bytes. Already submitted operations did flush.
      for (auto &op : state.operations) {
        Emit("result", op.id, op.submitted && flushed ? 0 : 1,
             op.submitted && flushed
                 ? ""
                 : peer_closed ? "closed: Peer closed the stream"
                               : "transport: Transport destroyed before flush");
      }
      state.operations.clear();
      Emit("destroyed", id, 0, "");
    });
    stream->SetOnMessage([this, id](uint8_t opcode, const std::string &data) {
      auto &state = *states_.at(id);
      state.received +=
          data.size() + 64;  // Empty messages also consume credit.
      ++state.received_messages;
      if ((state.limits.receive && state.received >= state.limits.receive) ||
          (state.limits.receive_messages &&
           state.received_messages >= state.limits.receive_messages)) {
        state.paused = true;
        state.stream->SetReadEnabled(false);
      }
      Emit("message", id, opcode, data, true);
    });
    stream->SetOnClose([this, id] {
      Emit("terminal", id, 0, "closed: Inbound EOF received");
    });
    stream->SetOnError([this, id] {
      Terminal(id, "transport",
               "Transport or framing failure (including message size limit)");
    });
    Emit("open", id, state.listener, stream->path(), false, &stream->request_headers());
    if (state.opening) {
      Emit("result", state.opening, 0, "");
      state.opening = 0;
    }
  }

  void Terminal(int64_t id, const std::string &code,
                const std::string &detail) {
    auto it = states_.find(id);
    if (it == states_.end()) return;
    auto &state = *it->second;
    if (!state.stream && !state.opening) return;
    state.stream = nullptr;
    if (state.opening) {
      Emit("result", state.opening, 1, code + ": " + detail);
      state.opening = 0;
    }
    for (auto &op : state.operations)
      Emit("result", op.id, 1, code + ": " + detail);
    state.operations.clear();
    Emit("terminal", id, code == "closed" ? 0 : 1, code + ": " + detail);
  }

  void Progress(State &state) {
    if (state.stream && state.stream->IsReset()) {
      for (const auto& op : state.operations)
        Emit("result", op.id, 1, "closed: Peer closed the stream");
      state.operations.clear();
      return;
    }
    while (state.stream && !state.operations.empty()) {
      auto &op = state.operations.front();
      const size_t high = op.opcode > 0 ? state.limits.write_high : 0;
      const size_t low = op.opcode > 0 ? state.limits.write_low : 0;
      if (!op.submitted) {
        if (op.opcode > 0 && state.eof) {
          Emit("result", op.id, 1, "closed: Outbound EOF already sent");
          state.operations.pop_front();
          continue;
        }
        // Wait for the previous batch before submitting another message.
        if (op.opcode > 0 &&
            state.stream->PendingWriteBytes() > high) {
          state.stream->SetWriteLowWatermark(low);
          return;
        }
        int result = 0;
        switch (op.opcode) {
          case 1:
            result = state.stream->SendText(op.data);
            break;
          case 2:
            result = state.stream->SendBinary(op.data);
            break;
          case 3:
            result = state.stream->SendMetadata(op.data);
            break;
          case -1:
            if (!state.eof) result = state.stream->Close();
            state.eof = true;
            break;
          case 0:
            break;
          default:
            result = -1;
        }
        // A transport callback may have failed and completed this queue.
        if (!state.stream) return;
        if (result != 0) {
          Emit("result", op.id, 1,
               "send: Native stream rejected the operation");
          state.operations.pop_front();
          continue;
        }
        op.submitted = true;
        op.data.clear();
      }
      if (state.stream->PendingWriteBytes() > high) {
        state.stream->SetWriteLowWatermark(low);
        return;
      }
      Emit("result", op.id, 0, "");
      state.operations.pop_front();
    }
  }

  void Shutdown() {
    for (auto &entry : states_) {
      if (entry.second->core) {
        auto* core = entry.second->core;
        core->SetOnDestroy({});
        core->SetOnMessage({});
        core->SetOnClose({});
        core->SetOnError({});
        core->SetOnWritable({});
      }
      Terminal(entry.first, "runtime", "Runtime stopped");
    }
    states_.clear();
    listeners_.clear();
  }
};

int Traverse(PyObject *self, visitproc visit, void *arg) {
  Py_VISIT(Py_TYPE(self));
  if (nb::inst_ready(self)) {
    Py_VISIT(nb::inst_ptr<NativeRuntime>(self)->callback_.ptr());
  }
  return 0;
}

int Clear(PyObject *self) {
  if (nb::inst_ready(self)) {
    auto *runtime = nb::inst_ptr<NativeRuntime>(self);
    runtime->Stop();
    runtime->callback_ = nb::object();
  }
  return 0;
}
}  // namespace

void BindRuntime(nb::module_ &m) {
  static PyType_Slot slots[] = {
      {Py_tp_traverse, reinterpret_cast<void *>(Traverse)},
      {Py_tp_clear, reinterpret_cast<void *>(Clear)},
      {0, nullptr}};
  nb::class_<Limits>(m, "_Limits")
      .def(nb::init<size_t, std::optional<size_t>, size_t, size_t,
                    size_t, size_t, size_t, size_t>());
  nb::class_<NativeRuntime>(m, "_Runtime", nb::type_slots(slots))
      .def(nb::init<nb::object>())
      .def("run", &NativeRuntime::Run, nb::call_guard<nb::gil_scoped_release>())
      .def("stop", &NativeRuntime::Stop)
      .def("connect", &NativeRuntime::Connect)
      .def("listen", &NativeRuntime::Listen)
      .def("stop_accepting", &NativeRuntime::StopAccepting)
      .def("remove_listener", &NativeRuntime::RemoveListener)
      .def("operation",
           [](NativeRuntime &self, int64_t id, int64_t op, int opcode,
              nb::bytes data) {
             self.Operation(id, op, opcode,
                            std::string(data.c_str(), data.size()));
           })
      .def("consume", &NativeRuntime::Consume)
      .def("release", &NativeRuntime::Release);
}
