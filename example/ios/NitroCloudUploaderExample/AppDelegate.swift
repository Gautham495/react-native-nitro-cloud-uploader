import UIKit
import ObjectiveC
import React
import React_RCTAppDelegate
import ReactAppDependencyProvider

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

    // Keep strong references. The window is created and React Native is started in
    // SceneDelegate: apps built with the iOS 27 SDK must use the UIScene life cycle.
    reactNativeDelegate = delegate
    reactNativeFactory = factory

    return true
  }

  // MARK: - Background URLSession events
  //
  // iOS calls this when a background URLSession created by the uploader has finished
  // delivering events while the app was suspended or terminated. If the session belongs to
  // the uploader, the library calls `completionHandler` once the session is drained;
  // otherwise it is called here so the system is never left waiting.
  func application(
    _ application: UIApplication,
    handleEventsForBackgroundURLSession identifier: String,
    completionHandler: @escaping () -> Void
  ) {
    if NitroCloudUploaderHook.handleEvents(
      forBackgroundURLSession: identifier,
      completionHandler: completionHandler
    ) {
      return
    }
    completionHandler()
  }
}

// MARK: - Scene

/// Named in Info.plist under UIApplicationSceneManifest as
/// `$(PRODUCT_MODULE_NAME).SceneDelegate`.
class SceneDelegate: UIResponder, UIWindowSceneDelegate {

  var window: UIWindow?

  func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard
      let windowScene = scene as? UIWindowScene,
      let appDelegate = UIApplication.shared.delegate as? AppDelegate,
      let factory = appDelegate.reactNativeFactory
    else { return }

    let window = UIWindow(windowScene: windowScene)
    self.window = window
    appDelegate.window = window

    factory.startReactNative(
      withModuleName: "NitroCloudUploaderExample",
      in: window,
      launchOptions: nil
    )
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

// MARK: - Uploader hook

/// Calls react-native-nitro-cloud-uploader's background-session handler without importing
/// its module (a Nitro pod's module exposes C++ headers the app target can't build).
enum NitroCloudUploaderHook {
  static func handleEvents(
    forBackgroundURLSession identifier: String,
    completionHandler: @escaping () -> Void
  ) -> Bool {
    guard let cls: AnyClass = NSClassFromString("NitroCloudUploaderBackgroundEvents") else {
      return false
    }
    let selector = NSSelectorFromString("handleEventsForBackgroundURLSession:completionHandler:")
    guard let method = class_getClassMethod(cls, selector) else {
      return false
    }

    // The block parameter must be marked @escaping. The library stores the handler and calls
    // it later, when the session's events are drained. Without @escaping, Swift passes a
    // non-escaping block and traps when Objective-C keeps it: "closure argument was escaped
    // in withoutActuallyEscaping block" / "passed as @noescape to Objective-C has escaped".
    typealias Handler = @convention(c) (
      AnyClass, Selector, NSString, @escaping @convention(block) () -> Void
    ) -> ObjCBool

    let handler = unsafeBitCast(method_getImplementation(method), to: Handler.self)
    let block: @convention(block) () -> Void = completionHandler
    return handler(cls, selector, identifier as NSString, block).boolValue
  }
}