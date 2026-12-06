import { useEffect, useRef, useState } from 'react';
import {
  Alert,
  Linking,
  PermissionsAndroid,
  Platform,
  ScrollView,
  Share,
  StatusBar,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';

import { pick } from '@react-native-documents/picker';

import RNFS from 'react-native-fs';

import { CloudUploader } from 'react-native-nitro-cloud-uploader';

import type { UploadProgressEvent } from 'react-native-nitro-cloud-uploader';

import { Anvil } from 'react-native-nitro-audio-anvil';

import type {
  AnvilListenerSubscription,
  AnvilRecorder,
  RecordingSegment,
} from 'react-native-nitro-audio-anvil';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

// 30 MB Audio File - https://cdn.gauthamvijay.com/30.mp3
// 70 MB Audio File - https://cdn.gauthamvijay.com/70.mp3

const BASE_URL = 'https://api.gauthamvijay.com/r2-uploader';

const CREATE_UPLOAD_URL = `${BASE_URL}/create-and-start-upload`;
const COMPLETE_UPLOAD_URL = `${BASE_URL}/complete-upload`;
const ABORT_UPLOAD_URL = `${BASE_URL}/abort-upload`;
const SINGLE_UPLOAD_URL = `${BASE_URL}/single-upload`;
const HLS_PUT_URLS_URL = `${BASE_URL}/hls-put-urls`;
const HLS_PUT_URL_URL = `${BASE_URL}/hls-put-url`;

const MAX_LOG_LINES = 60;

// Live mode: presigned URLs are minted ahead of the segments that need them.
const MANIFEST = 'manifest.m3u8';
const PRESIGN_BATCH = 24;
const PRESIGN_LOW_WATER = 8;

// Live mode records with react-native-nitro-audio-anvil into this folder.
const RECORDINGS_DIR = `${RNFS.DocumentDirectoryPath}/anvil-recordings`;
const SEGMENT_EXT = 'aac';

// Any HLS player works. The hls.js demo page takes the manifest in its `src` parameter.
const WEB_PLAYER_URL = 'https://hlsjs.video-dev.org/demo/';

const TEST_FILES = [
  {
    label: '30 MB',
    url: 'https://cdn.gauthamvijay.com/30.mp3',
    name: '30.mp3',
  },
  {
    label: '70 MB',
    url: 'https://cdn.gauthamvijay.com/70.mp3',
    name: '70.mp3',
  },
];

async function downloadTestFile(url: string, name: string) {
  const dest = `${RNFS.DocumentDirectoryPath}/${name}`;
  const exists = await RNFS.exists(dest);
  if (exists) await RNFS.unlink(dest);
  const { promise } = RNFS.downloadFile({ fromUrl: url, toFile: dest });
  const result = await promise;
  if (result.statusCode !== 200) {
    throw new Error(`HTTP ${result.statusCode}`);
  }
  return dest;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Mode = 'file' | 'live';

type Phase = 'idle' | 'preparing' | 'uploading' | 'paused' | 'done' | 'error';

interface LogEntry {
  ts: number;
  type: string;
  detail: string;
}

interface LiveStats {
  recordingId: string;
  manifestUrl: string | null;
  playerUrl: string | null;
  /** True once the first manifest has reached the bucket. */
  manifestLive: boolean;
  recording: boolean;
  elapsedMs: number;
  produced: number;
  uploaded: number;
  retried: number;
}

// ---------------------------------------------------------------------------
// Live mode: presign pool
// ---------------------------------------------------------------------------

/**
 * Segment names are predictable (00000.aac, 00001.aac, ...) and the manifest key never
 * changes, so their presigned URLs can be requested before the bytes exist. The pool asks
 * for a batch up front and tops itself up when it runs low, which keeps the presign
 * request off the path of each segment upload.
 */
class PresignPool {
  publicBase: string | null = null;

  private urls = new Map<string, string>();
  private nextIndex = 0;
  private refill: Promise<void> | null = null;

  constructor(
    private readonly recordingId: string,
    private readonly ext: string,
    private readonly onLog: (type: string, detail?: string) => void
  ) {}

  async prime() {
    await this.mint([MANIFEST, ...this.nextNames(PRESIGN_BATCH)]);
  }

  /** `fresh` skips the pooled URL and signs a new one (used for a retry). */
  async take(filename: string, fresh = false): Promise<string> {
    const pooled = this.urls.get(filename);
    if (pooled && !fresh) {
      this.maybeRefill();
      return pooled;
    }
    await this.mint([filename]);
    const minted = this.urls.get(filename);
    if (!minted) throw new Error(`No presigned URL for ${filename}`);
    return minted;
  }

  /** Segment URLs are single use; the manifest URL is reused for every rewrite. */
  done(filename: string) {
    if (filename !== MANIFEST) this.urls.delete(filename);
  }

  private nextNames(count: number) {
    const names: string[] = [];
    for (let i = 0; i < count; i++) {
      names.push(segmentName(this.nextIndex + i, this.ext));
    }
    this.nextIndex += count;
    return names;
  }

  private maybeRefill() {
    if (this.refill) return;
    let left = 0;
    this.urls.forEach((_url, name) => {
      if (name !== MANIFEST) left += 1;
    });
    if (left >= PRESIGN_LOW_WATER) return;
    const names = this.nextNames(PRESIGN_BATCH);
    this.refill = this.mint(names)
      .catch((e) => {
        // Hand the indices back so the next refill asks for the same names.
        this.nextIndex -= names.length;
        this.onLog('presign-failed', errorMessage(e));
      })
      .finally(() => {
        this.refill = null;
      });
  }

  private async mint(filenames: string[]) {
    const response = await fetch(HLS_PUT_URLS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recordingId: this.recordingId, filenames }),
    });

    if (response.ok) {
      const data = await response.json();
      const urls: Record<string, string> = data.urls ?? {};
      Object.keys(urls).forEach((name) => {
        const url = urls[name];
        if (url) this.urls.set(name, url);
      });
      if (data.publicBase) this.publicBase = data.publicBase;
      this.onLog('presign-batch', `${Object.keys(urls).length} URLs`);
      return;
    }

    // Backend without the batch route: sign only the first name, one request.
    const filename = filenames[0];
    if (!filename) return;
    this.onLog('presign-batch', `HTTP ${response.status}, using single route`);
    const single = await fetch(HLS_PUT_URL_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordingId: this.recordingId,
        filename,
        contentType: contentTypeFor(filename),
      }),
    });
    if (!single.ok) {
      throw new Error(`hls-put-url: ${await single.text()}`);
    }
    const data = await single.json();
    this.urls.set(filename, data.url);
    if (data.publicUrl && !this.publicBase) {
      this.publicBase = String(data.publicUrl).replace(/\/[^/]+$/, '');
    }
  }
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export default function App() {
  const [mode, setMode] = useState<Mode>('file');

  // Upload lifecycle
  const [phase, setPhase] = useState<Phase>('idle');
  const [uploadId, setUploadId] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [progress, setProgress] = useState(0);
  const [bytesUploaded, setBytesUploaded] = useState(0);
  const [totalBytes, setTotalBytes] = useState(0);
  const [network, setNetwork] = useState<'online' | 'offline'>('online');
  const [statusLine, setStatusLine] = useState('Ready.');
  const [downloading, setDownloading] = useState<Record<string, boolean>>({});

  // Options
  const [showNotification, setShowNotification] = useState(true);
  const [maxParallel, setMaxParallel] = useState('3');
  const [segmentSeconds, setSegmentSeconds] = useState('6');

  // Live mode
  const [live, setLive] = useState<LiveStats | null>(null);
  const [stopping, setStopping] = useState(false);
  const runningMode = useRef<Mode>('file');
  const liveRecorder = useRef<AnvilRecorder | null>(null);
  const liveSubs = useRef<AnvilListenerSubscription[]>([]);
  const liveQueue = useRef<Promise<void>>(Promise.resolve());
  const liveTicker = useRef<ReturnType<typeof setInterval> | null>(null);
  const manifestSeq = useRef(0);

  // Event log
  const [log, setLog] = useState<LogEntry[]>([]);
  const progressTickCount = useRef(0);
  const uploadStartAt = useRef<number>(0);

  const pushLog = (type: string, detail = '') => {
    setLog((prev) => {
      const next = [{ ts: Date.now(), type, detail }, ...prev];
      return next.slice(0, MAX_LOG_LINES);
    });
  };

  const handleDownloadTestFile = async (url: string, name: string) => {
    setDownloading((s) => ({ ...s, [name]: true }));
    try {
      const path = await downloadTestFile(url, name);
      pushLog('test-file-downloaded', `${name} → ${path}`);
      Alert.alert('Downloaded', `${name}\nSaved to app Documents.`);
    } catch (e) {
      const message = errorMessage(e, 'Download failed');
      pushLog('test-file-failed', `${name}: ${message}`);
      Alert.alert('Download failed', message);
    } finally {
      setDownloading((s) => ({ ...s, [name]: false }));
    }
  };

  // -------------------------------------------------------------------------
  // Event wiring
  // -------------------------------------------------------------------------

  useEffect(() => {
    // In live mode every segment is its own small upload, so the per-upload lifecycle
    // events must not drive the screen. Only failures and network changes are shown.
    const handleLiveEvent = (event: UploadProgressEvent) => {
      switch (event.type) {
        case 'upload-progress':
          progressTickCount.current += 1;
          break;
        case 'upload-failed':
          pushLog('segment-failed', event.errorMessage ?? '');
          break;
        case 'network-lost':
          setNetwork('offline');
          pushLog('network-lost');
          break;
        case 'network-restored':
          setNetwork('online');
          pushLog('network-restored');
          break;
      }
    };

    const handleEvent = (event: UploadProgressEvent) => {
      if (runningMode.current === 'live') {
        handleLiveEvent(event);
        return;
      }

      switch (event.type) {
        case 'upload-started':
          uploadStartAt.current = Date.now();
          progressTickCount.current = 0;
          setPhase('uploading');
          setStatusLine('Uploading…');
          pushLog('upload-started');
          break;

        case 'upload-progress':
          progressTickCount.current += 1;
          if (event.progress != null) setProgress(event.progress);
          if (event.bytesUploaded != null)
            setBytesUploaded(event.bytesUploaded);
          if (event.totalBytes != null) setTotalBytes(event.totalBytes);
          // Only log every 20th tick — the whole point is that ticks are frequent.
          if (progressTickCount.current % 20 === 1) {
            pushLog(
              'upload-progress',
              `${((event.progress ?? 0) * 100).toFixed(1)}%`
            );
          }
          break;

        case 'upload-paused':
          setPhase('paused');
          setStatusLine('Paused.');
          pushLog('upload-paused');
          break;

        case 'upload-resumed':
          setPhase('uploading');
          setStatusLine('Uploading…');
          pushLog('upload-resumed');
          break;

        case 'upload-completed': {
          const elapsed = (Date.now() - uploadStartAt.current) / 1000;
          setPhase('done');
          setProgress(1);
          setStatusLine(
            `Done in ${elapsed.toFixed(1)}s · ${
              progressTickCount.current
            } ticks`
          );
          pushLog(
            'upload-completed',
            `${elapsed.toFixed(1)}s, ${
              progressTickCount.current
            } progress ticks`
          );
          break;
        }

        case 'upload-failed':
          setPhase('error');
          setStatusLine(event.errorMessage ?? 'Upload failed');
          pushLog('upload-failed', event.errorMessage ?? '');
          break;

        case 'upload-cancelled':
          setPhase('idle');
          setStatusLine('Cancelled.');
          pushLog('upload-cancelled');
          break;

        case 'chunk-completed':
          pushLog('chunk-completed', `part ${(event.chunkIndex ?? 0) + 1}`);
          break;

        case 'chunk-failed':
          pushLog(
            'chunk-failed',
            `part ${(event.chunkIndex ?? 0) + 1}: ${event.errorMessage ?? ''}`
          );
          break;

        case 'network-lost':
          setNetwork('offline');
          setStatusLine('Network lost — waiting.');
          pushLog('network-lost');
          break;

        case 'network-restored':
          setNetwork('online');
          pushLog('network-restored');
          break;
      }
    };

    try {
      CloudUploader.addListener('all', handleEvent);
    } catch (error) {
      console.error('addListener failed:', error);
    }
    return () => {
      try {
        CloudUploader.removeListener('all');
      } catch (error) {
        console.error('removeListener failed:', error);
      }
    };
  }, []);

  // -------------------------------------------------------------------------
  // Android notification permission (13+)
  // -------------------------------------------------------------------------

  useEffect(() => {
    (async () => {
      if (Platform.OS !== 'android') return;
      if ((Platform.Version as number) < 33) return;
      try {
        await PermissionsAndroid.request(
          PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS
        );
      } catch (e) {
        console.error('permission error', e);
      }
    })();
  }, []);

  // -------------------------------------------------------------------------
  // File path handling
  // -------------------------------------------------------------------------

  async function resolvePickedPath(uri: string) {
    if (Platform.OS === 'android' && uri.startsWith('content://')) {
      const dest = `${RNFS.CachesDirectoryPath}/${Date.now()}.tmp`;
      await RNFS.copyFile(uri, dest);
      return dest;
    }
    return decodeURIComponent(uri.replace('file://', ''));
  }

  // -------------------------------------------------------------------------
  // Multipart upload
  // -------------------------------------------------------------------------

  const runMultipart = async () => {
    let createData: any = null;
    let startedUploadId: string | null = null;
    const uploadTo = 'r2';

    resetState('file');

    try {
      setPhase('preparing');
      setStatusLine('Picking file…');

      const files = await pick();
      const file = files[0];
      if (!file) {
        setPhase('idle');
        setStatusLine('No file selected.');
        return;
      }

      const filePath = await resolvePickedPath(file.uri);
      const fileSize = file.size ?? 0;
      const newUploadId = Math.random().toString(36).slice(2);
      startedUploadId = newUploadId;

      setUploadId(newUploadId);
      setFileName(file.name ?? 'file');
      setTotalBytes(fileSize);
      setStatusLine('Requesting presigned URLs…');
      pushLog('pick', `${file.name} · ${formatBytes(fileSize)}`);

      const createResponse = await fetch(CREATE_UPLOAD_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          uploadId: newUploadId,
          fileSize,
          chunkSize: 6 * 1024 * 1024,
          uploadTo,
        }),
      });
      if (!createResponse.ok) {
        throw new Error(`create-upload: ${await createResponse.text()}`);
      }
      createData = await createResponse.json();
      const { s3UploadId, parts } = createData;
      const uploadUrls = parts.map((p: any) => p.url);
      pushLog('create-upload', `${parts.length} parts`);

      const parallel = clampInt(maxParallel, 1, 10, 3);

      const result = await CloudUploader.startUpload(
        newUploadId,
        filePath,
        uploadUrls,
        parallel,
        showNotification
      );

      if (!result.success) throw new Error('Upload reported failure');

      setStatusLine('Finalizing…');
      const completeResponse = await fetch(COMPLETE_UPLOAD_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          uploadId: newUploadId,
          s3UploadId,
          parts: result.etags.map((etag, i) => ({
            partNumber: i + 1,
            etag,
          })),
          uploadTo,
        }),
      });
      if (!completeResponse.ok) {
        throw new Error(`complete: ${await completeResponse.text()}`);
      }
      pushLog('complete-upload', 'ok');
      Alert.alert('Uploaded', `${file.name} · ${formatBytes(fileSize)}`);
    } catch (error) {
      console.error(error);
      if (createData?.s3UploadId && startedUploadId) {
        try {
          await fetch(ABORT_UPLOAD_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              uploadId: startedUploadId,
              s3UploadId: createData.s3UploadId,
              uploadTo,
            }),
          });
          pushLog('abort-upload', 'ok');
        } catch (abortError) {
          console.error('abort failed', abortError);
        }
      }
      const message = errorMessage(error, 'Upload failed');
      setStatusLine(message);
      setPhase('error');
      Alert.alert('Upload failed', message);
    }
  };

  // -------------------------------------------------------------------------
  // Single-URL upload (small file path)
  // -------------------------------------------------------------------------

  const runSingle = async () => {
    const uploadTo = 'r2';

    resetState('file');

    try {
      setPhase('preparing');
      setStatusLine('Picking file…');

      const files = await pick();
      const file = files[0];
      if (!file) {
        setPhase('idle');
        setStatusLine('No file selected.');
        return;
      }

      const filePath = await resolvePickedPath(file.uri);
      const fileSize = file.size ?? 0;
      const newUploadId = Math.random().toString(36).slice(2);

      setUploadId(newUploadId);
      setFileName(file.name ?? 'file');
      setTotalBytes(fileSize);
      pushLog('pick', `${file.name} · ${formatBytes(fileSize)}`);

      const createResponse = await fetch(SINGLE_UPLOAD_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          uploadId: newUploadId,
          fileName: file.name,
          uploadTo,
        }),
      });
      if (!createResponse.ok) {
        throw new Error(`single-upload: ${await createResponse.text()}`);
      }
      const createData = await createResponse.json();
      pushLog('single-upload', 'presigned URL received');

      const result = await CloudUploader.startUpload(
        newUploadId,
        filePath,
        [createData.url],
        1,
        showNotification
      );
      if (!result.success) throw new Error('Upload reported failure');

      Alert.alert('Uploaded', `${file.name}`);
    } catch (error) {
      console.error(error);
      const message = errorMessage(error, 'Upload failed');
      setStatusLine(message);
      setPhase('error');
      Alert.alert('Upload failed', message);
    }
  };

  // -------------------------------------------------------------------------
  // Live recording
  //
  // react-native-nitro-audio-anvil records the microphone into short AAC segments and
  // rewrites an HLS manifest after each one. Every finished segment is PUT to its own
  // presigned URL through the uploader, followed by the manifest that references it, so
  // anyone with the manifest URL can listen while the recording is still running.
  // -------------------------------------------------------------------------

  /** PUTs one file, retrying once with a freshly signed URL. Resolves with the attempt count. */
  const putLiveFile = async (
    pool: PresignPool,
    recordingId: string,
    filename: string,
    path: string
  ) => {
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const url = await pool.take(filename, attempt > 1);
        const id = `${recordingId}-${filename.replace(
          /\W/g,
          '_'
        )}-${Date.now()}`;
        const result = await CloudUploader.startUpload(
          id,
          path,
          [url],
          1,
          false,
          contentTypeFor(filename)
        );
        if (!result.success) throw new Error('Upload was cancelled');
        pool.done(filename);
        return attempt;
      } catch (e) {
        lastError = e;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Upload failed');
  };

  /** Uploads run one at a time, in the order the recorder produced the files. */
  const enqueueLive = (label: string, job: () => Promise<void>) => {
    liveQueue.current = liveQueue.current.then(job).catch((e) => {
      pushLog('live-upload-failed', `${label}: ${errorMessage(e)}`);
    });
  };

  const drainLive = async () => {
    for (;;) {
      const tail = liveQueue.current;
      await tail;
      if (liveQueue.current === tail) return;
    }
  };

  const teardownLive = () => {
    if (liveTicker.current) clearInterval(liveTicker.current);
    liveTicker.current = null;
    liveSubs.current.forEach((sub) => sub.remove());
    liveSubs.current = [];
    liveRecorder.current = null;
  };

  const startLive = async () => {
    resetState('live');

    try {
      setPhase('preparing');
      setStatusLine('Checking microphone permission…');
      const permission = await Anvil.requestPermission();
      if (permission !== 'granted') {
        throw new Error('Microphone permission was not granted');
      }

      const recordingId = `rec-${Date.now().toString(36)}`;
      const segmentMs = clampInt(segmentSeconds, 2, 30, 6) * 1000;

      setUploadId(recordingId);
      setFileName(`${recordingId} · live recording`);

      setStatusLine('Requesting presigned URLs…');
      const pool = new PresignPool(recordingId, SEGMENT_EXT, pushLog);
      await pool.prime();
      const manifestUrl = pool.publicBase
        ? `${pool.publicBase}/${MANIFEST}`
        : null;
      const playerUrl = manifestUrl
        ? `${WEB_PLAYER_URL}?src=${encodeURIComponent(manifestUrl)}`
        : null;

      setLive({
        recordingId,
        manifestUrl,
        playerUrl,
        manifestLive: false,
        recording: false,
        elapsedMs: 0,
        produced: 0,
        uploaded: 0,
        retried: 0,
      });

      const recorder = await Anvil.createRecorder({
        outputDirectory: RECORDINGS_DIR,
        recordingId,
        segmentDurationMs: segmentMs,
        fsyncIntervalMs: 500,
        sampleRate: 16000,
        aacBitrate: 64000,
        streamChunkMs: 100,
        speakerWindowMs: 1500,
        speakerWindowHopMs: 750,
        onInterruption: 'resume',
        keepAwakeInBackground: true,
        storageWarningBytes: 200 * 1024 * 1024,
        notification: {
          title: 'Recording',
          text: 'Streaming segments to the bucket',
        },
      });

      liveRecorder.current = recorder;
      liveQueue.current = Promise.resolve();
      manifestSeq.current = 0;

      const counts = {
        produced: 0,
        uploaded: 0,
        retried: 0,
        bytes: 0,
        made: 0,
      };

      liveSubs.current = [
        recorder.addSegmentCompletedListener((segment: RecordingSegment) => {
          counts.produced += 1;
          counts.made += segment.fileSize;
          const produced = counts.produced;
          setTotalBytes(counts.made);
          setLive((s) => (s ? { ...s, produced } : s));

          enqueueLive(segment.filename, async () => {
            const startedAt = Date.now();
            const attempts = await putLiveFile(
              pool,
              recordingId,
              segment.filename,
              segment.filePath
            );
            await recorder.markSegmentUploaded(segment.filename);

            counts.uploaded += 1;
            counts.bytes += segment.fileSize;
            if (attempts > 1) counts.retried += 1;
            const uploaded = counts.uploaded;
            const retried = counts.retried;
            setBytesUploaded(counts.bytes);
            setProgress(counts.made > 0 ? counts.bytes / counts.made : 0);
            setLive((s) => (s ? { ...s, uploaded, retried } : s));
            pushLog(
              'segment-uploaded',
              `${segment.filename} · ${formatBytes(segment.fileSize)} · ${
                Date.now() - startedAt
              } ms`
            );
          });
        }),

        recorder.addManifestUpdatedListener((manifestPath: string) => {
          manifestSeq.current += 1;
          const seq = manifestSeq.current;

          enqueueLive(MANIFEST, async () => {
            // A newer manifest is already queued behind this one; send only that.
            if (seq !== manifestSeq.current) return;
            // The recorder rewrites the manifest in place, so upload a snapshot.
            const snapshot = `${RNFS.CachesDirectoryPath}/${recordingId}-${seq}.m3u8`;
            await RNFS.copyFile(manifestPath, snapshot);
            try {
              await putLiveFile(pool, recordingId, MANIFEST, snapshot);
              setLive((s) => (s ? { ...s, manifestLive: true } : s));
              pushLog('manifest-uploaded', `#${seq}`);
            } finally {
              await RNFS.unlink(snapshot).catch(() => {});
            }
          });
        }),

        recorder.addErrorListener((e) => {
          pushLog('recorder-failed', `${e.code}: ${e.message}`);
        }),
      ];

      await recorder.start();

      uploadStartAt.current = Date.now();
      setPhase('uploading');
      setStatusLine('Recording. Each segment uploads when it closes.');
      setLive((s) => (s ? { ...s, recording: true } : s));
      pushLog('recording-started', `${segmentMs / 1000}s segments`);

      liveTicker.current = setInterval(() => {
        const elapsedMs = recorder.totalDurationMs;
        setLive((s) => (s ? { ...s, elapsedMs } : s));
      }, 500);
    } catch (error) {
      console.error(error);
      const recorder = liveRecorder.current;
      teardownLive();
      if (recorder) await recorder.stop().catch(() => {});
      const message = errorMessage(error, 'Could not start recording');
      setStatusLine(message);
      setPhase('error');
      pushLog('live-failed', message);
      Alert.alert('Live recording failed', message);
    }
  };

  const stopLive = async () => {
    const recorder = liveRecorder.current;
    if (!recorder || stopping) return;
    setStopping(true);

    try {
      setStatusLine('Stopping recorder…');
      if (liveTicker.current) clearInterval(liveTicker.current);
      liveTicker.current = null;

      // stop() closes the last segment and seals the manifest with #EXT-X-ENDLIST.
      await recorder.stop();
      setLive((s) => (s ? { ...s, recording: false } : s));

      setStatusLine('Uploading the last segment and manifest…');
      await sleep(300);
      await drainLive();

      const elapsed = (Date.now() - uploadStartAt.current) / 1000;
      setPhase('done');
      setStatusLine(`Recording finished after ${elapsed.toFixed(0)}s.`);
      pushLog('live-completed', `${elapsed.toFixed(1)}s`);
    } catch (error) {
      console.error(error);
      const message = errorMessage(error, 'Could not stop recording');
      setStatusLine(message);
      setPhase('error');
      pushLog('live-failed', message);
    } finally {
      teardownLive();
      setStopping(false);
    }
  };

  const sharePlayerLink = async () => {
    const url = live?.playerUrl ?? live?.manifestUrl;
    if (!url) return;
    try {
      await Share.share({ message: url });
    } catch (e) {
      console.error('share failed', e);
    }
  };

  const openPlayer = async () => {
    if (!live?.playerUrl) return;
    try {
      await Linking.openURL(live.playerUrl);
    } catch (e) {
      console.error('open failed', e);
    }
  };

  // -------------------------------------------------------------------------
  // Controls
  // -------------------------------------------------------------------------

  const pauseCurrent = async () => {
    if (!uploadId) return;
    try {
      await CloudUploader.pauseUpload(uploadId);
    } catch (e) {
      console.error('pause failed', e);
    }
  };

  const resumeCurrent = async () => {
    if (!uploadId) return;
    try {
      await CloudUploader.resumeUpload(uploadId);
    } catch (e) {
      console.error('resume failed', e);
    }
  };

  const cancelCurrent = async () => {
    if (!uploadId) return;
    try {
      await CloudUploader.cancelUpload(uploadId);
    } catch (e) {
      console.error('cancel failed', e);
    }
  };

  const resetState = (next: Mode) => {
    runningMode.current = next;
    setProgress(0);
    setBytesUploaded(0);
    setTotalBytes(0);
    setLive(null);
    setLog([]);
    progressTickCount.current = 0;
  };

  // -------------------------------------------------------------------------
  // Derived
  // -------------------------------------------------------------------------

  const throughput = (() => {
    if (phase !== 'uploading' || bytesUploaded === 0) return null;
    const seconds = (Date.now() - uploadStartAt.current) / 1000;
    if (seconds < 0.5) return null;
    return `${formatBytes(bytesUploaded / seconds)}/s`;
  })();

  const busy =
    phase === 'uploading' || phase === 'paused' || phase === 'preparing';
  const isLiveRun = live != null;
  const canControl =
    !isLiveRun && (phase === 'uploading' || phase === 'paused');
  const canStopLive = isLiveRun && phase === 'uploading' && !stopping;

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------

  return (
    <View style={S.root}>
      <StatusBar barStyle="dark-content" backgroundColor="#fafaf9" />
      <ScrollView
        contentContainerStyle={S.scroll}
        showsVerticalScrollIndicator={false}
      >
        {/* --- Header ------------------------------------------------- */}
        <View style={S.header}>
          <Text style={S.headerTitle}>nitro-cloud-uploader</Text>
          <Text style={S.headerMeta}>
            {Platform.OS === 'android' ? 'Android' : 'iOS'}{' '}
            {Platform.Version.toString()}
          </Text>
        </View>

        {/* --- Mode --------------------------------------------------- */}
        <View style={[S.segmented, busy && S.actionDisabled]}>
          <ModeTab
            label="File upload"
            active={mode === 'file'}
            disabled={busy}
            onPress={() => setMode('file')}
          />
          <ModeTab
            label="Live recording"
            active={mode === 'live'}
            disabled={busy}
            onPress={() => setMode('live')}
          />
        </View>

        {/* --- Progress card ------------------------------------------ */}
        <View style={S.card}>
          <View style={S.cardHeader}>
            <View style={[S.dot, dotStyle(phase, network)]} />
            <Text style={S.cardHeaderText} numberOfLines={1}>
              {fileName ?? 'No file selected'}
            </Text>
            {network === 'offline' && <Text style={S.badge}>offline</Text>}
          </View>

          <View style={S.progressRow}>
            <Text style={S.progressPct}>
              {(progress * 100).toFixed(1)}
              <Text style={S.progressPctSuffix}>%</Text>
            </Text>
            <View style={S.progressMetrics}>
              <Text style={S.metric}>
                {formatBytes(bytesUploaded)}
                <Text style={S.metricMuted}> / {formatBytes(totalBytes)}</Text>
              </Text>
              {throughput && <Text style={S.metricMuted}>{throughput}</Text>}
            </View>
          </View>

          <View style={S.track}>
            <View
              style={[
                S.trackFill,
                { width: `${Math.max(0, Math.min(1, progress)) * 100}%` },
                phase === 'paused' && S.trackFillPaused,
                phase === 'error' && S.trackFillError,
              ]}
            />
          </View>

          {live && (
            <View style={S.statRow}>
              <Stat label="Recorded" value={formatDuration(live.elapsedMs)} />
              <Stat
                label="Segments"
                value={`${live.uploaded} / ${live.produced}`}
              />
              <Stat label="Retried" value={`${live.retried}`} />
            </View>
          )}

          <Text style={S.statusLine}>{statusLine}</Text>
        </View>

        {/* --- Listen ------------------------------------------------- */}
        {live && (
          <View style={S.card}>
            <View style={S.logHeader}>
              <Text style={S.sectionLabel}>Listen live</Text>
              <Text style={S.logCount}>
                {live.manifestLive
                  ? 'manifest is live'
                  : 'waiting for first segment'}
              </Text>
            </View>

            {live.manifestUrl ? (
              <>
                <Text style={S.linkLabel}>Web player</Text>
                <Text style={S.linkValue} selectable>
                  {live.playerUrl}
                </Text>

                <Text style={S.linkLabel}>Manifest (any HLS player)</Text>
                <Text style={S.linkValue} selectable>
                  {live.manifestUrl}
                </Text>

                <View style={S.controlRow}>
                  <TouchableOpacity
                    style={[S.control, S.controlNeutral]}
                    onPress={sharePlayerLink}
                    activeOpacity={0.6}
                  >
                    <Text style={S.controlText}>Copy / share link</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[S.control, S.controlAccent]}
                    onPress={openPlayer}
                    activeOpacity={0.6}
                  >
                    <Text style={[S.controlText, S.controlTextInvert]}>
                      Open player
                    </Text>
                  </TouchableOpacity>
                </View>
              </>
            ) : (
              <Text style={S.logEmpty}>
                The backend did not return a public base URL, so there is no
                link to show.
              </Text>
            )}
          </View>
        )}

        {/* --- Actions ------------------------------------------------ */}
        {mode === 'file' ? (
          <View style={S.actions}>
            <TouchableOpacity
              style={[S.actionBtn, S.actionPrimary, busy && S.actionDisabled]}
              onPress={runMultipart}
              disabled={busy}
              activeOpacity={0.6}
            >
              <Text style={S.actionPrimaryText}>Start multipart upload</Text>
              <Text style={S.actionPrimaryHint}>
                Presigned URLs · resumable · background
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[S.actionBtn, S.actionGhost, busy && S.actionDisabled]}
              onPress={runSingle}
              disabled={busy}
              activeOpacity={0.6}
            >
              <Text style={S.actionGhostText}>Single-URL upload</Text>
            </TouchableOpacity>

            {canControl && (
              <View style={S.controlRow}>
                {phase === 'uploading' ? (
                  <TouchableOpacity
                    style={[S.control, S.controlNeutral]}
                    onPress={pauseCurrent}
                    activeOpacity={0.6}
                  >
                    <Text style={S.controlText}>Pause</Text>
                  </TouchableOpacity>
                ) : (
                  <TouchableOpacity
                    style={[S.control, S.controlAccent]}
                    onPress={resumeCurrent}
                    activeOpacity={0.6}
                  >
                    <Text style={[S.controlText, S.controlTextInvert]}>
                      Resume
                    </Text>
                  </TouchableOpacity>
                )}
                <TouchableOpacity
                  style={[S.control, S.controlDanger]}
                  onPress={cancelCurrent}
                  activeOpacity={0.6}
                >
                  <Text style={[S.controlText, S.controlTextInvert]}>
                    Cancel
                  </Text>
                </TouchableOpacity>
              </View>
            )}
          </View>
        ) : (
          <View style={S.actions}>
            <TouchableOpacity
              style={[S.actionBtn, S.actionPrimary, busy && S.actionDisabled]}
              onPress={startLive}
              disabled={busy}
              activeOpacity={0.6}
            >
              <Text style={S.actionPrimaryText}>Start live recording</Text>
              <Text style={S.actionPrimaryHint}>
                audio-anvil records · each segment uploads as it closes
              </Text>
            </TouchableOpacity>

            {canStopLive && (
              <View style={S.controlRow}>
                <TouchableOpacity
                  style={[S.control, S.controlDanger]}
                  onPress={stopLive}
                  activeOpacity={0.6}
                >
                  <Text style={[S.controlText, S.controlTextInvert]}>
                    Stop and finish uploads
                  </Text>
                </TouchableOpacity>
              </View>
            )}
          </View>
        )}

        {/* --- Options ------------------------------------------------ */}
        <View style={S.card}>
          <Text style={S.sectionLabel}>Options</Text>

          {mode === 'file' ? (
            <>
              <OptionRow
                label="Show progress notification"
                hint={
                  Platform.OS === 'android'
                    ? 'Foreground service notification'
                    : 'no-op on iOS'
                }
                value={showNotification}
                onChange={setShowNotification}
                disabled={busy}
              />
              <NumberRow
                label="Parallel chunks"
                hint="1–10; default 3"
                value={maxParallel}
                onChange={setMaxParallel}
                disabled={busy}
                maxLength={2}
              />
            </>
          ) : (
            <>
              <NumberRow
                label="Segment length (s)"
                hint="2–30; default 6. Shorter means less delay for listeners."
                value={segmentSeconds}
                onChange={setSegmentSeconds}
                disabled={busy}
                maxLength={2}
              />
            </>
          )}
        </View>

        <View style={S.card}>
          <Text style={S.sectionLabel}>Test files</Text>
          <Text style={S.optionHint}>
            Download into app Documents, then pick with the uploader.
          </Text>
          <View style={S.testFileRow}>
            {TEST_FILES.map((f) => {
              const isDownloading = downloading[f.name];
              return (
                <TouchableOpacity
                  key={f.name}
                  style={[
                    S.actionBtn,
                    S.actionGhost,
                    S.testFileBtn,
                    isDownloading && S.actionDisabled,
                  ]}
                  onPress={() => handleDownloadTestFile(f.url, f.name)}
                  disabled={isDownloading}
                  activeOpacity={0.6}
                >
                  <Text style={S.actionGhostText}>
                    {isDownloading ? 'Downloading…' : `Download ${f.label}`}
                  </Text>
                  <Text style={S.optionHint}>{f.name}</Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </View>

        {/* --- Event log ---------------------------------------------- */}
        <View style={[S.card, S.logCard]}>
          <View style={S.logHeader}>
            <Text style={S.sectionLabel}>Event stream</Text>
            <Text style={S.logCount}>{progressTickCount.current} ticks</Text>
          </View>
          {log.length === 0 ? (
            <Text style={S.logEmpty}>
              No events yet. Start an upload to watch events arrive in real
              time.
            </Text>
          ) : (
            <View style={S.logList}>
              {log.map((entry, i) => (
                <View
                  key={`${entry.ts}-${i}`}
                  style={[S.logRow, i === 0 && S.logRowLatest]}
                >
                  <Text style={S.logTs}>{formatTs(entry.ts)}</Text>
                  <Text style={[S.logType, eventColor(entry.type)]}>
                    {entry.type}
                  </Text>
                  {!!entry.detail && (
                    <Text style={S.logDetail} numberOfLines={1}>
                      {entry.detail}
                    </Text>
                  )}
                </View>
              ))}
            </View>
          )}
        </View>

        <Text style={S.footer}>react-native-nitro-cloud-uploader</Text>
      </ScrollView>
    </View>
  );
}

// ---------------------------------------------------------------------------
// Subcomponents
// ---------------------------------------------------------------------------

function ModeTab({
  label,
  active,
  disabled,
  onPress,
}: {
  label: string;
  active: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <TouchableOpacity
      style={[S.segment, active && S.segmentActive]}
      onPress={onPress}
      disabled={disabled}
      activeOpacity={0.7}
    >
      <Text style={[S.segmentText, active && S.segmentTextActive]}>
        {label}
      </Text>
    </TouchableOpacity>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <View style={S.stat}>
      <Text style={S.statLabel}>{label}</Text>
      <Text style={S.statValue} numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

function NumberRow({
  label,
  hint,
  value,
  onChange,
  disabled,
  maxLength,
}: {
  label: string;
  hint: string;
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
  maxLength: number;
}) {
  return (
    <View style={[S.optionRow, disabled && S.optionRowDisabled]}>
      <View style={S.optionText}>
        <Text style={S.optionLabel}>{label}</Text>
        <Text style={S.optionHint}>{hint}</Text>
      </View>
      <TextInput
        value={value}
        onChangeText={onChange}
        keyboardType="number-pad"
        editable={!disabled}
        style={[S.numberInput, maxLength > 2 && S.numberInputWide]}
        maxLength={maxLength}
      />
    </View>
  );
}

function OptionRow({
  label,
  hint,
  value,
  onChange,
  disabled,
}: {
  label: string;
  hint: string;
  value: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <View style={[S.optionRow, disabled && S.optionRowDisabled]}>
      <View style={S.optionText}>
        <Text style={S.optionLabel}>{label}</Text>
        <Text style={S.optionHint}>{hint}</Text>
      </View>
      <Switch
        value={value}
        onValueChange={onChange}
        disabled={disabled}
        trackColor={{ false: '#e7e5e4', true: '#111827' }}
        thumbColor="#fafaf9"
      />
    </View>
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatBytes(bytes: number) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(
    sizes.length - 1,
    Math.floor(Math.log(bytes) / Math.log(k))
  );
  const value = bytes / Math.pow(k, i);
  return `${value < 10 ? value.toFixed(2) : value.toFixed(1)} ${sizes[i]}`;
}

function formatTs(ts: number) {
  const d = new Date(ts);
  const pad = (n: number) => n.toString().padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${d
    .getMilliseconds()
    .toString()
    .padStart(3, '0')}`;
}

function clampInt(s: string, min: number, max: number, fallback: number) {
  const n = parseInt(s, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function errorMessage(e: unknown, fallback = 'Unknown error') {
  return e instanceof Error ? e.message : fallback;
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function segmentName(index: number, ext: string) {
  return `${index.toString().padStart(5, '0')}.${ext}`;
}

/** Must match the backend's inferHlsContentType: Content-Type is part of the signature. */
function contentTypeFor(filename: string) {
  if (filename.endsWith('.m3u8')) return 'application/vnd.apple.mpegurl';
  if (filename.endsWith('.aac')) return 'audio/aac';
  return 'application/octet-stream';
}

function formatDuration(ms: number) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

function dotStyle(phase: Phase, network: 'online' | 'offline') {
  if (network === 'offline') return { backgroundColor: '#f59e0b' };
  switch (phase) {
    case 'uploading':
      return { backgroundColor: '#16a34a' };
    case 'paused':
      return { backgroundColor: '#f59e0b' };
    case 'done':
      return { backgroundColor: '#111827' };
    case 'error':
      return { backgroundColor: '#dc2626' };
    default:
      return { backgroundColor: '#d6d3d1' };
  }
}

function eventColor(type: string) {
  if (
    type.startsWith('chunk-completed') ||
    type === 'upload-completed' ||
    type === 'segment-uploaded' ||
    type === 'manifest-uploaded' ||
    type === 'live-completed'
  )
    return { color: '#16a34a' };
  if (
    type.includes('failed') ||
    type === 'upload-cancelled' ||
    type === 'live-stopped'
  )
    return { color: '#dc2626' };
  if (type.includes('network')) return { color: '#f59e0b' };
  if (type === 'upload-progress') return { color: '#57534e' };
  return { color: '#111827' };
}

// ---------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------

const S = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#fafaf9',
  },
  scroll: {
    padding: 20,
    paddingTop: Platform.OS === 'ios' ? 65 : 60,
    paddingBottom: 40,
  },

  // Header
  header: {
    marginBottom: 24,
  },
  headerTitle: {
    fontSize: 22,
    fontWeight: '600',
    color: '#111827',
    letterSpacing: -0.5,
    fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace' }),
  },
  headerMeta: {
    marginTop: 4,
    fontSize: 12,
    color: '#78716c',
    fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace' }),
  },

  // Card
  card: {
    backgroundColor: '#ffffff',
    borderRadius: 12,
    padding: 18,
    marginBottom: 14,
    borderWidth: 1,
    borderColor: '#f5f5f4',
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 14,
  },
  cardHeaderText: {
    fontSize: 14,
    color: '#111827',
    fontWeight: '500',
    flex: 1,
  },
  sectionLabel: {
    fontSize: 11,
    fontWeight: '600',
    color: '#78716c',
    textTransform: 'uppercase',
    letterSpacing: 0.8,
    marginBottom: 12,
  },

  // Status dot
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    marginRight: 10,
  },

  // Progress
  progressRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  progressPct: {
    fontSize: 34,
    fontWeight: '700',
    color: '#111827',
    letterSpacing: -1,
    fontVariant: ['tabular-nums'],
  },
  progressPctSuffix: {
    fontSize: 18,
    fontWeight: '500',
    color: '#78716c',
  },
  progressMetrics: {
    alignItems: 'flex-end',
  },
  metric: {
    fontSize: 13,
    color: '#111827',
    fontVariant: ['tabular-nums'],
    fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace' }),
  },
  metricMuted: {
    fontSize: 12,
    color: '#78716c',
    marginTop: 2,
    fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace' }),
  },
  track: {
    height: 4,
    backgroundColor: '#f5f5f4',
    borderRadius: 2,
    overflow: 'hidden',
  },
  trackFill: {
    height: '100%',
    backgroundColor: '#111827',
  },
  trackFillPaused: { backgroundColor: '#f59e0b' },
  trackFillError: { backgroundColor: '#dc2626' },

  statusLine: {
    marginTop: 12,
    fontSize: 12,
    color: '#57534e',
    fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace' }),
  },

  // Actions
  actions: {
    marginBottom: 14,
  },
  actionBtn: {
    borderRadius: 10,
    paddingVertical: 14,
    paddingHorizontal: 16,
    marginBottom: 10,
    alignItems: 'flex-start',
  },
  actionPrimary: {
    backgroundColor: '#111827',
  },
  actionPrimaryText: {
    color: '#fafaf9',
    fontSize: 15,
    fontWeight: '600',
  },
  actionPrimaryHint: {
    color: '#a8a29e',
    fontSize: 12,
    marginTop: 3,
  },
  actionGhost: {
    backgroundColor: '#ffffff',
    borderWidth: 1,
    borderColor: '#e7e5e4',
    alignItems: 'center',
  },
  actionGhostText: {
    color: '#111827',
    fontSize: 14,
    fontWeight: '500',
  },
  actionDisabled: {
    opacity: 0.4,
  },

  controlRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 4,
  },
  control: {
    flex: 1,
    borderRadius: 8,
    paddingVertical: 12,
    alignItems: 'center',
  },
  controlNeutral: {
    backgroundColor: '#ffffff',
    borderWidth: 1,
    borderColor: '#e7e5e4',
  },
  controlAccent: {
    backgroundColor: '#16a34a',
  },
  controlDanger: {
    backgroundColor: '#dc2626',
  },
  controlText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#111827',
  },
  controlTextInvert: {
    color: '#fafaf9',
  },

  // Options
  optionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    borderTopWidth: 1,
    borderTopColor: '#f5f5f4',
  },
  optionRowDisabled: {
    opacity: 0.5,
  },
  optionText: {
    flex: 1,
    paddingRight: 12,
  },
  optionLabel: {
    fontSize: 14,
    color: '#111827',
    fontWeight: '500',
  },
  optionHint: {
    fontSize: 12,
    color: '#78716c',
    marginTop: 2,
  },
  numberInput: {
    width: 50,
    borderWidth: 1,
    borderColor: '#e7e5e4',
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    textAlign: 'center',
    color: '#111827',
    fontVariant: ['tabular-nums'],
    fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace' }),
  },

  // Log
  logCard: {
    paddingBottom: 8,
  },
  logHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'baseline',
    marginBottom: 8,
  },
  logCount: {
    fontSize: 11,
    color: '#78716c',
    fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace' }),
  },
  logEmpty: {
    fontSize: 12,
    color: '#a8a29e',
    lineHeight: 18,
    paddingVertical: 8,
  },
  logList: {
    // negative margin so rows sit tight
  },
  logRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    paddingVertical: 4,
    borderTopWidth: 1,
    borderTopColor: '#fafaf9',
  },
  logRowLatest: {
    borderTopWidth: 0,
  },
  logTs: {
    fontSize: 10,
    color: '#a8a29e',
    width: 88,
    fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace' }),
  },
  logType: {
    fontSize: 11,
    fontWeight: '600',
    marginRight: 8,
    fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace' }),
  },
  logDetail: {
    flex: 1,
    fontSize: 11,
    color: '#57534e',
    fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace' }),
  },

  footer: {
    marginTop: 12,
    textAlign: 'center',
    fontSize: 10,
    color: '#a8a29e',
    fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace' }),
  },

  // Mode switch
  segmented: {
    flexDirection: 'row',
    backgroundColor: '#f5f5f4',
    borderRadius: 10,
    padding: 3,
    marginBottom: 14,
  },
  segment: {
    flex: 1,
    paddingVertical: 9,
    borderRadius: 8,
    alignItems: 'center',
  },
  segmentActive: {
    backgroundColor: '#ffffff',
    borderWidth: 1,
    borderColor: '#e7e5e4',
  },
  segmentText: {
    fontSize: 13,
    fontWeight: '500',
    color: '#78716c',
  },
  segmentTextActive: {
    color: '#111827',
    fontWeight: '600',
  },

  // Live stats
  badge: {
    fontSize: 10,
    fontWeight: '600',
    color: '#92400e',
    backgroundColor: '#fef3c7',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    overflow: 'hidden',
    marginLeft: 8,
  },
  statRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 14,
  },
  stat: {
    flex: 1,
    backgroundColor: '#fafaf9',
    borderRadius: 8,
    paddingVertical: 8,
    paddingHorizontal: 10,
  },
  statLabel: {
    fontSize: 10,
    fontWeight: '600',
    color: '#78716c',
    textTransform: 'uppercase',
    letterSpacing: 0.6,
  },
  statValue: {
    marginTop: 3,
    fontSize: 13,
    color: '#111827',
    fontVariant: ['tabular-nums'],
    fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace' }),
  },
  linkLabel: {
    marginTop: 10,
    fontSize: 11,
    fontWeight: '600',
    color: '#78716c',
  },
  linkValue: {
    marginTop: 3,
    fontSize: 11,
    lineHeight: 16,
    color: '#111827',
    fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace' }),
  },
  numberInputWide: {
    width: 72,
  },

  testFileRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 12,
  },
  testFileBtn: {
    flex: 1,
    marginBottom: 0,
    alignItems: 'center',
  },
});
