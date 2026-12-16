import Foundation

/// One upload: a background `URLSession` driving one PUT per part.
///
/// All mutable state is owned by `queue`; the URLSession delegate hops onto it, and the
/// public control methods hop onto it. Progress = bytes of acknowledged parts + bytes the
/// system has sent so far for in-flight parts (`didSendBodyData`), throttled to ~20 Hz.
///
/// Single-URL uploads PUT the source file directly. Multipart uploads copy each part into a
/// temporary file, because background sessions can only upload from files.
///
/// Background behaviour: the bytes move out of process (nsurlsessiond). Two rules from Apple
/// shape the scheduling:
///  - A task created while the app is in the background is treated as discretionary and
///    waits behind the session's resume rate limiter, whose delay doubles each time the app
///    is woken. So parts are handed to the daemon up front, while the app is still in the
///    foreground (up to `queuedBytesLimit` of part files), and `httpMaximumConnectionsPerHost`
///    caps how many run at once, instead of feeding parts one batch at a time from
///    completion callbacks.
///  - A process timer does not fire once iOS suspends the app. Retries are therefore new
///    tasks created immediately with `earliestBeginDate` set, held by the daemon, not
///    `asyncAfter` timers kept alive by a background-task assertion.
/// `backgroundActivity` still covers the short in-process window after a callback (copying a
/// part out of the source file, creating its task). Connectivity errors
/// (`NSURLErrorNotConnectedToInternet` & co.) do not consume retry attempts: the daemon
/// already waits for connectivity, and the device cycling radios while locked must not fail
/// an upload.
final class UploadSession: NSObject {

  enum State: String {
    case idle, uploading, paused, completed, failed, cancelled
  }

  static let maxAttemptsPerPart = 3
  static let maxConnectivityRetriesPerPart = 20
  static let progressEmitInterval: TimeInterval = 0.05
  /// Upper bound on part files copied out and queued at the daemon at once. Everything fits
  /// for typical recordings; for multi-GB files the rest is queued as parts finish.
  static let queuedBytesLimit: Int64 = 1 << 30

  /// Failures that mean "no network right now", not "the server rejected the part".
  static let connectivityErrorCodes: Set<Int> = [
    NSURLErrorNotConnectedToInternet,
    NSURLErrorNetworkConnectionLost,
    NSURLErrorCannotConnectToHost,
    NSURLErrorCannotFindHost,
    NSURLErrorDNSLookupFailed,
    NSURLErrorInternationalRoamingOff,
    NSURLErrorCallIsActive,
    NSURLErrorDataNotAllowed,
    NSURLErrorBackgroundSessionWasDisconnected,
    // With every part queued up front, a part can wait its turn for a connection; a timeout
    // then says nothing about the server and must not use up one of its attempts.
    NSURLErrorTimedOut,
  ]

  let uploadId: String
  let totalBytes: Int64
  let parts: [UploadPart]
  let maxParallel: Int
  let contentType: String
  let sessionIdentifier: String
  let queue = DispatchQueue(label: "NitroCloudUploader.UploadSession")

  weak var delegate: UploadSessionDelegate?

  private(set) var state: State = .idle
  private(set) var bytesUploaded: Int64 = 0

  var isPaused: Bool { state == .paused }
  var progress: Double { totalBytes > 0 ? Double(bytesUploaded) / Double(totalBytes) : 0 }

  private let sourceURL: URL
  private let partsDirectory: URL
  private var urlSession: URLSession!
  private var activeTasks: [Int: URLSessionTask] = [:]       // part index -> task
  private var partIndexByTaskId: [Int: Int] = [:]            // taskIdentifier -> part index
  private var completedParts: Set<Int> = []
  private var attempts: [Int: Int] = [:]                     // part index -> attempts so far
  private var connectivityRetries: [Int: Int] = [:]          // part index -> connectivity retries so far
  private var pendingRetries = 0                             // always 0 now: retries live at the daemon
  private let backgroundActivity: BackgroundActivity
  private var etags: [String]
  private var completedBytes: Int64 = 0
  private var inFlightBytes: [Int: Int64] = [:]              // part index -> bytes sent this attempt
  private var lastProgressEmitAt: TimeInterval = 0
  private var continuation: CheckedContinuation<UploadResult, Error>?

  init(
    uploadId: String,
    file: UploadFile,
    parts: [UploadPart],
    maxParallel: Int,
    contentType: String,
    delegate: UploadSessionDelegate
  ) {
    self.uploadId = uploadId
    self.sourceURL = file.url
    self.totalBytes = file.size
    self.parts = parts
    self.maxParallel = maxParallel
    self.contentType = contentType
    self.delegate = delegate
    self.etags = Array(repeating: "", count: parts.count)
    self.sessionIdentifier = NitroCloudUploaderBackgroundEvents.identifierPrefix + uploadId
    self.backgroundActivity = BackgroundActivity(name: "NitroCloudUploader.\(uploadId)")
    self.partsDirectory = FileManager.default.temporaryDirectory
      .appendingPathComponent("NitroCloudUploader", isDirectory: true)
      .appendingPathComponent(uploadId, isDirectory: true)
    super.init()

    let config = URLSessionConfiguration.background(withIdentifier: sessionIdentifier)
    config.isDiscretionary = false
    config.sessionSendsLaunchEvents = true
    // Every part may be queued at once; this is what keeps only `maxParallel` on the wire.
    // (Over HTTP/2 several parts can share one connection, so this is a ceiling on
    // connections, not an exact count of parts in flight.)
    config.httpMaximumConnectionsPerHost = maxParallel
    // Queued parts may wait for a free connection; give them room before timing out.
    config.timeoutIntervalForRequest = 300
    self.urlSession = URLSession(configuration: config, delegate: self, delegateQueue: nil)
    NitroCloudUploaderBackgroundEvents.register(identifier: sessionIdentifier)
  }

  // MARK: - Control

  func start() async throws -> UploadResult {
    return try await withCheckedThrowingContinuation { continuation in
      queue.async {
        // cancel() ran before start() got here: settle as cancelled without uploading.
        if self.state == .cancelled {
          self.urlSession.invalidateAndCancel()
          NitroCloudUploaderBackgroundEvents.unregister(identifier: self.sessionIdentifier)
          continuation.resume(returning: UploadResult(uploadId: self.uploadId, success: false, etags: []))
          return
        }
        self.continuation = continuation
        self.state = .uploading
        self.backgroundActivity.begin()
        UploadSession.prepareDaemonCacheDirectory()
        self.startPendingParts()
        self.releaseBackgroundActivityIfIdle()
      }
    }
  }

  /// Apple: `suspend()` on a background task is not a user-level pause; the daemon may keep
  /// transferring. Pausing therefore cancels the parts that are not finished and resuming
  /// queues them again. A part restarts from its first byte; a single-URL upload restarts
  /// the whole file.
  func pause() {
    queue.async {
      guard self.state == .uploading else { return }
      self.state = .paused
      let running = self.activeTasks
      self.activeTasks.removeAll()
      for (index, task) in running {
        // Forget the task first so its "cancelled" completion is ignored.
        self.partIndexByTaskId.removeValue(forKey: task.taskIdentifier)
        self.inFlightBytes[index] = nil
        task.cancel()
        self.removeBodyFile(for: self.parts[index])
      }
      self.recomputeBytesUploaded()
      self.reportProgress(force: true)
    }
  }

  func resume() {
    queue.async {
      guard self.state == .paused else { return }
      self.state = .uploading
      self.backgroundActivity.begin()
      self.startPendingParts()
      self.releaseBackgroundActivityIfIdle()
    }
  }

  /// A consistent copy of the numbers `getUploadState` reports. Call from any thread except
  /// `queue` itself.
  func snapshot() -> (state: State, progress: Double, bytesUploaded: Int64, isPaused: Bool) {
    return queue.sync { (state, progress, bytesUploaded, isPaused) }
  }

  func cancel() {
    queue.async {
      if self.state == .idle {
        // Not started yet; start() sees this and settles without uploading.
        self.state = .cancelled
        return
      }
      guard self.state == .uploading || self.state == .paused else { return }
      self.finish(.cancelled, result: .success(UploadResult(uploadId: self.uploadId, success: false, etags: [])))
    }
  }

  // MARK: - Delegate entry points (called on `queue` by the URLSession delegate extension)

  func handleBytesSent(task: URLSessionTask, totalBytesSent: Int64) {
    guard state == .uploading, let index = partIndexByTaskId[task.taskIdentifier] else { return }
    inFlightBytes[index] = totalBytesSent
    recomputeBytesUploaded()
    reportProgress(force: false)
  }

  func handleCompletion(task: URLSessionTask, error: Error?) {
    guard let index = partIndexByTaskId.removeValue(forKey: task.taskIdentifier) else { return }
    // The app may have been woken from suspension just for this callback. Keep it alive until
    // the follow-up work (next part / retry timer) has been handed back to the daemon.
    backgroundActivity.begin()
    defer { releaseBackgroundActivityIfIdle() }

    activeTasks.removeValue(forKey: index)
    inFlightBytes[index] = nil
    removeBodyFile(for: parts[index])

    guard state == .uploading || state == .paused else { return }

    if let error = error, !isLockedDeviceCleanupError(error, response: task.response) {
      if isConnectivityError(error) {
        handleConnectivityLoss(index: index, error: error)
      } else {
        handlePartFailure(index: index, error: error, retryable: true)
      }
      return
    }
    guard let response = task.response as? HTTPURLResponse else {
      handlePartFailure(index: index, error: UploadError.badResponse(part: parts[index].partNumber), retryable: true)
      return
    }
    guard (200...299).contains(response.statusCode) else {
      let status = response.statusCode
      // 403 SignatureDoesNotMatch & co. are reported on the first attempt; only transient
      // statuses are retried.
      let retryable = status == 408 || status == 429 || status >= 500
      handlePartFailure(index: index, error: UploadError.httpStatus(part: parts[index].partNumber, statusCode: status), retryable: retryable)
      return
    }

    let etag = (response.value(forHTTPHeaderField: "ETag") ?? "")
      .trimmingCharacters(in: CharacterSet(charactersIn: "\" "))
    if etag.isEmpty && parts.count > 1 {
      let error = UploadError.missingETag(part: parts[index].partNumber)
      delegate?.uploadSession(self, didFailPart: index, error: error)
      finish(.failed, result: .failure(error))
      return
    }

    etags[index] = etag
    completedParts.insert(index)
    completedBytes += parts[index].size
    recomputeBytesUploaded()
    reportProgress(force: true)
    delegate?.uploadSession(self, didCompletePart: index)
    startPendingParts()
  }

  // MARK: - Scheduling

  private func startPendingParts() {
    guard state == .uploading else { return }
    while let index = nextPendingPartIndex(), canQueue(parts[index]) {
      startPart(at: index)
      guard state == .uploading else { return }
    }
    if activeTasks.isEmpty && completedParts.count == parts.count {
      finish(.completed, result: .success(UploadResult(uploadId: uploadId, success: true, etags: etags)))
    }
  }

  private func nextPendingPartIndex() -> Int? {
    return parts.indices.first { !completedParts.contains($0) && activeTasks[$0] == nil }
  }

  /// Always allows `maxParallel` parts; beyond that, stops once the queued part files reach
  /// `queuedBytesLimit` (single-URL uploads read the source file directly and copy nothing).
  private func canQueue(_ part: UploadPart) -> Bool {
    if activeTasks.count < maxParallel || parts.count == 1 { return true }
    let queuedBytes = activeTasks.keys.reduce(Int64(0)) { $0 + parts[$1].size }
    return queuedBytes + part.size <= UploadSession.queuedBytesLimit
  }

  /// Creates the part's task now. `delay` > 0 asks the daemon not to start it before then,
  /// which works while the app is suspended, unlike a timer in this process.
  private func startPart(at index: Int, delay: TimeInterval = 0) {
    let part = parts[index]
    do {
      let bodyURL = try bodyFileURL(for: part)
      var request = URLRequest(url: part.url)
      request.httpMethod = "PUT"
      request.setValue(contentType, forHTTPHeaderField: "Content-Type")

      let task = urlSession.uploadTask(with: request, fromFile: bodyURL)
      if delay > 0 {
        task.earliestBeginDate = Date().addingTimeInterval(delay)
      }
      activeTasks[index] = task
      partIndexByTaskId[task.taskIdentifier] = index
      inFlightBytes[index] = 0
      task.resume()
    } catch {
      // The source file cannot be read: nothing to retry.
      delegate?.uploadSession(self, didFailPart: index, error: error)
      finish(.failed, result: .failure(error))
    }
  }

  private func handlePartFailure(index: Int, error: Error, retryable: Bool) {
    let attempt = (attempts[index] ?? 0) + 1
    attempts[index] = attempt
    recomputeBytesUploaded()

    if retryable && attempt < UploadSession.maxAttemptsPerPart {
      let delay = pow(2.0, Double(attempt - 1)) // 1s, 2s
      print("⚠️ Part \(parts[index].partNumber) attempt \(attempt) failed (\(error.localizedDescription)); retrying in \(delay)s")
      retryPart(at: index, after: delay)
      return
    }

    delegate?.uploadSession(self, didFailPart: index, error: error)
    finish(.failed, result: .failure(UploadError.partFailed(part: parts[index].partNumber, attempts: attempt, underlying: error)))
  }

  /// The network went away mid-part. Not the server's fault, so no attempt is consumed; the
  /// part is simply re-queued. The background session itself waits for connectivity before
  /// the new task goes out, so the delay only spaces out radio flapping.
  private func handleConnectivityLoss(index: Int, error: Error) {
    let retries = (connectivityRetries[index] ?? 0) + 1
    connectivityRetries[index] = retries
    recomputeBytesUploaded()

    guard retries <= UploadSession.maxConnectivityRetriesPerPart else {
      delegate?.uploadSession(self, didFailPart: index, error: error)
      finish(.failed, result: .failure(UploadError.partFailed(part: parts[index].partNumber, attempts: attempts[index] ?? 0, underlying: error)))
      return
    }

    let delay = min(30.0, pow(2.0, Double(min(retries, 5)))) // 2, 4, 8, 16, 30, 30…
    print("📡 Part \(parts[index].partNumber) interrupted by network loss (\(error.localizedDescription)); re-queueing in \(delay)s")
    retryPart(at: index, after: delay)
  }

  /// `NSPOSIXErrorDomain Code=1 "Operation not permitted"` delivered together with a 2xx
  /// response. The PUT succeeded; what failed is nsurlsessiond cleaning up its own response
  /// temp file under `Library/Caches/com.apple.nsurlsessiond` because the device is locked
  /// and that file carries a data-protection class it can no longer open. Apple DTS says to
  /// treat the task as successful when the HTTP response is successful. Without this, every
  /// part that completes while the phone is locked is reported as failed and retried.
  private func isLockedDeviceCleanupError(_ error: Error, response: URLResponse?) -> Bool {
    let nsError = error as NSError
    guard nsError.domain == NSPOSIXErrorDomain, nsError.code == Int(EPERM) else { return false }
    guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else { return false }
    print("⚠️ Part finished with EPERM but HTTP \(http.statusCode); device is locked, treating as success")
    return true
  }

  private func isConnectivityError(_ error: Error) -> Bool {
    let nsError = error as NSError
    return nsError.domain == NSURLErrorDomain && UploadSession.connectivityErrorCodes.contains(nsError.code)
  }

  /// Hands the retry to the daemon right away with `earliestBeginDate`. A timer in this
  /// process would never fire once iOS suspends the app, and with no task of ours at the
  /// daemon nothing would wake us again.
  private func retryPart(at index: Int, after delay: TimeInterval) {
    guard state == .uploading else { return } // paused: resume() re-queues it
    startPart(at: index, delay: delay)
  }

  /// Once every pending part is at the daemon and no retry timer is outstanding, the app has
  /// nothing left to do in-process and can be suspended; iOS wakes it for the next callback.
  private func releaseBackgroundActivityIfIdle() {
    guard pendingRetries == 0 else { return }
    backgroundActivity.end()
  }

  /// Single exit point: settles the continuation exactly once, invalidates the session and
  /// removes temporary part files. Runs on `queue`.
  private func finish(_ terminalState: State, result: Result<UploadResult, Error>) {
    guard let continuation = continuation else { return }
    self.continuation = nil
    state = terminalState
    activeTasks.values.forEach { $0.cancel() }
    activeTasks.removeAll()
    partIndexByTaskId.removeAll()
    inFlightBytes.removeAll()
    urlSession.invalidateAndCancel()
    if parts.count > 1 {
      try? FileManager.default.removeItem(at: partsDirectory)
    }
    // If the app was woken via handleEventsForBackgroundURLSession, this settles the system's
    // completion handler. Invalidating above can pre-empt `urlSessionDidFinishEvents`, so do
    // it here as well (idempotent).
    NitroCloudUploaderBackgroundEvents.unregister(identifier: sessionIdentifier)
    NitroCloudUploaderBackgroundEvents.didFinishEvents(for: sessionIdentifier)
    pendingRetries = 0
    backgroundActivity.end()
    continuation.resume(with: result)
  }

  // MARK: - Progress

  private func recomputeBytesUploaded() {
    let inFlight = inFlightBytes.values.reduce(0, +)
    bytesUploaded = min(totalBytes, completedBytes + inFlight)
  }

  private func reportProgress(force: Bool) {
    let now = ProcessInfo.processInfo.systemUptime
    if !force && now - lastProgressEmitAt < UploadSession.progressEmitInterval { return }
    lastProgressEmitAt = now
    delegate?.uploadSession(self, didUpdateProgress: progress, bytesUploaded: bytesUploaded)
  }

  // MARK: - Part bodies

  /// Single-URL uploads PUT the source file itself; multipart parts are copied out first.
  ///
  /// Either way the body file is read by nsurlsessiond, a separate process, possibly after the
  /// user has locked the phone. A file protected `.complete` or `.completeUnlessOpen` (the
  /// default when the app has the Data Protection capability, or when the recorder sets it)
  /// is unreadable then: the daemon fails with `NSPOSIXErrorDomain 1` or an immediate
  /// "Cannot read file", and the part never leaves the device until the phone is unlocked.
  /// `.completeUntilFirstUserAuthentication` is what Apple DTS recommends for files that must
  /// be transferred in the background; it only needs the device to have been unlocked once
  /// since boot.
  private func bodyFileURL(for part: UploadPart) throws -> URL {
    if parts.count == 1 {
      Self.relaxDataProtection(at: sourceURL)
      return sourceURL
    }
    let fileManager = FileManager.default
    try fileManager.createDirectory(
      at: partsDirectory,
      withIntermediateDirectories: true,
      attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
    )
    let partURL = partsDirectory.appendingPathComponent("part-\(part.partNumber)", isDirectory: false)
    try copyRange(of: part, to: partURL)
    Self.relaxDataProtection(at: partURL)
    return partURL
  }

  /// Lowers `.complete` / `.completeUnlessOpen` to `.completeUntilFirstUserAuthentication` so
  /// the background daemon can read the file while the device is locked. Anything already at
  /// that level or `.none` is left alone. Best effort: a failure here is logged, not thrown —
  /// the upload may still succeed if the phone stays unlocked.
  static func relaxDataProtection(at url: URL) {
    let fileManager = FileManager.default
    do {
      let attributes = try fileManager.attributesOfItem(atPath: url.path)
      let current = attributes[.protectionKey] as? FileProtectionType
      guard current == .complete || current == .completeUnlessOpen else { return }
      try fileManager.setAttributes(
        [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
        ofItemAtPath: url.path
      )
      print("🔓 Relaxed data protection of \(url.lastPathComponent) from \(current!.rawValue) so the background session can read it while locked")
    } catch {
      print("⚠️ Could not adjust data protection of \(url.lastPathComponent): \(error.localizedDescription)")
    }
  }

  /// nsurlsessiond writes each task's response body to `Library/Caches/com.apple.nsurlsessiond`
  /// inside *our* container. If the app has the Data Protection capability, Caches inherits
  /// `.complete`, the daemon cannot touch that directory while the phone is locked, and even a
  /// successful PUT comes back as `NSPOSIXErrorDomain 1`. Pre-create the directory with a
  /// class the daemon can use. Idempotent; called once per upload.
  static func prepareDaemonCacheDirectory() {
    let fileManager = FileManager.default
    guard let caches = fileManager.urls(for: .cachesDirectory, in: .userDomainMask).first else { return }
    let daemonDir = caches.appendingPathComponent("com.apple.nsurlsessiond", isDirectory: true)
    do {
      if !fileManager.fileExists(atPath: daemonDir.path) {
        try fileManager.createDirectory(
          at: daemonDir,
          withIntermediateDirectories: true,
          attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
        )
      } else {
        relaxDataProtection(at: daemonDir)
      }
    } catch {
      print("⚠️ Could not prepare nsurlsessiond cache directory: \(error.localizedDescription)")
    }
  }

  private func removeBodyFile(for part: UploadPart) {
    guard parts.count > 1 else { return }
    let partURL = partsDirectory.appendingPathComponent("part-\(part.partNumber)", isDirectory: false)
    try? FileManager.default.removeItem(at: partURL)
  }

  /// Copies `part`'s byte range into `destination` using a fixed-size buffer.
  private func copyRange(of part: UploadPart, to destination: URL) throws {
    let fileManager = FileManager.default
    if fileManager.fileExists(atPath: destination.path) {
      try fileManager.removeItem(at: destination)
    }
    guard fileManager.createFile(atPath: destination.path, contents: nil) else {
      throw UploadError.tempFileCreationFailed(destination.path)
    }

    let reader = try FileHandle(forReadingFrom: sourceURL)
    defer { try? reader.close() }
    let writer = try FileHandle(forWritingTo: destination)
    defer { try? writer.close() }

    try reader.seek(toOffset: UInt64(part.offset))
    var remaining = part.size
    while remaining > 0 {
      let chunk = reader.readData(ofLength: Int(min(Int64(256 * 1024), remaining)))
      if chunk.isEmpty {
        try? fileManager.removeItem(at: destination)
        throw UploadError.unexpectedEndOfFile(offset: part.offset, expected: part.size, missing: remaining)
      }
      try writer.write(contentsOf: chunk)
      remaining -= Int64(chunk.count)
    }
  }
}
