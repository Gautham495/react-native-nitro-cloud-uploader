import Foundation

extension UploadSession: URLSessionTaskDelegate {

  /// Fired by the system as the request body streams out. This is the byte-level progress
  /// signal; previously progress only moved when a whole part finished.
  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    didSendBodyData bytesSent: Int64,
    totalBytesSent: Int64,
    totalBytesExpectedToSend: Int64
  ) {
    queue.async {
      self.handleBytesSent(task: task, totalBytesSent: totalBytesSent)
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    queue.async {
      self.handleCompletion(task: task, error: error)
    }
  }

  /// The system has delivered every queued event for a background session after waking the
  /// app. Settles the completion handler the AppDelegate handed us (if any), otherwise a no-op.
  func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
    // The completion callbacks for this wake-up were queued onto `queue` before this
    // message arrived. Hand the completion handler back only after they have run, so the
    // follow-up tasks they create reach the daemon before iOS may suspend the app again.
    queue.async {
      NitroCloudUploaderBackgroundEvents.didFinishEvents(for: self.sessionIdentifier)
    }
  }

  /// The session is fully torn down (after `invalidateAndCancel`). Only now may a new
  /// background session reuse this identifier; until then the id stays reserved.
  func urlSession(_ session: URLSession, didBecomeInvalidWithError error: Error?) {
    queue.async {
      self.delegate?.uploadSessionDidInvalidate(self)
    }
  }
}
