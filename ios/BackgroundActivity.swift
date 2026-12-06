import Foundation
#if canImport(UIKit)
import UIKit
#endif

/// A `UIApplication` background-task assertion that is held only while the uploader has
/// in-process work pending (a retry timer, copying the next part out of the source file,
/// handing a new task to the daemon).
///
/// `URLSession.background` moves bytes out of process, but everything *around* it —
/// scheduling the next part after one completes, the 1 s / 2 s retry backoff — runs in our
/// process. Without an assertion, iOS suspends the app right after the delegate callback
/// returns; a `DispatchQueue.asyncAfter` never fires in a suspended process, and nothing
/// wakes us again because the daemon has no task of ours left. The upload then sits
/// "uploading" forever and looks like a failure. Holding the assertion across that window
/// is what lets the daemon receive the next task.
///
/// `begin()` is idempotent; `end()` releases if held. Safe to call from any queue.
final class BackgroundActivity {
  private let name: String
  private let lock = NSLock()
  #if canImport(UIKit)
  private var taskIdentifier: UIBackgroundTaskIdentifier = .invalid
  #endif

  init(name: String) {
    self.name = name
  }

  deinit {
    end()
  }

  func begin() {
    #if canImport(UIKit)
    guard let application = Self.application else { return }
    lock.lock()
    defer { lock.unlock() }
    guard taskIdentifier == .invalid else { return }
    taskIdentifier = application.beginBackgroundTask(withName: name) { [weak self] in
      // The system ran out of patience (~30 s). Let go; the daemon keeps uploading, and the
      // next delegate callback re-acquires.
      self?.end()
    }
    #endif
  }

  func end() {
    #if canImport(UIKit)
    guard let application = Self.application else { return }
    lock.lock()
    let identifier = taskIdentifier
    taskIdentifier = .invalid
    lock.unlock()
    guard identifier != .invalid else { return }
    application.endBackgroundTask(identifier)
    #endif
  }

  #if canImport(UIKit)
  /// `UIApplication.shared` does not exist in app extensions; resolve it dynamically so the
  /// pod still links there (uploads just run without an assertion).
  private static let application: UIApplication? = {
    guard !Bundle.main.bundlePath.hasSuffix(".appex") else { return nil }
    let selector = NSSelectorFromString("sharedApplication")
    guard UIApplication.responds(to: selector) else { return nil }
    return UIApplication.perform(selector)?.takeUnretainedValue() as? UIApplication
  }()
  #endif
}
