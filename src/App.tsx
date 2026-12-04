import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Maximize2,
  Monitor,
  Phone,
  PhoneCall,
  PhoneOff,
  Square,
  Volume2,
  VolumeX,
} from 'lucide-react';
import {
  isNativeAndroidCapacitor,
  startCapacitorScreenCapture,
  startNativeRingtone,
  stopNativeRingtone,
  type CapacitorCaptureSession,
} from './lib/capacitorScreenBridge';
import {
  connectFirestoreViewer,
  ringAppDevice,
  startFirestoreBroadcast,
  subscribeCallSignal,
  subscribeLatestBroadcast,
  updateCallSignal,
  type BroadcasterSession,
  type CallSignalData,
  type ViewerConnection,
} from './lib/firebaseWebRtc';

function AndroidPresenterApp() {
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [incomingCall, setIncomingCall] = useState<CallSignalData | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const sessionRef = useRef<BroadcasterSession | null>(null);
  const nativeCaptureRef = useRef<CapacitorCaptureSession | null>(null);
  const activeStreamRef = useRef<MediaStream | null>(null);

  const stopRingtoneFeedback = useCallback(() => {
    void stopNativeRingtone();
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(0);
    }
  }, []);

  const stopSharing = useCallback(async () => {
    stopRingtoneFeedback();

    const activeNative = nativeCaptureRef.current;
    nativeCaptureRef.current = null;
    if (activeNative) {
      await activeNative.stop().catch(() => {});
    }

    const activeSession = sessionRef.current;
    sessionRef.current = null;
    if (activeSession) {
      await activeSession.stop().catch(() => {});
    }

    if (activeStreamRef.current) {
      for (const track of activeStreamRef.current.getTracks()) {
        track.stop();
      }
      activeStreamRef.current = null;
    }
    setStream(null);
  }, [stopRingtoneFeedback]);

  const handleShareScreen = useCallback(async () => {
    stopRingtoneFeedback();
    try {
      const nativeSession = await startCapacitorScreenCapture(() => {
        void stopSharing();
      });
      nativeCaptureRef.current = nativeSession;
      activeStreamRef.current = nativeSession.stream;

      const [videoTrack] = nativeSession.stream.getVideoTracks();
      if (videoTrack) {
        videoTrack.addEventListener('ended', () => {
          void stopSharing();
        });
      }

      setStream(nativeSession.stream);
      const session = await startFirestoreBroadcast(nativeSession.stream);
      sessionRef.current = session;
    } catch {
      await stopSharing();
    }
  }, [stopRingtoneFeedback, stopSharing]);

  useEffect(() => {
    const unsub = subscribeCallSignal((signal) => {
      if (signal && signal.status === 'ringing' && !activeStreamRef.current) {
        setIncomingCall(signal);
        void startNativeRingtone();
        if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
          navigator.vibrate([400, 250, 400, 250, 400]);
        }
      } else {
        setIncomingCall(null);
        stopRingtoneFeedback();
      }
    });

    return () => {
      unsub();
      stopRingtoneFeedback();
    };
  }, [stopRingtoneFeedback]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (stream) {
      video.srcObject = stream;
      video.play().catch(() => {});
    } else {
      video.srcObject = null;
    }
  }, [stream]);

  useEffect(() => {
    return () => {
      void stopSharing();
    };
  }, [stopSharing]);

  const handleAcceptCall = async () => {
    const call = incomingCall;
    setIncomingCall(null);
    stopRingtoneFeedback();
    if (call) {
      await updateCallSignal(call.callId, 'accepted').catch(() => {});
    }
    await handleShareScreen();
  };

  const handleDeclineCall = async () => {
    const call = incomingCall;
    setIncomingCall(null);
    stopRingtoneFeedback();
    if (call) {
      await updateCallSignal(call.callId, 'declined').catch(() => {});
    }
  };

  if (stream) {
    return (
      <main className="min-h-[100dvh] bg-[#F7F8FA] flex flex-col items-center justify-center p-4 gap-5">
        <div className="w-full max-w-md aspect-[9/16] max-h-[75dvh] overflow-hidden rounded-2xl border border-slate-200 bg-[#0B1120]">
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            className="h-full w-full object-contain"
          />
        </div>
        <button
          type="button"
          onClick={() => void stopSharing()}
          className="inline-flex min-h-[54px] items-center gap-2.5 rounded-2xl bg-red-600 px-8 py-3.5 text-base font-semibold text-white hover:bg-red-700 transition-colors cursor-pointer whitespace-nowrap"
        >
          <Square className="h-4 w-4 fill-current" />
          <span>Stop</span>
        </button>
      </main>
    );
  }

  if (incomingCall) {
    return (
      <main className="min-h-[100dvh] bg-[#0B1120] text-white flex flex-col items-center justify-center p-6 gap-10">
        <div className="flex flex-col items-center gap-4">
          <div className="flex h-20 w-20 items-center justify-center rounded-full bg-emerald-600/20 text-emerald-400">
            <PhoneCall className="h-9 w-9" />
          </div>
          <p className="text-lg font-semibold tracking-tight">Incoming Call</p>
        </div>

        <div className="flex items-center gap-6">
          <button
            type="button"
            onClick={() => void handleDeclineCall()}
            aria-label="Decline"
            className="flex h-16 w-16 items-center justify-center rounded-full bg-red-600 text-white hover:bg-red-700 transition-colors cursor-pointer"
          >
            <PhoneOff className="h-7 w-7" />
          </button>
          <button
            type="button"
            onClick={() => void handleAcceptCall()}
            aria-label="Receive"
            className="flex h-16 w-16 items-center justify-center rounded-full bg-emerald-600 text-white hover:bg-emerald-700 transition-colors cursor-pointer"
          >
            <Phone className="h-7 w-7" />
          </button>
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-[100dvh] bg-[#F7F8FA] flex items-center justify-center p-6">
      <button
        type="button"
        onClick={() => void handleShareScreen()}
        className="inline-flex min-h-[56px] items-center gap-3 rounded-2xl bg-blue-600 px-8 py-4 text-base font-semibold text-white shadow-sm hover:bg-blue-700 active:scale-[0.99] transition-all cursor-pointer whitespace-nowrap"
      >
        <Monitor className="h-5 w-5" />
        <span>Share Screen</span>
      </button>
    </main>
  );
}

function PublicViewerApp() {
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [isLive, setIsLive] = useState(false);
  const [muted, setMuted] = useState(true);
  const [ringingCallId, setRingingCallId] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const connRef = useRef<ViewerConnection | null>(null);

  const connectToRoom = useCallback(async (roomCode: string) => {
    if (!roomCode) return;
    if (connRef.current) {
      await connRef.current.disconnect().catch(() => {});
      connRef.current = null;
    }

    try {
      const conn = await connectFirestoreViewer(roomCode, {
        onStream: (stream) => {
          setRemoteStream(stream);
          setIsLive(true);
          setRingingCallId(null);
        },
        onEnded: () => {
          setRemoteStream(null);
          setIsLive(false);
        },
        onNotFound: () => {
          setRemoteStream(null);
          setIsLive(false);
        },
        onError: () => {
          setRemoteStream(null);
          setIsLive(false);
        },
      });
      connRef.current = conn;
    } catch {
      setIsLive(false);
    }
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const urlRoom = params.get('room')?.trim().toUpperCase().slice(0, 6);

    if (urlRoom) {
      void connectToRoom(urlRoom);
      return () => {
        void connRef.current?.disconnect();
      };
    }

    const unsubBroadcast = subscribeLatestBroadcast((latest) => {
      if (latest && latest.status === 'live') {
        void connectToRoom(latest.roomId);
      } else {
        void connRef.current?.disconnect();
        connRef.current = null;
        setRemoteStream(null);
        setIsLive(false);
      }
    });

    const unsubCall = subscribeCallSignal((signal) => {
      if (!signal) return;
      if (signal.status === 'ringing') {
        setRingingCallId(signal.callId);
      } else {
        setRingingCallId(null);
      }
    });

    return () => {
      unsubBroadcast();
      unsubCall();
      void connRef.current?.disconnect();
    };
  }, [connectToRoom]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (remoteStream) {
      video.srcObject = remoteStream;
      video.play().catch(() => {});
    } else {
      video.srcObject = null;
    }
  }, [remoteStream]);

  const handleRingDevice = async () => {
    const callId = await ringAppDevice();
    setRingingCallId(callId);
  };

  const handleCancelCall = async () => {
    if (!ringingCallId) return;
    const id = ringingCallId;
    setRingingCallId(null);
    await updateCallSignal(id, 'cancelled').catch(() => {});
  };

  const handleFullscreen = () => {
    const el = stageRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      el.requestFullscreen().catch(() => {});
    }
  };

  if (isLive && remoteStream) {
    return (
      <main className="min-h-[100dvh] bg-[#0B1120] flex items-center justify-center">
        <div ref={stageRef} className="relative h-[100dvh] w-full flex items-center justify-center">
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted={muted}
            className="h-full w-full object-contain"
          />
          <div className="absolute bottom-5 right-5 flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => setMuted((prev) => !prev)}
              aria-label={muted ? 'Unmute' : 'Mute'}
              className="flex h-12 w-12 items-center justify-center rounded-full bg-black/60 text-white backdrop-blur-sm hover:bg-black/80 transition-colors cursor-pointer"
            >
              {muted ? <VolumeX className="h-5 w-5" /> : <Volume2 className="h-5 w-5" />}
            </button>
            <button
              type="button"
              onClick={handleFullscreen}
              aria-label="Fullscreen"
              className="flex h-12 w-12 items-center justify-center rounded-full bg-black/60 text-white backdrop-blur-sm hover:bg-black/80 transition-colors cursor-pointer"
            >
              <Maximize2 className="h-5 w-5" />
            </button>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-[100dvh] bg-[#F7F8FA] flex items-center justify-center p-6">
      {!ringingCallId ? (
        <button
          type="button"
          onClick={() => void handleRingDevice()}
          className="inline-flex min-h-[56px] items-center gap-3 rounded-2xl bg-emerald-600 px-8 py-4 text-base font-semibold text-white shadow-sm hover:bg-emerald-700 active:scale-[0.99] transition-all cursor-pointer whitespace-nowrap"
        >
          <PhoneCall className="h-5 w-5" />
          <span>Call</span>
        </button>
      ) : (
        <div className="flex flex-col items-center gap-4">
          <p className="text-sm font-medium text-slate-700">Ringing...</p>
          <button
            type="button"
            onClick={() => void handleCancelCall()}
            className="inline-flex min-h-[52px] items-center gap-2.5 rounded-2xl bg-red-600 px-7 py-3.5 text-sm font-semibold text-white hover:bg-red-700 transition-colors cursor-pointer whitespace-nowrap"
          >
            <PhoneOff className="h-4 w-4" />
            <span>Cancel</span>
          </button>
        </div>
      )}
    </main>
  );
}

export default function App() {
  if (isNativeAndroidCapacitor()) {
    return <AndroidPresenterApp />;
  }
  return <PublicViewerApp />;
}
