import Foundation
import NitroModules
import Network

/// Resumable, background-friendly uploads to presigned (or unsigned) URLs.
///
/// One part per URL: a single URL is a plain PUT of the whole file, several URLs are an
/// S3-style multipart upload. Progress is reported as the body streams out (throttled to
/// ~20 Hz), not per finished part.
///
/// Any number of uploads can run at once, one per `uploadId`. Each upload owns its own
/// background `URLSession` (identifier `NitroCloudUploader.<uploadId>`), so they share no
/// state. The only thing refused is a second upload with an `uploadId` that is still
/// running: two background sessions with one identifier is undefined behaviour in
/// `URLSession`, and the events for both would land on one delegate.
final class NitroCloudUploader: HybridNitroCloudUploaderSpec {

  private static let defaultContentType = "application/octet-stream"
  private static let defaultParallel = 3

  private let networkMonitor = NWPathMonitor()
  private let listenerLock = NSLock()
  private var listeners: [String: [(UploadProgressEvent) -> Void]] = [:]
  /// Running uploads by id. Read and written only under `uploadsLock`: `startUpload` and
  /// the other calls run on arbitrary threads via `Promise.async`.
  private let uploadsLock = NSLock()
  private var uploads: [String: UploadSession] = [:]
  /// Who holds each id. An id is claimed before its `UploadSession` exists (creating one
  /// already opens the background `URLSession` with the id's identifier), and stays claimed
  /// after the upload ends until that session reports `didBecomeInvalidWithError`; Apple
  /// gives no guarantee that an identifier can be reused before then.
  private var reservations: [String: AnyObject] = [:]
  private let networkLock = NSLock()
  private var _isNetworkAvailable = true
  private var isNetworkAvailable: Bool {
    get { networkLock.lock(); defer { networkLock.unlock() }; return _isNetworkAvailable }
    set { networkLock.lock(); _isNetworkAvailable = newValue; networkLock.unlock() }
  }

  /// Stand-in owner of an id between `reserve` and `attach`.
  private final class Placeholder {}
  /// If invalidation is somehow never reported, give the id back after this long.
  private static let reservationFallbackSeconds: TimeInterval = 10

  override init() {
    super.init()
    startNetworkMonitoring()
  }

  deinit {
    networkMonitor.cancel()
    uploadsLock.lock()
    let running = Array(uploads.values)
    uploads.removeAll()
    uploadsLock.unlock()
    running.forEach { $0.cancel() }
  }

  // MARK: - Public API

  func startUpload(
    uploadId: String,
    filePath: String,
    uploadUrls: [String],
    maxParallel: Double?,
    showNotification: Bool?,
    contentType: String?
  ) throws -> Promise<UploadResult> {
    // showNotification is Android-only (foreground service). iOS uses URLSession.background.
    return Promise.async {
      guard !uploadId.isEmpty else { throw UploadError.emptyUploadId }

      // Claim the id first, in one critical section, so two calls with the same id racing
      // each other cannot both get through.
      let placeholder = try self.reserve(uploadId)
      var attached: UploadSession?
      defer { self.release(uploadId, placeholder: placeholder, session: attached) }

      let file = try UploadFileResolver.resolve(filePath)
      let parts = try UploadPartPlan.make(fileSize: file.size, uploadUrls: uploadUrls)
      let requestedParallel = maxParallel.flatMap { $0.isFinite ? Int($0) : nil } ?? Self.defaultParallel
      let parallel = max(1, min(10, requestedParallel))
      let trimmedContentType = contentType?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let resolvedContentType = trimmedContentType.isEmpty ? Self.defaultContentType : trimmedContentType

      let session = UploadSession(
        uploadId: uploadId,
        file: file,
        parts: parts,
        maxParallel: parallel,
        contentType: resolvedContentType,
        delegate: self
      )
      self.attach(session)
      attached = session

      print("🚀 Starting upload \(uploadId): \(file.size) bytes, \(parts.count) part(s), parallel=\(parallel), contentType=\(resolvedContentType)")
      self.emit(UploadProgressEvent(
        type: "upload-started",
        uploadId: uploadId,
        progress: 0,
        bytesUploaded: 0,
        totalBytes: Double(file.size),
        chunkIndex: nil,
        errorMessage: nil
      ))

      do {
        let result = try await session.start()
        if result.success {
          print("✅ Upload \(uploadId) complete (\(parts.count) part(s))")
          self.emit(UploadProgressEvent(
            type: "upload-completed",
            uploadId: uploadId,
            progress: 1,
            bytesUploaded: Double(file.size),
            totalBytes: Double(file.size),
            chunkIndex: nil,
            errorMessage: nil
          ))
        }
        // success == false only after cancelUpload(), which already emitted "upload-cancelled".
        return result
      } catch {
        print("❌ Upload \(uploadId) failed: \(error.localizedDescription)")
        self.emit(UploadProgressEvent(
          type: "upload-failed",
          uploadId: uploadId,
          progress: nil,
          bytesUploaded: nil,
          totalBytes: Double(file.size),
          chunkIndex: nil,
          errorMessage: error.localizedDescription
        ))
        throw error
      }
    }
  }

  func pauseUpload(uploadId: String) throws -> Promise<Void> {
    return Promise.async {
      let session = try self.activeSession(for: uploadId)
      session.pause()
      self.emit(self.event("upload-paused", uploadId: uploadId))
    }
  }

  func resumeUpload(uploadId: String) throws -> Promise<Void> {
    return Promise.async {
      let session = try self.activeSession(for: uploadId)
      session.resume()
      self.emit(self.event("upload-resumed", uploadId: uploadId))
    }
  }

  func cancelUpload(uploadId: String) throws -> Promise<Void> {
    return Promise.async {
      self.uploadsLock.lock()
      let session = self.uploads.removeValue(forKey: uploadId)
      self.uploadsLock.unlock()
      guard let session = session else { return }
      print("🛑 Cancelling upload \(uploadId)")
      session.cancel()
      self.emit(self.event("upload-cancelled", uploadId: uploadId))
    }
  }

  func getUploadState(uploadId: String) throws -> Promise<UploadState> {
    return Promise.async {
      let session = try self.activeSession(for: uploadId)
      let snapshot = session.snapshot()
      return UploadState(
        uploadId: uploadId,
        state: snapshot.state.rawValue,
        progress: snapshot.progress,
        bytesUploaded: Double(snapshot.bytesUploaded),
        totalBytes: Double(session.totalBytes),
        isPaused: snapshot.isPaused,
        isNetworkAvailable: self.isNetworkAvailable
      )
    }
  }

  func addListener(eventType: String, callback: @escaping (UploadProgressEvent) -> Void) throws {
    listenerLock.lock()
    defer { listenerLock.unlock() }
    listeners[eventType, default: []].append(callback)
  }

  func removeListener(eventType: String) throws {
    listenerLock.lock()
    defer { listenerLock.unlock() }
    listeners[eventType] = nil
  }

  // MARK: - Events

  /// Snapshots the listeners under the lock, then calls them on the main queue.
  func emit(_ event: UploadProgressEvent) {
    listenerLock.lock()
    let targets = (listeners[event.type] ?? []) + (listeners["all"] ?? [])
    listenerLock.unlock()
    guard !targets.isEmpty else { return }
    DispatchQueue.main.async {
      targets.forEach { $0(event) }
    }
  }

  func event(_ type: String, uploadId: String) -> UploadProgressEvent {
    return UploadProgressEvent(
      type: type,
      uploadId: uploadId,
      progress: nil,
      bytesUploaded: nil,
      totalBytes: nil,
      chunkIndex: nil,
      errorMessage: nil
    )
  }

  // MARK: - Helpers

  private func activeSession(for uploadId: String) throws -> UploadSession {
    uploadsLock.lock()
    defer { uploadsLock.unlock() }
    guard let session = uploads[uploadId] else {
      throw UploadError.noActiveUpload(uploadId)
    }
    return session
  }

  private func reserve(_ uploadId: String) throws -> Placeholder {
    uploadsLock.lock()
    defer { uploadsLock.unlock() }
    if reservations[uploadId] != nil || uploads[uploadId] != nil
      || NitroCloudUploaderBackgroundEvents.isDraining(identifier: NitroCloudUploaderBackgroundEvents.identifierPrefix + uploadId) {
      // The last case: iOS relaunched the app for this id's transfers from a previous
      // run, and they are still being delivered.
      throw UploadError.uploadAlreadyInProgress(uploadId)
    }
    let placeholder = Placeholder()
    reservations[uploadId] = placeholder
    return placeholder
  }

  private func attach(_ session: UploadSession) {
    uploadsLock.lock()
    defer { uploadsLock.unlock() }
    uploads[session.uploadId] = session
    reservations[session.uploadId] = session
  }

  /// Runs when a `startUpload` ends, however it ends. The upload stops being "running"
  /// (cancelUpload may already have removed it). The id itself is freed here only if no
  /// session was ever created; otherwise it waits for that session's invalidation.
  private func release(_ uploadId: String, placeholder: Placeholder, session: UploadSession?) {
    uploadsLock.lock()
    if let session = session {
      if uploads[uploadId] === session {
        uploads.removeValue(forKey: uploadId)
      }
    } else if reservations[uploadId] === placeholder {
      reservations.removeValue(forKey: uploadId)
    }
    uploadsLock.unlock()

    if let session = session {
      DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + Self.reservationFallbackSeconds) { [weak self] in
        self?.releaseReservation(for: session)
      }
    }
  }

  /// Frees the id if `session` still holds it. Called on invalidation, and by the fallback.
  func releaseReservation(for session: UploadSession) {
    uploadsLock.lock()
    defer { uploadsLock.unlock() }
    if reservations[session.uploadId] === session {
      reservations.removeValue(forKey: session.uploadId)
    }
  }

  private func runningUploadIds() -> [String] {
    uploadsLock.lock()
    defer { uploadsLock.unlock() }
    return Array(uploads.keys)
  }

  // MARK: - Network monitoring

  /// Reports connectivity to JS (`network-lost` / `network-restored`, `UploadState.isNetworkAvailable`).
  ///
  /// It deliberately does NOT pause the upload any more. The tasks live in a background
  /// `URLSession`, which already waits for connectivity on its own. Suspending them from here
  /// was the background killer: with the app backgrounded (and especially locked), iOS flaps
  /// the path (Wi-Fi ↔ cellular, radio sleep) → we suspended every task → the app got
  /// suspended before the "restored" callback could run → nothing ever resumed the tasks and
  /// nothing woke the app, because a suspended task gives the daemon no reason to. Result:
  /// uploads that only ever finished while the app was in the foreground.
  private func startNetworkMonitoring() {
    networkMonitor.pathUpdateHandler = { [weak self] path in
      guard let self = self else { return }
      let wasAvailable = self.isNetworkAvailable
      let isAvailable = path.status == .satisfied
      self.isNetworkAvailable = isAvailable

      if wasAvailable && !isAvailable {
        print("📡 Network lost")
        for uploadId in self.runningUploadIds() {
          self.emit(self.event("network-lost", uploadId: uploadId))
        }
      } else if !wasAvailable && isAvailable {
        print("📡 Network restored")
        for uploadId in self.runningUploadIds() {
          self.emit(self.event("network-restored", uploadId: uploadId))
        }
      }
    }
    networkMonitor.start(queue: DispatchQueue.global(qos: .utility))
  }
}
