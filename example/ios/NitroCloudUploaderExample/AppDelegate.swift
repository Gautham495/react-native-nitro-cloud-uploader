import UIKit
import React
import React_RCTAppDelegate
import ReactAppDependencyProvider
import NitroCloudUploader

@main
class AppDelegate: UIResponder, UIApplicationDelegate {

  var window: UIWindow?

  var reactNativeDelegate: ReactNativeDelegate?
  var reactNativeFactory: RCTReactNativeFactory?

  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {

    let delegate = ReactNativeDelegate()
    let factory = RCTReactNativeFactory(delegate: delegate)

    delegate.dependencyProvider = RCTAppDependencyProvider()

    // Keep strong references.
    reactNativeDelegate = delegate
    reactNativeFactory = factory

    return true
  }

  // MARK: - Background URLSession events
  //
  // iOS calls this when a background URLSession that we created has finished delivering
  // events while the app was suspended or terminated. The library's helper matches the
  // session identifier prefix it uses internally and invokes `completionHandler` once the
  // session has drained its events. Non-matching identifiers (another library's sessions)
  // fall through to the plain `completionHandler()` call so the system is never left waiting.
  //
  // Without this, iOS logs "Background URLSession completion handler not called" and
  // eventually stops waking the app for the library's sessions.
  func application(
    _ application: UIApplication,
    handleEventsForBackgroundURLSession identifier: String,
    completionHandler: @escaping () -> Void
  ) {
    if NitroCloudUploaderBackgroundEvents.handleEvents(
      forBackgroundURLSession: identifier,
      completionHandler: completionHandler
    ) {
      return
    }
    completionHandler()
  }
}

class ReactNativeDelegate: RCTDefaultReactNativeFactoryDelegate {

  override func sourceURL(for bridge: RCTBridge) -> URL? {
    return bundleURL()
  }

  override func bundleURL() -> URL? {
#if DEBUG
    return RCTBundleURLProvider.sharedSettings()
      .jsBundleURL(forBundleRoot: "index")
#else
    return Bundle.main.url(
      forResource: "main",
      withExtension: "jsbundle"
    )
#endif
  }
}