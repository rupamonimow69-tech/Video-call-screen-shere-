export type QualityPreset = 'auto' | '1080p' | '720p';
export type FrameRatePreset = 30 | 60;

export interface CaptureOptions {
  quality: QualityPreset;
  fps: FrameRatePreset;
  includeAudio: boolean;
}

export interface StreamMetrics {
  width: number;
  height: number;
  fps: number;
  surface: string;
  hasAudio: boolean;
}

type LegacyNavigator = Navigator & {
  getDisplayMedia?: (constraints?: MediaStreamConstraints) => Promise<MediaStream>;
};

export function isDisplayMediaSupported(): boolean {
  if (typeof navigator === 'undefined') return false;
  const legacyNav = navigator as LegacyNavigator;
  return (
    (typeof navigator.mediaDevices !== 'undefined' &&
      typeof navigator.mediaDevices.getDisplayMedia === 'function') ||
    typeof legacyNav.getDisplayMedia === 'function'
  );
}

export function isCameraSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices !== 'undefined' &&
    typeof navigator.mediaDevices.getUserMedia === 'function'
  );
}

export async function startDisplayCapture(options: CaptureOptions): Promise<MediaStream> {
  if (!isDisplayMediaSupported()) {
    throw new Error('NOT_SUPPORTED');
  }

  const legacyNav = navigator as LegacyNavigator;
  const callGetDisplayMedia = (constraints: DisplayMediaStreamOptions) => {
    if (navigator.mediaDevices?.getDisplayMedia) {
      return navigator.mediaDevices.getDisplayMedia(constraints);
    }
    if (legacyNav.getDisplayMedia) {
      return legacyNav.getDisplayMedia(constraints);
    }
    throw new Error('NOT_SUPPORTED');
  };

  const videoConstraints: MediaTrackConstraints = {
    frameRate: { ideal: options.fps, max: options.fps },
  };

  if (options.quality === '1080p') {
    videoConstraints.width = { ideal: 1920, max: 1920 };
    videoConstraints.height = { ideal: 1080, max: 1080 };
  } else if (options.quality === '720p') {
    videoConstraints.width = { ideal: 1280, max: 1280 };
    videoConstraints.height = { ideal: 720, max: 720 };
  }

  try {
    return await callGetDisplayMedia({
      video: videoConstraints,
      audio: options.includeAudio,
    });
  } catch (err) {
    // Retry without strict resolution/audio constraints if the browser rejects them
    if (
      err instanceof OverconstrainedError ||
      (err instanceof Error &&
        (err.name === 'TypeError' || err.name === 'NotSupportedError' || err.name === 'AbortError'))
    ) {
      return await callGetDisplayMedia({
        video: true,
        audio: false,
      });
    }
    throw err;
  }
}

export async function startCameraCapture(
  facingMode: 'user' | 'environment' = 'environment',
  includeAudio = false,
): Promise<MediaStream> {
  if (!isCameraSupported()) {
    throw new Error('NOT_SUPPORTED');
  }
  return await navigator.mediaDevices.getUserMedia({
    video: { facingMode: { ideal: facingMode } },
    audio: includeAudio,
  });
}

export function extractStreamMetrics(stream: MediaStream): StreamMetrics {
  const videoTrack = stream.getVideoTracks()[0];
  const audioTrack = stream.getAudioTracks()[0];
  const settings = videoTrack ? videoTrack.getSettings() : {};

  const surfaceRaw =
    (settings as MediaTrackSettings & { displaySurface?: string }).displaySurface ||
    videoTrack?.label ||
    'Display';

  const surfaceMap: Record<string, string> = {
    monitor: 'Full Screen',
    window: 'App Window',
    browser: 'Browser Tab',
    application: 'Application',
  };

  return {
    width: settings.width || 0,
    height: settings.height || 0,
    fps: settings.frameRate ? Math.round(settings.frameRate) : 0,
    surface: surfaceMap[surfaceRaw] || surfaceRaw.slice(0, 28),
    hasAudio: Boolean(audioTrack && audioTrack.enabled),
  };
}

export function captureVideoSnapshot(videoEl: HTMLVideoElement): string | null {
  if (!videoEl.videoWidth || !videoEl.videoHeight) return null;
  const canvas = document.createElement('canvas');
  canvas.width = videoEl.videoWidth;
  canvas.height = videoEl.videoHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);

  const dataUrl = canvas.toDataURL('image/png');
  const link = document.createElement('a');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  link.href = dataUrl;
  link.download = `castdesk-snapshot-${stamp}.png`;
  link.click();
  return dataUrl;
}

export function getSupportedRecordingMimeType(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
    'video/mp4',
  ];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return '';
}

export function formatDuration(totalSeconds: number): string {
  const hrs = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hrs > 0) {
    return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
  }
  return `${pad(mins)}:${pad(secs)}`;
}
