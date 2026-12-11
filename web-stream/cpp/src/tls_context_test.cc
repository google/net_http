// Copyright 2026 Google LLC
// Licensed under the Apache License, Version 2.0.

#include "tls_context.h"

#include <gtest/gtest.h>

namespace {

std::string CertPath(const char* name) {
  return std::string(TEST_CERTS_DIR) + "/" + name;
}

void ServerIdentity(TlsContext& context) {
  context.set_certificate_file(CertPath("server.crt"));
  context.set_private_key_file(CertPath("server.key"));
}

TEST(TlsContextTest, ServerDefaultsToNormalTlsAndCanRequireClientCertificates) {
  TlsContext context;
  ServerIdentity(context);
  context.set_ca_file(CertPath("ca.crt"));
  ASSERT_TRUE(context.Init(true));
  EXPECT_EQ(SSL_CTX_get_verify_mode(context.ssl_ctx()), SSL_VERIFY_NONE);
  ASSERT_TRUE(context.Init(true, true));
  EXPECT_EQ(SSL_CTX_get_verify_mode(context.ssl_ctx()),
            SSL_VERIFY_PEER | SSL_VERIFY_FAIL_IF_NO_PEER_CERT);
  ASSERT_TRUE(context.Init(true, false));
  EXPECT_EQ(SSL_CTX_get_verify_mode(context.ssl_ctx()), SSL_VERIFY_NONE);
}

TEST(TlsContextTest, ClientAlwaysVerifiesPeerIncludingWithEmptyDefaultStore) {
  TlsContext context;
  context.set_default_trust({}, "");
  ASSERT_TRUE(context.Init(false, false));
  EXPECT_EQ(SSL_CTX_get_verify_mode(context.ssl_ctx()), SSL_VERIFY_PEER);
}

TEST(TlsContextTest, ClientCanInitializeWithNativeDefaultPaths) {
  TlsContext context;
  ASSERT_TRUE(context.Init(false));
  EXPECT_EQ(SSL_CTX_get_verify_mode(context.ssl_ctx()), SSL_VERIFY_PEER);
}

TEST(TlsContextTest, InvalidDefaultCertificateFailsInitialization) {
  TlsContext context;
  context.set_default_trust({"invalid DER"}, "");
  EXPECT_FALSE(context.Init(false));
}

TEST(TlsContextTest, ExplicitCaFileReplacesSuppliedDefaults) {
  TlsContext context;
  context.set_default_trust({"invalid DER"}, "");
  context.set_ca_file(CertPath("ca.crt"));
  EXPECT_TRUE(context.Init(false));
  context.set_ca_file(CertPath("missing-ca.crt"));
  EXPECT_FALSE(context.Init(false));
}

TEST(TlsContextTest, ServerNeedsIdentityAndClientNeedsCompleteOptionalIdentity) {
  TlsContext context;
  EXPECT_FALSE(context.Init(true, false));
  context.set_certificate_file(CertPath("client.crt"));
  EXPECT_FALSE(context.Init(false));
  context.set_private_key_file(CertPath("client.key"));
  EXPECT_TRUE(context.Init(false));
}

}  // namespace
