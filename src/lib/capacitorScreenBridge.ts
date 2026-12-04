import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';

interface ScreenSharePlugin {
  startScreenShare(): Promise<{ started: boolean }>;
  stopScreenShare(): Promise<{ stopped: boolean }>;
  playRingtone(): Promise<void>;
  stopRingtone(): Promise<void>;
  addListener(
    eventName: 'screenFrame',
    listenerFunc: (data: { dataUrl: string; width: number; height: number }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'screenStopped',
    listenerFunc: () => void,
  ): Promise<PluginListenerHandle>;
}

const ScreenShare = registerPlugin<ScreenSharePlugin>('ScreenShare');

export function isNativeAndroidCapacitor(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

export async function startNativeRingtone(): Promise<void> {
  if (!isNativeAndroidCapacitor()) return;
  await ScreenShare.playRingtone().catch(() => {});
}

export async function stopNativeRingtone(): Promise<void> {
  if (!isNativeAndroidCapacitor()) return;
  await ScreenShare.stopRingtone().catch(() => {});
}

export interface CapacitorCaptureSession {
  stream: MediaStream;
  stop: () => Promise<void>;
}

export async function startCapacitorScreenCapture(
  onSystemStopped: () => void,
): Promise<CapacitorCaptureSession> {
  const canvas = document.createElement('canvas');
  canvas.width = 720;
  canvas.height = 1280;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    ctx.fillStyle = '#0B1120';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }

  let active = true;
  let drawing = false;
  const img = new Image();

  const frameListener = await ScreenShare.addListener('screenFrame', ({ dataUrl, width, height }) => {
    if (!active || !ctx || drawing) return;
    drawing = true;

    img.onload = () => {
      if (!active) {
        drawing = false;
        return;
      }
      if (width > 0 && height > 0 && (canvas.width !== width || canvas.height !== height)) {
        canvas.width = width;
        canvas.height = height;
      }
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      drawing = false;
    };

    img.onerror = () => {
      drawing = false;
    };

    img.src = dataUrl;
  });

  const stopListener = await ScreenShare.addListener('screenStopped', () => {
    if (!active) return;
    active = false;
    onSystemStopped();
  });

  try {
    await ScreenShare.startScreenShare();
  } catch (err) {
    await frameListener.remove();
    await stopListener.remove();
    throw err;
  }

  const stream = canvas.captureStream(20);

  return {
    stream,
    stop: async () => {
      if (!active) return;
      active = false;
      await frameListener.remove().catch(() => {});
      await stopListener.remove().catch(() => {});
      await ScreenShare.stopScreenShare().catch(() => {});
    },
  };
}
