import Foundation

/// Bridges `application(_:handleEventsForBackgroundURLSession:completionHandler:)` to the
/// upload sessions.
///
/// When a background `URLSession` finishes work while the app is suspended or was terminated,
/// iOS resumes/relaunches the app and calls that AppDelegate method. The app must hand the
/// completion handler to us, and we call it once the session has delivered its pending
/// delegate messages (`urlSessionDidFinishEvents`). Skipping this makes iOS log
/// "Background URLSession completion handler not called" and, after a few offences, stop
/// waking the app for our sessions at all — at which point uploads "work in the foreground
/// but not in the background".
///
/// The app must NOT `import NitroCloudUploader`: a Nitro pod's module exposes C++ headers, and
/// an app target that imports it has to build all of them (and fails). The class and its
/// selector are fixed Objective-C names instead, so the AppDelegate looks them up at runtime.
/// See the README for the AppDelegate snippet.
@objc(NitroCloudUploaderBackgroundEvents)
public final class NitroCloudUploaderBackgroundEvents: NSObject {

  /// Every session this library creates is named `"\(identifierPrefix)\(uploadId)"`.
  @objc public static let identifierPrefix = "NitroCloudUploader."

  private static let lock = NSLock()
  private static var completionHandlers: [String: () -> Void] = [:]
  private static var liveIdentifiers: Set<String> = []
  private static var drainSessions: [String: URLSession] = [:]

  /// `true` if the identifier belongs to this library.
  @objc public static func owns(identifier: String) -> Bool {
    return identifier.hasPrefix(identifierPrefix)
  }

  /// Call from `application(_:handleEventsForBackgroundURLSession:completionHandler:)`.
  /// Returns `false` (and does nothing) for identifiers that are not ours, so the app can
  /// route them to other libraries.
  @objc(handleEventsForBackgroundURLSession:completionHandler:)
  @discardableResult
  public static func handleEvents(
    forBackgroundURLSession identifier: String,
    completionHandler: @escaping () -> Void
  ) -> Bool {
    guard owns(identifier: identifier) else { return false }

    lock.lock()
    completionHandlers[identifier] = completionHandler
    let isLive = liveIdentifiers.contains(identifier)
    let isDraining = drainSessions[identifier] != nil
    lock.unlock()

    if !isLive && !isDraining {
      startDraining(identifier)
    }
    return true
  }

  // MARK: - Library-internal

  /// `true` while a session re-attached for a relaunch (`startDraining`) still holds this
  /// identifier. A new upload must not open a second session with the same identifier.
  static func isDraining(identifier: String) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return drainSessions[identifier] != nil
  }

  static func register(identifier: String) {
    lock.lock()
    liveIdentifiers.insert(identifier)
    lock.unlock()
  }

  static func unregister(identifier: String) {
    lock.lock()
    liveIdentifiers.remove(identifier)
    lock.unlock()
  }

  /// Called by the session delegate (`urlSessionDidFinishEvents`) and defensively by
  /// `UploadSession.finish`, since invalidating the session can pre-empt that callback.
  /// Idempotent: the handler is called at most once.
  static func didFinishEvents(for identifier: String) {
    lock.lock()
    let handler = completionHandlers.removeValue(forKey: identifier)
    let drain = drainSessions.removeValue(forKey: identifier)
    lock.unlock()

    drain?.invalidateAndCancel()
    guard let handler = handler else { return }
    DispatchQueue.main.async { handler() }
  }

  /// The app was relaunched after being terminated mid-upload. The `UploadSession` that owned
  /// this identifier — and the JS promise waiting on it — are gone. Re-attach a session with
  /// the same identifier so the daemon can deliver its pending events and we can call the
  /// completion handler. The upload itself cannot be resumed into JS from here; whatever
  /// parts the daemon finished are on the server, so the app should reconcile on next launch
  /// (list uploaded parts / HEAD the object) rather than assume the upload failed.
  private static func startDraining(_ identifier: String) {
    let config = URLSessionConfiguration.background(withIdentifier: identifier)
    config.sessionSendsLaunchEvents = true
    let session = URLSession(configuration: config, delegate: DrainDelegate.shared, delegateQueue: nil)
    lock.lock()
    drainSessions[identifier] = session
    lock.unlock()
  }
}

/// Delegate for orphaned sessions: ignores task results, only signals "events delivered".
private final class DrainDelegate: NSObject, URLSessionDelegate, URLSessionTaskDelegate {
  static let shared = DrainDelegate()

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    if let error = error {
      print("⚠️ NitroCloudUploader: orphaned background task finished with error: \(error.localizedDescription)")
    }
  }

  func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
    guard let identifier = session.configuration.identifier else { return }
    NitroCloudUploaderBackgroundEvents.didFinishEvents(for: identifier)
  }
}
