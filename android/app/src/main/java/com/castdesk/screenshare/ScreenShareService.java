package com.castdesk.screenshare;

import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.view.WindowManager;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;

public class ScreenShareService extends Service {

    public interface FrameListener {
        void onFrame(String dataUrl, int width, int height);
        void onStopped();
    }

    public static final String EXTRA_RESULT_CODE = "resultCode";
    public static final String EXTRA_DATA = "data";
    private static final String CHANNEL_ID = "castdesk_screen_share";
    private static final int NOTIFICATION_ID = 1001;
    private static final long MIN_FRAME_INTERVAL_MS = 65L;

    private static volatile FrameListener frameListener;

    private MediaProjection mediaProjection;
    private VirtualDisplay virtualDisplay;
    private ImageReader imageReader;
    private HandlerThread handlerThread;
    private Handler backgroundHandler;
    private long lastFrameTimeMs = 0L;

    public static void setFrameListener(@Nullable FrameListener listener) {
        frameListener = listener;
    }

    @SuppressWarnings("deprecation")
    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) {
            stopSelf();
            return START_NOT_STICKY;
        }

        createNotificationChannel();
        Notification notification = new NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Chat meet")
            .setContentText("Screen sharing is active")
            .setSmallIcon(android.R.drawable.presence_video_online)
            .setOngoing(true)
            .build();

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
            );
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }

        int resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED);
        Intent resultData = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
            ? intent.getParcelableExtra(EXTRA_DATA, Intent.class)
            : intent.getParcelableExtra(EXTRA_DATA);

        if (resultCode != Activity.RESULT_OK || resultData == null) {
            stopSelf();
            return START_NOT_STICKY;
        }

        startCapture(resultCode, resultData);
        return START_NOT_STICKY;
    }

    @SuppressWarnings("deprecation")
    private void startCapture(int resultCode, Intent resultData) {
        stopCaptureResources();

        MediaProjectionManager projectionManager =
            (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
        if (projectionManager == null) {
            stopSelf();
            return;
        }

        mediaProjection = projectionManager.getMediaProjection(resultCode, resultData);
        if (mediaProjection == null) {
            stopSelf();
            return;
        }

        handlerThread = new HandlerThread("CastDeskCaptureThread");
        handlerThread.start();
        backgroundHandler = new Handler(handlerThread.getLooper());

        mediaProjection.registerCallback(new MediaProjection.Callback() {
            @Override
            public void onStop() {
                FrameListener listener = frameListener;
                if (listener != null) {
                    listener.onStopped();
                }
                stopSelf();
            }
        }, backgroundHandler);

        DisplayMetrics metrics = new DisplayMetrics();
        WindowManager wm = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
        if (wm != null) {
            wm.getDefaultDisplay().getRealMetrics(metrics);
        } else {
            metrics = getResources().getDisplayMetrics();
        }

        int srcWidth = Math.max(metrics.widthPixels, 360);
        int srcHeight = Math.max(metrics.heightPixels, 640);
        float scale = srcWidth > 720 ? (720f / srcWidth) : 1f;
        final int width = Math.max(2, Math.round(srcWidth * scale) & ~1);
        final int height = Math.max(2, Math.round(srcHeight * scale) & ~1);
        int dpi = metrics.densityDpi;

        imageReader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2);
        imageReader.setOnImageAvailableListener(reader -> {
            long now = System.currentTimeMillis();
            if (now - lastFrameTimeMs < MIN_FRAME_INTERVAL_MS) {
                try (Image skipped = reader.acquireLatestImage()) {
                    // Drop frame to maintain target FPS
                } catch (Exception ignored) {
                }
                return;
            }

            try (Image image = reader.acquireLatestImage()) {
                if (image == null) return;
                lastFrameTimeMs = now;

                Image.Plane[] planes = image.getPlanes();
                if (planes.length == 0) return;

                ByteBuffer buffer = planes[0].getBuffer();
                int pixelStride = planes[0].getPixelStride();
                int rowStride = planes[0].getRowStride();
                int rowPadding = rowStride - pixelStride * width;

                Bitmap paddedBitmap = Bitmap.createBitmap(
                    width + rowPadding / pixelStride,
                    height,
                    Bitmap.Config.ARGB_8888
                );
                paddedBitmap.copyPixelsFromBuffer(buffer);
                Bitmap croppedBitmap = Bitmap.createBitmap(paddedBitmap, 0, 0, width, height);
                paddedBitmap.recycle();

                ByteArrayOutputStream baos = new ByteArrayOutputStream();
                croppedBitmap.compress(Bitmap.CompressFormat.JPEG, 68, baos);
                croppedBitmap.recycle();

                String base64 = Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP);
                String dataUrl = "data:image/jpeg;base64," + base64;

                FrameListener listener = frameListener;
                if (listener != null) {
                    listener.onFrame(dataUrl, width, height);
                }
            } catch (Exception ignored) {
            }
        }, backgroundHandler);

        virtualDisplay = mediaProjection.createVirtualDisplay(
            "CastDeskCapture",
            width,
            height,
            dpi,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
            imageReader.getSurface(),
            null,
            backgroundHandler
        );
    }

    private void stopCaptureResources() {
        if (virtualDisplay != null) {
            virtualDisplay.release();
            virtualDisplay = null;
        }
        if (imageReader != null) {
            imageReader.close();
            imageReader = null;
        }
        if (mediaProjection != null) {
            mediaProjection.stop();
            mediaProjection = null;
        }
        if (handlerThread != null) {
            handlerThread.quitSafely();
            handlerThread = null;
        }
        backgroundHandler = null;
    }

    @Override
    public void onDestroy() {
        stopCaptureResources();
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Screen Sharing",
                NotificationManager.IMPORTANCE_LOW
            );
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager != null) {
                manager.createNotificationChannel(channel);
            }
        }
    }
}
