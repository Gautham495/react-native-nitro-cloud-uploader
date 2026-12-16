<a href="https://gauthamvijay.com">
  <picture>
    <img alt="react-native-nitro-cloud-uploader" src="./docs/img/banner.png" />
  </picture>
</a>

# react-native-nitro-cloud-uploader

**React Native Nitro Module** for **reliable, resumable, background-friendly uploads** of large files (audio, video, images, PDFs) to **S3-compatible storage** — built for real production workloads.

---

> [!NOTE]
>
> - This library was originally created for my production app, where we needed to upload **long audio recordings** and large media files directly from the device — reliably, even when the app was in the background.
> - It works great with **multipart presigned URLs** for any S3-compatible object storage:
>   - **AWS S3** — the reference implementation
>   - **Cloudflare R2** — zero egress fees, drop-in S3 API
>   - **Backblaze B2** — cheapest cold storage with S3 compatibility
>   - **DigitalOcean Spaces** — S3-compatible, bundled with DO infra
>   - **Wasabi** — hot storage, no egress fees, S3 API
>   - **MinIO** — self-hosted S3 for on-prem or private cloud
>   - **Linode Object Storage / Akamai Cloud** — S3-compatible
>   - **Vultr Object Storage** — S3-compatible
>   - **Scaleway Object Storage** — S3-compatible, EU-based
>   - **Tigris** — globally distributed S3-compatible storage
>   - **Any custom S3-compatible endpoint** — works as long as the server issues presigned multipart URLs
>
> **What you get out of the box:**
>
> - True multipart uploads with configurable chunk size and parallelism
> - Byte-level progress events (not just per-chunk)
> - Pause, resume, and cancel — mid-upload, on any chunk
> - Background upload survival on both iOS (URLSession background sessions) and Android (foreground service with notification)
> - Automatic retry on chunk failure with network loss detection
> - ETag collection for the final `CompleteMultipartUpload` call
>
> **What this library does NOT do** (by design):
>
> - Generate presigned URLs — your server does that. This keeps AWS credentials off the device.
> - Handle non-S3 protocols — no Firebase Storage, no GCS native, no Azure Blob native. Those have their own SDKs and don't speak S3 multipart.
> - Single-request uploads over ~100MB — use multipart, that's the point.
>
> If you need mobile uploads of **huge files** to S3-compatible storage, this library gives you everything you need out of the box.

---

## 📦 Installation

```bash
npm install react-native-nitro-cloud-uploader react-native-nitro-modules
```

> [!IMPORTANT]
>
> - **iOS**: Fully tested and production-ready ✅
> - **Android**: Implementation complete with full feature parity ✅
>   - Background uploads via ForegroundService
>   - Progress notifications
>   - Network drop/restore handling
>   - Pause/Resume/Cancel controls
>   - Requires Android 7.0+ (API 24+)
> - Tested only for React Native 0.85.3 and above. PRs welcome for lower RN versions to make it work and stable for lower versions.
> - Supported OS versions: iOS 15.1+ (iOS 26 and 27 included) and Android 7.0 (API 24) through Android 16 (API 36).

### Upgrading to 3.0.0

```bash
npm install react-native-nitro-cloud-uploader@^3.0.0
cd ios && pod install
```

**No JavaScript API changes from the latest 2.x** (`startUpload(uploadId, filePath, uploadUrls, maxParallel?, showNotification?, contentType?)` and every event are the same). On Expo, run `npx expo prebuild --clean` after upgrading.

What changed:

- **Concurrent uploads on iOS.** 2.x ran one upload at a time on iOS; any second `startUpload` was rejected with `uploadAlreadyInProgress`. Now any number run at once, one per `uploadId` (see [Concurrent uploads](#concurrent-uploads)).
- **iOS: multipart uploads keep moving in the background.** Parts are handed to the system up front instead of from callbacks while the app is backgrounded, and retries are held by the system (`earliestBeginDate`) instead of a timer in the app.
- **iOS: pause is a real pause.** Unfinished parts are cancelled and re-queued on resume (each part restarts from its first byte).
- **iOS: an upload id is reusable only after its old background session is torn down**, and is refused while iOS is still delivering a previous run's transfers for it.
- **Android: no crash at the Android 15 `dataSync` time limit** (`onTimeout`), and starting/stopping the service goes through `ServiceCompat`.

---

## 🎥 Demo

<table>
  <tr>
    <th align="center">🍏 iOS Demo</th>
    <th align="center">🤖 Android Demo</th>
  </tr>
  <tr>
    <td align="center">
    <img src="./docs/videos/iOS.gif" width="300" alt="Demo GIF" />
    </td>
     <td align="center">
    <img src="./docs/videos/android.gif" width="300" alt="Demo GIF" />
    </td>
  </tr>
</table>

---

> [!NOTE]
>
> S3 multipart **PUT** uploads require a **minimum chunk size of 5 MB**, so this library defaults to splitting files into 5 MB parts to prevent upload issues.
>
> You must implement your own backend endpoint to generate the multipart presigned URLs. Once provided, the library automatically handles uploading each part and storing the returned **ETag** values for you.
> Demo showcases uploading to my Cloudflare R2 Bucket called test-bucket - which you can use to test your integration.
> The files will be automatically deleted after 3 days.

```tsx
const BASE_URL = 'https://api.gauthamvijay.com';
const CREATE_UPLOAD_URL = `${BASE_URL}/create-and-start-upload`;
const COMPLETE_UPLOAD_URL = `${BASE_URL}/complete-upload`;
const ABORT_UPLOAD_URL = `${BASE_URL}/abort-upload`;
const SINGLE_UPLOAD_URL = `${BASE_URL}/single-upload`;
```

---

## 🧠 Overview

| Feature                           | Implementation                                       |
| --------------------------------- | ---------------------------------------------------- |
| Large file uploads (audio/video)  | Native                                               |
| Multipart / presigned URL uploads | S3-compatible                                        |
| Cloudflare R2                     | Tested                                               |
| Backblaze B2                      | Tested                                               |
| S3-compatible storage             | Standard API                                         |
| Background uploads                | URLSession.background / ForegroundService            |
| Pause/Resume                      | Unfinished parts cancelled and re-queued             |
| Cancel                            | Job cancellation                                     |
| Network monitoring                | Events; Android auto-waits, iOS defers to URLSession |
| Progress tracking                 | Real-time events (byte-level)                        |
| Progress notifications            | Android foreground-service notification              |
| Parallel chunk uploads            | Configurable (default: 3)                            |
| Concurrent uploads                | Any number, one per `uploadId`                       |
| ETag collection                   | Automatic                                            |

---

## 📈 Progress

`upload-progress` fires while bytes leave the device, not only when a chunk finishes:

- **iOS** — `URLSessionTaskDelegate.didSendBodyData`
- **Android** — a streaming OkHttp request body that counts each 64 KB buffer as it is written

`bytesUploaded` = bytes of acknowledged chunks + bytes sent so far for in-flight chunks. Emits are throttled to ~20 Hz (50 ms) and always fire on chunk completion. A single-URL upload (one presigned/unsigned PUT) reports the same smooth progress as a multipart one. `getUploadState()` reflects the same numbers.

Chunks: exactly one per URL. One URL uploads the whole file in one PUT. Several URLs use `partSize = max(ceil(fileSize / urls), 5 MiB)` — S3-compatible services reject non-final parts below 5 MiB — so the file must be larger than `(urls − 1) × 5 MiB`, otherwise `startUpload` rejects with a clear message.

Retries: 3 attempts per chunk with 1 s / 2 s backoff for network errors, 408/429/5xx. Other 4xx (e.g. `403 SignatureDoesNotMatch`) fail immediately. `chunk-failed` is emitted only when a chunk is given up on.

### Content-Type

Every PUT sends `contentType`, which defaults to `application/octet-stream`. Most presigners sign the Content-Type into the URL: AWS SDK v3 does whenever you set `ContentType` on the `PutObjectCommand`, and `aws4fetch` does when you pass it in `headers`. If yours does, pass the **exact** value it signed — `image/jpeg`, not `jpg`; `audio/aac`, not `aac`. A mismatch is answered with `403 SignatureDoesNotMatch` on every upload, and if your code catches upload errors and carries on, nothing reaches the screen. The safest pattern is to derive the type once from the file extension, with the same function on the server and the client.

### Concurrent uploads

Any number of uploads can run at the same time, each under its own `uploadId`. On iOS each one gets its own background `URLSession`; on Android each one is its own job under the shared foreground service and wake lock.

The one thing refused is starting an `uploadId` that is still running: `startUpload` rejects with `uploadAlreadyInProgress(<id>)` on iOS and `Upload already in progress: <id>` on Android, and the running upload is left alone. On iOS this is not a choice — two background sessions with one identifier is undefined behaviour. Give every upload its own id, or `await` the previous one (or `cancelUpload` it) before reusing an id.

On iOS an id is only free again once the old background session has been torn down, which happens a moment after the upload's promise settles or `cancelUpload` returns. Retrying with the same id immediately after a failure or cancel can still be rejected; a fresh id per attempt (`${recordingId}-${attempt}`) avoids the question entirely.

Apple's engineers put the comfortable number of background sessions at "less than 10". Keep concurrent uploads in single digits.

> [!NOTE]
>
> Before 3.0.0, iOS ran one upload at a time: any second `startUpload`, whatever its id, was rejected with `uploadAlreadyInProgress` naming the upload already running. Upgrade to 3.0.0 or later if you start uploads from more than one place.

This library is built for large files that must survive your app being suspended. For small, latency-sensitive requests made while your app is running anyway — live HLS segments while recording, a manifest rewritten every few seconds, thumbnails — a plain in-process request (`fetch`, `react-native-blob-util`) is the better tool: iOS schedules background-session transfers at its own discretion, and a few-KB file gains nothing from surviving suspension.

---

## ⚙️ Basic Usage

```tsx
import { CloudUploader } from 'react-native-nitro-cloud-uploader';

const createResponse = await fetch(CREATE_UPLOAD_URL, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    uploadId: newUploadId,
    fileSize,
    chunkSize: 5 * 1024 * 1024, // ≥5 MiB, matches the native minimum
  }),
});

// Listeners receive events for every upload; filter by e.uploadId when more than one runs.
CloudUploader.addListener('upload-progress', (e) => {
  console.log(
    `${(e.progress! * 100).toFixed(1)}% — ${e.bytesUploaded}/${
      e.totalBytes
    } bytes`
  );
});

// startUpload(uploadId, filePath, uploadUrls, maxParallel = 3, showNotification = true, contentType = "application/octet-stream")
const result = await CloudUploader.startUpload(
  newUploadId,
  filePath,
  uploadUrls,
  3,
  true
);
// result.etags is in part order — pass it to your complete-upload endpoint.
// Single URL: pass [presignedUrl]; the ETag is optional there.

// Optional 6th argument: the Content-Type header sent on every PUT.
// If your backend signs a Content-Type into the presigned URL, pass the same value,
// otherwise S3/R2 answers 403 SignatureDoesNotMatch.
await CloudUploader.startUpload(
  id,
  filePath,
  [presignedUrl],
  1,
  false,
  'audio/aac'
);
```

`removeListener(eventType)` removes **every** listener for that event type, including ones other parts of your app added for other uploads. Register one listener per event type at app start and route events by `uploadId`, rather than adding and removing a listener around each upload.

---

## 🧩 Supported Platforms

| Platform             | Status             |
| -------------------- | ------------------ |
| **iOS**              | ✅ Fully Supported |
| **Android**          | ✅ Fully Supported |
| **iOS Simulator**    | ✅ Works           |
| **Android Emulator** | ✅ Works           |

### iOS Requirements

Uploads run in a background `URLSession`, so the bytes keep moving after the app is backgrounded or suspended. When a session finishes while the app is not running, iOS wakes the app and calls `handleEventsForBackgroundURLSession` on your AppDelegate. You have to forward that call to the library.

**Do not `import NitroCloudUploader` in your app.** A Nitro module exposes C++ headers, and an app target that imports it fails to build (`Could not build Objective-C module 'NitroCloudUploader'`, `'BorrowingReference.hpp' file not found`). The hook below reaches the library through the Objective-C runtime instead, so it needs no import and no Podfile change.

Add both pieces to `AppDelegate.swift`.

**1. The helper** (paste at the bottom of the file, and add `import ObjectiveC` at the top):

```swift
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
```

**2. The AppDelegate method.**

Bare React Native:

```swift
func application(
  _ application: UIApplication,
  handleEventsForBackgroundURLSession identifier: String,
  completionHandler: @escaping () -> Void
) {
  if NitroCloudUploaderHook.handleEvents(
    forBackgroundURLSession: identifier,
    completionHandler: completionHandler
  ) {
    return // ours: the library calls completionHandler once the session is drained
  }
  completionHandler() // not ours
}
```

Expo (`ExpoAppDelegate` subclass):

```swift
public override func application(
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
  super.application(
    application,
    handleEventsForBackgroundURLSession: identifier,
    completionHandler: completionHandler
  )
}
```

Without the hook, iOS logs `Background URLSession completion handler not called` and can stop waking the app for the library's sessions, so uploads only complete while the app is in the foreground.

Notes:

- No `UIBackgroundModes` entry is needed for the upload itself.
- **Start uploads while the app is in the foreground.** A task created while the app is in the background is treated as discretionary and waits behind a delay that doubles each time the app is woken. The library therefore hands every part to the system up front (up to 1 GiB of part files at once; the rest follow as parts finish), and `maxParallel` limits how many run at the same time. While a multipart upload runs, its queued parts take up to that much space in the app's temporary directory.
- **Retries are held by the system, not by a timer in your app.** A failed part is re-created at once with a start delay (`earliestBeginDate`), so it still goes out if iOS suspends the app in between.
- **Pause cancels the parts that are in flight and resume queues them again.** Apple's engineers advise against `suspend()` as a user-level pause, because a suspended background task can keep transferring. A part restarts from its first byte; a single-URL upload restarts the whole file.
- A background session is scheduled by the system. It is the right tool for large files that must survive suspension, not for small latency-critical requests; send those with a normal request while your app is running.
- On network loss the library emits `network-lost` / `network-restored` and leaves the tasks alone; the background session waits for connectivity itself. Connectivity errors do not consume retry attempts.
- Files are read by a system process, possibly while the device is locked. The library lowers `NSFileProtectionComplete` / `CompleteUnlessOpen` on the file it uploads to `CompleteUntilFirstUserAuthentication` so it stays readable.
- If the app is terminated mid-upload, the system finishes the in-flight parts but the JS promise is gone. On next launch, check your backend (list uploaded parts or `HEAD` the object) before assuming the upload failed. If the **user** force-quits the app from the app switcher, iOS cancels the session's transfers instead.

### Android Requirements

**Minimum SDK**: API 24 (Android 7.0). Tested through API 36 (Android 16).

**Declared by the library and merged automatically.** This is the library's own `android/src/main/AndroidManifest.xml`; you do not copy it into your app:

```xml
<manifest xmlns:android="http://schemas.android.com/apk/res/android">

    <!-- Required for network uploads -->
    <uses-permission android:name="android.permission.INTERNET" />

    <!-- Required for network monitoring (network-lost / network-restored events) -->
    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />

    <!-- Required for upload progress notifications (Android 13+) -->
    <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />

    <!-- Required for background uploads -->
    <uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
    <uses-permission android:name="android.permission.FOREGROUND_SERVICE_DATA_SYNC" />

    <!-- Keep CPU awake during uploads -->
    <uses-permission android:name="android.permission.WAKE_LOCK" />

    <application>
        <!-- ContentProvider for automatic context initialization -->
        <provider
            android:name="com.margelo.nitro.nitroclouduploader.ContextProvider"
            android:authorities="${applicationId}.nitroclouduploader.contextprovider"
            android:exported="false"
            android:initOrder="100" />

        <!-- Foreground service for background uploads -->
        <service
            android:name="com.margelo.nitro.nitroclouduploader.UploadForegroundService"
            android:enabled="true"
            android:exported="false"
            android:foregroundServiceType="dataSync" />
    </application>

</manifest>
```

**What the permissions are for:**

- `INTERNET` - Network uploads
- `ACCESS_NETWORK_STATE` - Network monitoring
- `POST_NOTIFICATIONS` - Progress notifications (Android 13+)
- `FOREGROUND_SERVICE` - Background uploads
- `FOREGROUND_SERVICE_DATA_SYNC` - Data sync service type
- `WAKE_LOCK` - Keep CPU awake during uploads

**Runtime Permission for Android 13+**:

For devices running Android 13+ (API 33+), you must request the `POST_NOTIFICATIONS` permission at runtime to show upload progress notifications:

```tsx
import { PermissionsAndroid, Platform } from 'react-native';

// Request notification permission before starting uploads
if (Platform.OS === 'android' && Platform.Version >= 33) {
  const granted = await PermissionsAndroid.request(
    PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS
  );

  if (granted === PermissionsAndroid.RESULTS.GRANTED) {
    console.log('Notification permission granted');
  } else {
    console.log(
      'Notification permission denied - uploads will work without notifications'
    );
  }
}
```

> **Note**: The library will gracefully skip notifications if permission is denied. Uploads will continue to work normally.

**Foreground service limits:**

- The progress notification comes from a `dataSync` foreground service. Android 12+ refuses to start one while the app is in the background, and a running foreground service of your own (a recorder's microphone service, say) is **not** an exemption. The upload then continues without the notification, on a wake lock, and can stall once the device enters Doze. Start uploads while the app is visible.
- On Android 15+, `dataSync` services get 6 hours per 24 hours, shared across the app. When that runs out the library leaves the foreground cleanly (instead of the crash Android imposes on services that don't) and the upload continues as background work. The app coming back to the foreground resets the budget.
- Because the library declares `FOREGROUND_SERVICE_DATA_SYNC`, Google Play asks your app for a foreground-service declaration. If you always pass `showNotification: false`, you can remove the permission and the service with `tools:node="remove"` in your app manifest.
- Google Play counts manual wake locks held for more than 2 hours a day against its battery metric. Uploads that long are rare, but worth knowing about.

---

## 🤝 Contributing

Contributions are welcome!

- [Development Workflow](CONTRIBUTING.md#development-workflow)
- [Sending a Pull Request](CONTRIBUTING.md#sending-a-pull-request)
- [Code of Conduct](CODE_OF_CONDUCT.md)

---

## 🪪 License

MIT © [**Gautham Vijayan**](https://gauthamvijay.com)

---

Made with ❤️ and [**Nitro Modules**](https://nitro.margelo.com)
