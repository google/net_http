import Foundation
import GTMSessionFetcher
import Network
import UIKit
import WebChannel

/// Custom logger that prints SDK events and forwards HTTP request/response payloads to WebChannelService.
final class TestAppLogger: NSObject, WCLogger, @unchecked Sendable {
  weak var service: WebChannelService?

  init(service: WebChannelService?) {
    self.service = service
    super.init()
  }

  func logInfo(_ message: String) {
    print("[SDK Info] \(message)")
    NetworkFailureLog.emit("sdk_info", ["text": message])
  }

  func logDebug(_ message: String) {
    print("[SDK Debug] \(message)")
    NetworkFailureLog.emit("sdk_debug", ["text": message])
  }

  func logWarning(_ message: String) {
    print("[SDK Warning] \(message)")
    NetworkFailureLog.emit("sdk_warning", ["text": message])
  }

  func dumpException(_ e: NSException, withMessage message: String) {
    print("[SDK Exception] \(e.name): \(message)")
  }

  func logError(_ message: String) {
    print("[SDK Error] \(message)")
    NetworkFailureLog.emit("sdk_error", ["text": message])
  }

  func logHTTPRequest(
    _ verb: String,
    url: URL,
    id: String,
    attempt: Int64,
    postData: String?
  ) {
    let postPreview = postData != nil ? " | PostData: \(postData!)" : ""
    let logMsg =
      "🌐 [HTTP Req] (\(id)) [attempt \(attempt)] \(verb) \(url.absoluteString)\(postPreview)"
    print(logMsg)
    NetworkFailureLog.emit("http_log", ["text": logMsg])
    DispatchQueue.main.async {
      self.service?.log(logMsg)
    }
  }

  func logHTTPChannelResponseMetaData(
    _ verb: String,
    url: URL,
    id: String,
    attempt: Int64,
    state: WCRequestReadyState,
    statusCode code: Int32
  ) {
    NetworkFailureLog.emit(
      "http_state",
      [
        "rid": id, "attempt": attempt, "url": url.absoluteString,
        "method": verb, "readyState": state.rawValue, "status": code,
      ])
    print(
      "🌐 [HTTP Resp Meta] (\(id)) [attempt \(attempt)] \(verb) \(url.absoluteString) status: \(code)"
    )
  }

  func logHTTPChannelResponseText(_ text: String, id: String, desc: String?) {
    let descPart = desc != nil ? " [\(desc!)]" : ""
    let logMsg = "🌐 [HTTP Resp Body] (\(id))\(descPart): \(text)"
    print(logMsg)
    NetworkFailureLog.emit("http_log", ["text": logMsg])
    DispatchQueue.main.async {
      self.service?.log(logMsg)
    }
  }
}

/// Custom WCSupport implementation providing the custom TestAppLogger and forwarding to WCDefaultSupport.
final class TestAppSupport: NSObject, WCSupport, @unchecked Sendable {
  private let defaultSupport: WCDefaultSupport
  private let transportDecorator: NetworkFailureTransportDecorator?
  private let experimentFetcherService: GTMSessionFetcherService?
  private var invalidationObserver: NSObjectProtocol?
  private let metricsLock = NSLock()
  private var collectedTaskMetrics: [[String: Any]] = []
  let customLogger: TestAppLogger

  var taskMetricsSnapshot: [[String: Any]] {
    metricsLock.lock()
    defer { metricsLock.unlock() }
    return collectedTaskMetrics
  }

  init(service: WebChannelService?) {
    self.customLogger = TestAppLogger(service: service)
    let useHTTP3 = ProcessInfo.processInfo.environment["NETTEST_HTTP3"] == "1"
    let logTransport = ProcessInfo.processInfo.environment["NETTEST_TRANSPORT_LOG"] == "1"
    if NetworkFailureLog.enabled && (useHTTP3 || logTransport) {
      let fetcherService = GTMSessionFetcherService()
      fetcherService.cookieStorage = GTMSessionCookieStorage()
      let decorator = NetworkFailureTransportDecorator(assumeHTTP3: useHTTP3)
      fetcherService.addDecorator(decorator)
      self.transportDecorator = decorator
      self.experimentFetcherService = fetcherService
      self.defaultSupport = WCDefaultSupport(fetcherService: fetcherService)
    } else {
      self.transportDecorator = nil
      self.experimentFetcherService = nil
      self.defaultSupport = WCDefaultSupport()!
    }
    super.init()
    if ProcessInfo.processInfo.environment["NETTEST_QLOG_STARTUP"] == "1",
      let fetcherService = experimentFetcherService {
      invalidationObserver = NotificationCenter.default.addObserver(
        forName: .gtmSessionFetcherServiceSessionBecameInvalid,
        object: fetcherService, queue: nil
      ) { _ in
        // GTMSessionFetcher posts this from URLSession's didBecomeInvalid callback.
        NetworkFailureLog.emit("qlog_session_invalidated")
      }
    }
    defaultSupport.taskMetricsHandler = { [weak self] metrics in
      if let metrics { self?.recordTaskMetrics(metrics) }
    }
  }

  /// Called only after the experiment closes the channel. resetSession's existing
  /// implementation calls finishTasksAndInvalidate on the shared URLSession.
  func finishQlogSession() {
    guard ProcessInfo.processInfo.environment["NETTEST_QLOG_STARTUP"] == "1",
      let fetcherService = experimentFetcherService else { return }
    defaultSupport.dispatchQueue.async {
      NetworkFailureLog.emit("qlog_session_finish_requested")
      fetcherService.resetSession()
    }
  }

  deinit {
    if let invalidationObserver {
      NotificationCenter.default.removeObserver(invalidationObserver)
    }
  }

  private func recordTaskMetrics(_ metrics: URLSessionTaskMetrics) {
    let records: [[String: Any]] = metrics.transactionMetrics.map { transaction in
      let url = transaction.request.url
      let query = URLComponents(
        url: url ?? URL(fileURLWithPath: "/"), resolvingAgainstBaseURL: false)
      let rid = query?.queryItems?.first(where: { $0.name == "RID" })?.value ?? ""
      var record: [String: Any] = [
        "rid": rid,
        "method": transaction.request.httpMethod ?? "",
        "url": url?.absoluteString ?? "",
        "protocol": transaction.networkProtocolName ?? "unknown",
        "reusedConnection": transaction.isReusedConnection,
        "isCellular": transaction.isCellular,
      ]
      if let start = transaction.connectStartDate, let end = transaction.connectEndDate {
        record["tcpConnectMs"] = end.timeIntervalSince(start) * 1000
      }
      if let start = transaction.secureConnectionStartDate,
        let end = transaction.secureConnectionEndDate
      {
        record["tlsMs"] = end.timeIntervalSince(start) * 1000
      }
      for (key, date) in [
        ("fetchStart", transaction.fetchStartDate),
        ("domainLookupStart", transaction.domainLookupStartDate),
        ("domainLookupEnd", transaction.domainLookupEndDate),
        ("connectStart", transaction.connectStartDate),
        ("connectEnd", transaction.connectEndDate),
        ("secureConnectionStart", transaction.secureConnectionStartDate),
        ("secureConnectionEnd", transaction.secureConnectionEndDate),
        ("requestStart", transaction.requestStartDate),
        ("requestEnd", transaction.requestEndDate),
        ("responseStart", transaction.responseStartDate),
        ("responseEnd", transaction.responseEndDate),
      ] {
        if let date { record[key] = date.timeIntervalSince1970 }
      }
      if let address = transaction.localAddress { record["localAddress"] = address }
      if let address = transaction.remoteAddress { record["remoteAddress"] = address }
      if let port = transaction.localPort { record["localPort"] = port }
      if let port = transaction.remotePort { record["remotePort"] = port }
      return record
    }
    metricsLock.lock()
    collectedTaskMetrics.append(contentsOf: records)
    NetworkFailureLog.emit("task_metrics", ["transactions": records])
    metricsLock.unlock()
  }

  var urlEncoder: any WCURLEncoder {
    return defaultSupport.urlEncoder
  }

  var logger: any WCLogger {
    return customLogger
  }

  var jsonDecoder: any WCJSONDecoder {
    return defaultSupport.jsonDecoder
  }

  var dispatchQueue: DispatchQueue {
    return defaultSupport.dispatchQueue
  }

  func httpRequest(_ handler: any WCRequestStateChangedHandler) -> any WCHTTPRequest {
    return defaultSupport.httpRequest(handler)
  }

  func notifyStatEvent(_ event: WCRequestStat) {
    defaultSupport.notifyStatEvent(event)
  }

  func notifyServerReachabilityEvent(_ event: WCServerReachability) {
    defaultSupport.notifyServerReachabilityEvent(event)
  }

  func notifyTimingEvent(
    withSize size: Int32,
    withRTT rtt: TimeInterval,
    withRetries retries: Int32
  ) {
    defaultSupport.notifyTimingEvent(
      withSize: size, withRTT: rtt, withRetries: retries)
  }

  func notifyHandshakeTimingEvent(withRtt rtt: TimeInterval) {
    NetworkFailureLog.emit("handshake_rtt", ["rtt": rtt])
    defaultSupport.notifyHandshakeTimingEvent(withRtt: rtt)
  }

  func notifyHandshakeResponseHeaders(_ headers: [String: String]) {
    NetworkFailureLog.emit("handshake_headers", ["headers": headers])
    defaultSupport.notifyHandshakeResponseHeaders(headers)
  }

  func setTimeout(_ timeout: TimeInterval, block: (() -> Void)!) -> (any WCTimer)! {
    return defaultSupport.setTimeout(timeout, block: block)
  }

  func setTimeout(
    _ timeout: TimeInterval,
    block: (() -> Void)!,
    context: WCFailureRecoveryContext
  ) -> (any WCTimer)! {
    return defaultSupport.setTimeout(timeout, block: block, context: context)
  }

  func clearTimeout(_ timer: (any WCTimer)!) {
    defaultSupport.clearTimeout(timer)
  }
}

// Opt-in networking experiment support. Normal launches do not enable this.

enum NetworkFailureQlog {
  /// Run from App.init, before the view/service creates any network objects.
  static func configureAtStartupIfRequested() {
    guard ProcessInfo.processInfo.environment["NETTEST_AUTORUN"] == "1",
      ProcessInfo.processInfo.environment["NETTEST_QLOG_STARTUP"] == "1" else { return }
    do {
      let directory = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("NetworkFailureQlog", isDirectory: true)
        .appendingPathComponent(UUID().uuidString, isDirectory: true)
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      let result = setenv("QUIC_LOG_DIRECTORY", directory.path, 1)
      NetworkFailureLog.emit("qlog_startup_configuration", [
        "path": directory.path, "setenvResult": result,
      ])
    } catch {
      NetworkFailureLog.emit("qlog_prepare_error", ["error": String(describing: error)])
    }
  }
}

/// Logs transport failures for opted-in experiments and optionally hints h3.
/// Actual protocol use must be established from URLSession transaction metrics.
private final class NetworkFailureTransportDecorator: NSObject, GTMFetcherDecoratorProtocol {
  private let assumeHTTP3: Bool

  init(assumeHTTP3: Bool) {
    self.assumeHTTP3 = assumeHTTP3
    super.init()
  }

  func fetcherWillStart(
    _ fetcher: GTMSessionFetcher,
    completionHandler handler: @escaping GTMFetcherDecoratorFetcherWillStartCompletionHandler
  ) {
    guard var request = fetcher.request else {
      handler(nil, nil)
      return
    }
    if assumeHTTP3 { request.assumesHTTP3Capable = true }
    NetworkFailureLog.emit(assumeHTTP3 ? "http3_request" : "transport_request", [
      "url": request.url?.absoluteString ?? "", "method": request.httpMethod ?? "",
      "assumesHTTP3Capable": assumeHTTP3,
    ])
    handler(request, nil)
  }

  func fetcherDidFinish(
    _ fetcher: GTMSessionFetcher, with data: Data?, error: Error?,
    completionHandler handler: @escaping () -> Void
  ) {
    if let error = error as NSError? {
      var fields = Self.errorFields(error)
      fields["url"] = fetcher.request?.url?.absoluteString ?? ""
      var underlyingErrors: [[String: Any]] = []
      var current = error
      var visited: Set<ObjectIdentifier> = [ObjectIdentifier(error)]
      while let underlying = current.userInfo[NSUnderlyingErrorKey] as? NSError,
        visited.insert(ObjectIdentifier(underlying)).inserted
      {
        underlyingErrors.append(Self.errorFields(underlying))
        current = underlying
      }
      if !underlyingErrors.isEmpty { fields["underlyingErrors"] = underlyingErrors }
      NetworkFailureLog.emit("transport_error", fields)
    }
    handler()
  }

  private static func errorFields(_ error: NSError) -> [String: Any] {
    var fields: [String: Any] = ["domain": error.domain, "code": error.code]
    for key in ["_kCFStreamErrorDomainKey", "_kCFStreamErrorCodeKey"] {
      if let value = error.userInfo[key] as? NSNumber {
        fields[key] = value.intValue
      }
    }
    return fields
  }
}

/// Independent diagnostics only. A successful control-host request is not
/// WebChannel HTTP/3 coverage and never substitutes for staging-host metrics.
private final class NetworkFailureHTTP3Diagnostic: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
  private var session: URLSession?
  private var pending = 0

  func run() {
    guard session == nil else { return }
    let configuration = URLSessionConfiguration.ephemeral
    configuration.timeoutIntervalForRequest = 12
    configuration.timeoutIntervalForResource = 15
    let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
    self.session = session
    let endpoint = ProcessInfo.processInfo.environment["NETTEST_ENDPOINT"]
      ?? "https://webchannel.sandbox.google.com/staging/channel/generator"
    let urls = [endpoint,
                "https://www.google.com/generate_204"]
    pending = urls.count * 3
    NetworkFailureLog.emit("http3_diagnostic_start", ["requests": pending])
    for text in urls {
      for _ in 0..<3 {
        var request = URLRequest(url: URL(string: text)!)
        request.httpMethod = "HEAD"
        request.assumesHTTP3Capable = true
        session.dataTask(with: request) { [weak self] _, response, error in
          var fields: [String: Any] = ["url": text]
          if let response = response as? HTTPURLResponse {
            fields["status"] = response.statusCode
            fields["altSvc"] = response.value(forHTTPHeaderField: "Alt-Svc") ?? ""
          }
          if let error = error as NSError? {
            fields["errorDomain"] = error.domain
            fields["errorCode"] = error.code
          }
          NetworkFailureLog.emit("http3_diagnostic_response", fields)
          DispatchQueue.main.async {
            guard let self else { return }
            self.pending -= 1
            if self.pending == 0 {
              self.session?.finishTasksAndInvalidate()
              self.session = nil
              NetworkFailureLog.emit("http3_diagnostic_complete")
            }
          }
        }.resume()
      }
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask,
                  didFinishCollecting metrics: URLSessionTaskMetrics) {
    NetworkFailureLog.emit("http3_diagnostic_metrics", [
      "transactions": metrics.transactionMetrics.map {
        ["url": $0.request.url?.absoluteString ?? "",
         "protocol": $0.networkProtocolName ?? "unknown",
         "isCellular": $0.isCellular, "reusedConnection": $0.isReusedConnection]
      },
    ])
  }

  func cancel() {
    session?.invalidateAndCancel()
  }
}

final class NetworkFailureLog: @unchecked Sendable {
  static let enabled = ProcessInfo.processInfo.environment["NETTEST_AUTORUN"] == "1"
  private static let lock = NSLock()
  static func emit(_ kind: String, _ fields: [String: Any] = [:]) {
    guard enabled else { return }
    var record = fields
    record["kind"] = kind
    record["deviceUnixSeconds"] = Date().timeIntervalSince1970
    record["deviceUptimeSeconds"] = ProcessInfo.processInfo.systemUptime
    record["run"] = ProcessInfo.processInfo.environment["NETTEST_RUN"] ?? ""
    guard let data = try? JSONSerialization.data(withJSONObject: record, options: [.sortedKeys]),
      let text = String(data: data, encoding: .utf8)
    else { return }
    lock.lock()
    print("[NETTEST] \(text)")
    fflush(stdout)
    lock.unlock()
  }
}

final class NetworkFailureControl: @unchecked Sendable {
  weak var service: WebChannelService?
  private let monitor = NWPathMonitor()
  // Accessed only on the path monitor queue. Labels are local to this run.
  private var gatewayLabels: [NWEndpoint: Int] = [:]
  private var observers: [NSObjectProtocol] = []
  private var timer: Timer?
  private var healthTimer: Timer?
  private var interfaceProbe: InterfaceConnectivityProbe?
  private let http3Diagnostic = NetworkFailureHTTP3Diagnostic()

  private func recordPath(_ path: NWPath) {
    let gateways: [[String: Any]] = path.gateways.map { gateway in
      let label = gatewayLabels[gateway, default: gatewayLabels.count + 1]
      gatewayLabels[gateway] = label
      let family: String
      switch gateway {
      case .hostPort(host: .ipv4, port: _): family = "ipv4"
      case .hostPort(host: .ipv6, port: _): family = "ipv6"
      default: family = "other"
      }
      return ["label": label, "family": family]
    }
    let interfaces = path.availableInterfaces.map { String(describing: $0.type) }
    NetworkFailureLog.emit("path", [
      "status": String(describing: path.status),
      "wifi": path.usesInterfaceType(.wifi), "cellular": path.usesInterfaceType(.cellular),
      "wired": path.usesInterfaceType(.wiredEthernet), "expensive": path.isExpensive,
      "constrained": path.isConstrained,
      "unsatisfiedReason": path.status == .unsatisfied
        ? String(describing: path.unsatisfiedReason) : "",
      "supportsIPv4": path.supportsIPv4, "supportsIPv6": path.supportsIPv6,
      "supportsDNS": path.supportsDNS,
      "availableInterfaces": interfaces, "availableInterfaceCount": interfaces.count,
      "gateways": gateways, "gatewayCount": gateways.count,
    ])
  }

  init(service: WebChannelService) {
    self.service = service
    if ProcessInfo.processInfo.environment["NETTEST_INTERFACE_ONLY"] == "1"
      || ProcessInfo.processInfo.environment["NETTEST_INTERFACE_PROBE"] == "1" {
      interfaceProbe = InterfaceConnectivityProbe()
    }
    UIApplication.shared.isIdleTimerDisabled = true
    healthTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in
      NetworkFailureLog.emit(
        "heartbeat", ["applicationState": UIApplication.shared.applicationState.rawValue])
    }
    monitor.pathUpdateHandler = { [weak self] path in
      self?.recordPath(path)
    }
    monitor.start(queue: DispatchQueue(label: "nettest.path"))
    for name in [
      UIApplication.didEnterBackgroundNotification, UIApplication.willEnterForegroundNotification,
      UIApplication.didBecomeActiveNotification, UIApplication.willResignActiveNotification,
    ] {
      observers.append(
        NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { note in
          NetworkFailureLog.emit("lifecycle", ["notification": note.name.rawValue])
        })
    }
    for name in [
      "com.pmodular.webchannel.nettest.send", "com.pmodular.webchannel.nettest.close",
      "com.pmodular.webchannel.nettest.probe",
      "com.pmodular.webchannel.nettest.interfaces",
      "com.pmodular.webchannel.nettest.http3diagnostic",
      "com.pmodular.webchannel.nettest.qlogfinish",
    ] {
      CFNotificationCenterAddObserver(
        CFNotificationCenterGetDarwinNotifyCenter(),
        Unmanaged.passUnretained(self).toOpaque(),
        { _, pointer, name, _, _ in
          guard let pointer, let name else { return }
          let control = Unmanaged<NetworkFailureControl>.fromOpaque(pointer).takeUnretainedValue()
          let action = name.rawValue as String
          DispatchQueue.main.async { control.handle(action) }
        }, name as CFString, nil, .deliverImmediately)
    }
    NetworkFailureLog.emit(
      "autorun_start",
      [
        "traffic": ProcessInfo.processInfo.environment["NETTEST_TRAFFIC"] ?? "idle",
        "model": UIDevice.current.model, "os": UIDevice.current.systemVersion,
        "pid": ProcessInfo.processInfo.processIdentifier,
        "controlProtocolVersion": 3,
      ])
  }
  private func handle(_ name: String) {
    NetworkFailureLog.emit("control", ["action": name])
    if name.hasSuffix(".qlogfinish") {
      timer?.invalidate()
      service?.disconnect()
      service?.testSupport?.finishQlogSession()
      return
    }
    if name.hasSuffix(".close") {
      timer?.invalidate()
      interfaceProbe?.cancel()
      http3Diagnostic.cancel()
      service?.disconnect()
      return
    }
    if name.hasSuffix(".interfaces") {
      interfaceProbe?.run()
      return
    }
    if name.hasSuffix(".http3diagnostic") {
      if ProcessInfo.processInfo.environment["NETTEST_INTERFACE_ONLY"] == "1" {
        http3Diagnostic.run()
      }
      return
    }
    if name.hasSuffix(".probe") {
      service?.sendEcho(message: "NETTEST_PROBE")
      return
    }
    service?.sendEcho(message: "network-failure pending write")
    if ProcessInfo.processInfo.environment["NETTEST_TRAFFIC"] == "periodic" {
      timer?.invalidate()
      timer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
        self?.service?.sendEcho(message: "network-failure periodic write")
      }
    }
  }
  func opened() {
    NetworkFailureLog.emit("open")
    if ProcessInfo.processInfo.environment["NETTEST_TRAFFIC"] == "streaming" {
      service?.sendStreaming(message: "network-failure stream", numMessages: 1000, intervalMs: 1000)
    }
  }
  deinit {
    interfaceProbe?.cancel()
    http3Diagnostic.cancel()
    monitor.cancel()
    timer?.invalidate()
    healthTimer?.invalidate()
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
    CFNotificationCenterRemoveEveryObserver(
      CFNotificationCenterGetDarwinNotifyCenter(), Unmanaged.passUnretained(self).toOpaque())
  }
}
