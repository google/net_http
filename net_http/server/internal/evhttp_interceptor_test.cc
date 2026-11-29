/* Copyright 2026 Google Inc. All Rights Reserved.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
==============================================================================*/

// Tests for request/response interceptor support in the libevent HTTP server.

#include <algorithm>
#include <functional>
#include <memory>
#include <string>
#include <vector>

#include <gtest/gtest.h>
#include "absl/memory/memory.h"
#include "absl/strings/match.h"
#include "absl/strings/string_view.h"
#include "absl/synchronization/mutex.h"
#include "absl/synchronization/notification.h"
#include "absl/time/time.h"
#include "net_http/client/test_client/internal/evhttp_connection.h"
#include "net_http/internal/fixed_thread_pool.h"
#include "net_http/server/public/httpserver.h"
#include "net_http/server/public/httpserver_interface.h"
#include "net_http/server/public/server_request_interface.h"

namespace net_http {
namespace {

class MyExecutor final : public EventExecutor {
 public:
  explicit MyExecutor(int num_threads) : thread_pool_(num_threads) {}

  void Schedule(std::function<void()> fn) override { thread_pool_.Schedule(fn); }

 private:
  FixedThreadPool thread_pool_;
};

class InterceptorTest : public ::testing::Test {
 public:
  void SetUp() override { InitServer(); }

  void TearDown() override {
    if (!server->is_terminating()) {
      server->Terminate();
      server->WaitForTermination();
    }
  }

 protected:
  std::unique_ptr<HTTPServerInterface> server;

 private:
  void InitServer() {
    auto options = absl::make_unique<ServerOptions>();
    options->AddPort(0);
    options->SetExecutor(absl::make_unique<MyExecutor>(4));

    server = CreateEvHTTPServer(std::move(options));
    ASSERT_TRUE(server != nullptr);
  }
};

class EventLog {
 public:
  void Add(const std::string& event) {
    absl::MutexLock l(&mu_);
    events_.push_back(event);
  }

  std::vector<std::string> events() {
    absl::MutexLock l(&mu_);
    return events_;
  }

 private:
  absl::Mutex mu_;
  std::vector<std::string> events_ ABSL_GUARDED_BY(mu_);
};

const std::string* FindResponseHeader(const TestClientResponse& response,
                                      absl::string_view name) {
  for (const auto& header : response.headers) {
    if (absl::EqualsIgnoreCase(header.first, name)) {
      return &header.second;
    }
  }
  return nullptr;
}

TEST_F(InterceptorTest, PreHookAddsHeader) {
  auto pre_hook = [](ServerRequestInterface* request) {
    request->AppendResponseHeader("X-Intercepted", "yes");
    return InterceptResult::kContinue;
  };
  auto handler = [](ServerRequestInterface* request) {
    request->WriteResponseString("HANDLED");
    request->Reply();
  };

  server->RegisterRequestInterceptor("/ok", std::move(pre_hook), nullptr);
  server->RegisterRequestHandler("/ok", std::move(handler),
                                 RequestHandlerOptions());
  server->StartAcceptingRequests();

  auto connection =
      TestEvHTTPConnection::Connect("localhost", server->listen_port());
  ASSERT_TRUE(connection != nullptr);

  TestClientRequest request = {"/ok", "GET", {}, ""};
  TestClientResponse response = {};

  EXPECT_TRUE(connection->BlockingSendRequest(request, &response));
  EXPECT_EQ(response.status, HTTPStatusCode::OK);
  EXPECT_EQ(response.body, "HANDLED");
  const std::string* header = FindResponseHeader(response, "X-Intercepted");
  ASSERT_NE(header, nullptr);
  EXPECT_EQ(*header, "yes");
}

TEST_F(InterceptorTest, ShortCircuits) {
  absl::Notification handler_ran;
  auto pre_hook = [](ServerRequestInterface* request) {
    request->WriteResponseString("denied");
    request->ReplyWithStatus(HTTPStatusCode::UNAUTHORIZED);
    return InterceptResult::kExit;
  };
  auto handler = [&handler_ran](ServerRequestInterface* request) {
    handler_ran.Notify();
    request->WriteResponseString("HANDLED");
    request->Reply();
  };

  server->RegisterRequestInterceptor("/secure", std::move(pre_hook), nullptr);
  server->RegisterRequestHandler("/secure", std::move(handler),
                                 RequestHandlerOptions());
  server->StartAcceptingRequests();

  auto connection =
      TestEvHTTPConnection::Connect("localhost", server->listen_port());
  ASSERT_TRUE(connection != nullptr);

  TestClientRequest request = {"/secure", "GET", {}, ""};
  TestClientResponse response = {};

  EXPECT_TRUE(connection->BlockingSendRequest(request, &response));
  EXPECT_EQ(response.status, HTTPStatusCode::UNAUTHORIZED);
  EXPECT_EQ(response.body, "denied");
  EXPECT_FALSE(handler_ran.HasBeenNotified());
}

TEST_F(InterceptorTest, ChainOrder) {
  EventLog log;
  absl::Notification done;

  server->RegisterRequestInterceptor(
      "/ok",
      [&log](ServerRequestInterface* request) {
        log.Add("preA");
        return InterceptResult::kContinue;
      },
      [&log, &done](ServerRequestInterface* request) {
        log.Add("postA");
        done.Notify();
      });
  server->RegisterRequestInterceptor(
      "/ok",
      [&log](ServerRequestInterface* request) {
        log.Add("preB");
        return InterceptResult::kContinue;
      },
      [&log](ServerRequestInterface* request) { log.Add("postB"); });
  server->RegisterRequestHandler(
      "/ok",
      [&log](ServerRequestInterface* request) {
        log.Add("handler");
        request->WriteResponseString("HANDLED");
        request->Reply();
      },
      RequestHandlerOptions());
  server->StartAcceptingRequests();

  auto connection =
      TestEvHTTPConnection::Connect("localhost", server->listen_port());
  ASSERT_TRUE(connection != nullptr);

  TestClientRequest request = {"/ok", "GET", {}, ""};
  TestClientResponse response = {};

  EXPECT_TRUE(connection->BlockingSendRequest(request, &response));
  EXPECT_EQ(response.status, HTTPStatusCode::OK);
  EXPECT_EQ(response.body, "HANDLED");

  ASSERT_TRUE(done.WaitForNotificationWithTimeout(absl::Seconds(5)));
  EXPECT_EQ(log.events(), (std::vector<std::string>{"preA", "preB", "handler",
                                                    "postB", "postA"}));
}

TEST_F(InterceptorTest, ShortCircuitRunsPostHooks) {
  EventLog log;
  absl::Notification done;
  HTTPStatusCode post_a_status = HTTPStatusCode::UNDEFINED;
  HTTPStatusCode post_b_status = HTTPStatusCode::UNDEFINED;

  server->RegisterRequestInterceptor(
      "/secure",
      [&log](ServerRequestInterface* request) {
        log.Add("preA");
        request->WriteResponseString("denied");
        request->ReplyWithStatus(HTTPStatusCode::UNAUTHORIZED);
        return InterceptResult::kExit;
      },
      [&log, &done, &post_a_status](ServerRequestInterface* request) {
        post_a_status = request->response_status();
        log.Add("postA");
        done.Notify();
      });
  server->RegisterRequestInterceptor(
      "/secure",
      [&log](ServerRequestInterface* request) {
        log.Add("preB");
        return InterceptResult::kContinue;
      },
      [&log, &post_b_status](ServerRequestInterface* request) {
        post_b_status = request->response_status();
        log.Add("postB");
      });
  server->RegisterRequestHandler(
      "/secure",
      [&log](ServerRequestInterface* request) {
        log.Add("handler");
        request->Reply();
      },
      RequestHandlerOptions());
  server->StartAcceptingRequests();

  auto connection =
      TestEvHTTPConnection::Connect("localhost", server->listen_port());
  ASSERT_TRUE(connection != nullptr);

  TestClientRequest request = {"/secure", "GET", {}, ""};
  TestClientResponse response = {};

  EXPECT_TRUE(connection->BlockingSendRequest(request, &response));
  EXPECT_EQ(response.status, HTTPStatusCode::UNAUTHORIZED);
  EXPECT_EQ(response.body, "denied");

  ASSERT_TRUE(done.WaitForNotificationWithTimeout(absl::Seconds(5)));
  EXPECT_EQ(log.events(), (std::vector<std::string>{"preA", "postB", "postA"}));
  EXPECT_EQ(post_b_status, HTTPStatusCode::UNAUTHORIZED);
  EXPECT_EQ(post_a_status, HTTPStatusCode::UNAUTHORIZED);
}

TEST_F(InterceptorTest, PostReadsResponseStatus) {
  absl::Notification done;
  HTTPStatusCode observed = HTTPStatusCode::UNDEFINED;
  auto post_hook = [&observed, &done](ServerRequestInterface* request) {
    observed = request->response_status();
    done.Notify();
  };
  auto handler = [](ServerRequestInterface* request) {
    request->WriteResponseString("created");
    request->ReplyWithStatus(HTTPStatusCode::CREATED);
  };

  server->RegisterRequestInterceptor("/ok", nullptr, std::move(post_hook));
  server->RegisterRequestHandler("/ok", std::move(handler),
                                 RequestHandlerOptions());
  server->StartAcceptingRequests();

  auto connection =
      TestEvHTTPConnection::Connect("localhost", server->listen_port());
  ASSERT_TRUE(connection != nullptr);

  TestClientRequest request = {"/ok", "GET", {}, ""};
  TestClientResponse response = {};

  EXPECT_TRUE(connection->BlockingSendRequest(request, &response));
  EXPECT_EQ(response.status, HTTPStatusCode::CREATED);

  ASSERT_TRUE(done.WaitForNotificationWithTimeout(absl::Seconds(5)));
  EXPECT_EQ(observed, HTTPStatusCode::CREATED);
}

TEST_F(InterceptorTest, PostHookRunsOnAbort) {
  absl::Notification done;
  HTTPStatusCode observed = HTTPStatusCode::UNDEFINED;

  server->RegisterRequestInterceptor(
      "/abort", nullptr, [&observed, &done](ServerRequestInterface* request) {
        observed = request->response_status();
        done.Notify();
      });
  server->RegisterRequestHandler(
      "/abort", [](ServerRequestInterface* request) { request->Abort(); },
      RequestHandlerOptions());
  server->StartAcceptingRequests();

  auto connection =
      TestEvHTTPConnection::Connect("localhost", server->listen_port());
  ASSERT_TRUE(connection != nullptr);

  TestClientRequest request = {"/abort", "GET", {}, ""};
  TestClientResponse response = {};

  EXPECT_TRUE(connection->BlockingSendRequest(request, &response));
  EXPECT_EQ(response.status, HTTPStatusCode::ERROR);

  ASSERT_TRUE(done.WaitForNotificationWithTimeout(absl::Seconds(5)));
  EXPECT_EQ(observed, HTTPStatusCode::ERROR);
}

TEST_F(InterceptorTest, PostHookReadsRequestHeaders) {
  absl::Notification done;
  std::string observed_id;
  bool found_in_header_list = false;
  bool missing_header_empty = false;

  server->RegisterRequestInterceptor(
      "/headers", nullptr, [&](ServerRequestInterface* request) {
        observed_id = std::string(request->GetRequestHeader("x-request-id"));
        auto names = request->request_headers();
        found_in_header_list =
            std::any_of(names.begin(), names.end(), [](absl::string_view name) {
              return absl::EqualsIgnoreCase(name, "X-Request-Id");
            });
        missing_header_empty =
            request->GetRequestHeader("X-Does-Not-Exist").empty();
        done.Notify();
      });
  server->RegisterRequestHandler(
      "/headers",
      [](ServerRequestInterface* request) {
        request->WriteResponseString("OK");
        request->Reply();
      },
      RequestHandlerOptions());
  server->StartAcceptingRequests();

  auto connection =
      TestEvHTTPConnection::Connect("localhost", server->listen_port());
  ASSERT_TRUE(connection != nullptr);

  TestClientRequest request = {
      "/headers", "GET", {{"X-Request-Id", "req-123"}}, ""};
  TestClientResponse response = {};

  EXPECT_TRUE(connection->BlockingSendRequest(request, &response));
  EXPECT_EQ(response.status, HTTPStatusCode::OK);

  ASSERT_TRUE(done.WaitForNotificationWithTimeout(absl::Seconds(5)));
  EXPECT_EQ(observed_id, "req-123");
  EXPECT_TRUE(found_in_header_list);
  EXPECT_TRUE(missing_header_empty);
}

TEST_F(InterceptorTest, Dispatcher) {
  auto dispatcher = [](ServerRequestInterface* request) {
    if (request->uri_path() != "/ok") {
      return Interceptor{};
    }
    return Interceptor{
        [](ServerRequestInterface* request) {
          request->AppendResponseHeader("X-Dispatched", "yes");
          return InterceptResult::kContinue;
        },
        nullptr};
  };
  auto handler = [](ServerRequestInterface* request) {
    request->WriteResponseString("HANDLED");
    request->Reply();
  };

  server->RegisterRequestInterceptorDispatcher(std::move(dispatcher));
  server->RegisterRequestHandler("/ok", handler, RequestHandlerOptions());
  server->RegisterRequestHandler("/other", handler, RequestHandlerOptions());
  server->StartAcceptingRequests();

  auto connection =
      TestEvHTTPConnection::Connect("localhost", server->listen_port());
  ASSERT_TRUE(connection != nullptr);

  TestClientRequest request = {"/ok", "GET", {}, ""};
  TestClientResponse response = {};
  EXPECT_TRUE(connection->BlockingSendRequest(request, &response));
  EXPECT_EQ(response.status, HTTPStatusCode::OK);
  EXPECT_NE(FindResponseHeader(response, "X-Dispatched"), nullptr);

  request = {"/other", "GET", {}, ""};
  response = {};
  EXPECT_TRUE(connection->BlockingSendRequest(request, &response));
  EXPECT_EQ(response.status, HTTPStatusCode::OK);
  EXPECT_EQ(FindResponseHeader(response, "X-Dispatched"), nullptr);
}

TEST_F(InterceptorTest, ExactPathAndDispatchersCompose) {
  EventLog log;
  absl::Notification done;

  server->RegisterRequestInterceptor(
      "/ok",
      [&log](ServerRequestInterface* request) {
        log.Add("exact_pre");
        return InterceptResult::kContinue;
      },
      [&log, &done](ServerRequestInterface* request) {
        log.Add("exact_post");
        done.Notify();
      });
  server->RegisterRequestInterceptorDispatcher(
      [&log](ServerRequestInterface* request) {
        return Interceptor{
            [&log](ServerRequestInterface* request) {
              log.Add("disp1_pre");
              return InterceptResult::kContinue;
            },
            [&log](ServerRequestInterface* request) { log.Add("disp1_post"); }};
      });
  server->RegisterRequestInterceptorDispatcher(
      [&log](ServerRequestInterface* request) {
        return Interceptor{
            [&log](ServerRequestInterface* request) {
              log.Add("disp2_pre");
              return InterceptResult::kContinue;
            },
            [&log](ServerRequestInterface* request) { log.Add("disp2_post"); }};
      });
  server->RegisterRequestHandler(
      "/ok",
      [&log](ServerRequestInterface* request) {
        log.Add("handler");
        request->Reply();
      },
      RequestHandlerOptions());
  server->StartAcceptingRequests();

  auto connection =
      TestEvHTTPConnection::Connect("localhost", server->listen_port());
  ASSERT_TRUE(connection != nullptr);

  // Query string is ignored for exact-path matching.
  TestClientRequest request = {"/ok?foo=1", "GET", {}, ""};
  TestClientResponse response = {};

  EXPECT_TRUE(connection->BlockingSendRequest(request, &response));
  EXPECT_EQ(response.status, HTTPStatusCode::OK);

  ASSERT_TRUE(done.WaitForNotificationWithTimeout(absl::Seconds(5)));
  EXPECT_EQ(log.events(),
            (std::vector<std::string>{"exact_pre", "disp1_pre", "disp2_pre",
                                      "handler", "disp2_post", "disp1_post",
                                      "exact_post"}));
}

TEST_F(InterceptorTest, NullRegistrationsAndUnmatchedPaths) {
  absl::Notification interceptor_ran;

  server->RegisterRequestInterceptor("/ok", nullptr, nullptr);
  server->RegisterRequestInterceptorDispatcher(nullptr);
  server->RegisterRequestInterceptorDispatcher(
      [&interceptor_ran](ServerRequestInterface* request) {
        return Interceptor{
            [&interceptor_ran](ServerRequestInterface* request) {
              if (request->uri_path() == "/missing") {
                interceptor_ran.Notify();
              }
              return InterceptResult::kContinue;
            },
            nullptr};
      });
  server->RegisterRequestHandler(
      "/ok",
      [](ServerRequestInterface* request) {
        request->WriteResponseString("OK");
        request->Reply();
      },
      RequestHandlerOptions());
  server->StartAcceptingRequests();

  auto connection =
      TestEvHTTPConnection::Connect("localhost", server->listen_port());
  ASSERT_TRUE(connection != nullptr);

  TestClientRequest request = {"/ok", "GET", {}, ""};
  TestClientResponse response = {};
  EXPECT_TRUE(connection->BlockingSendRequest(request, &response));
  EXPECT_EQ(response.status, HTTPStatusCode::OK);
  EXPECT_EQ(response.body, "OK");

  request = {"/missing", "GET", {}, ""};
  response = {};
  EXPECT_TRUE(connection->BlockingSendRequest(request, &response));
  EXPECT_EQ(response.status, HTTPStatusCode::NOT_FOUND);
  EXPECT_FALSE(interceptor_ran.HasBeenNotified());
}

}  // namespace
}  // namespace net_http
