import {
  collection,
  doc,
  getDoc,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Unsubscribe,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from './firebase';

const ICE_SERVERS: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],
};

const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export function generateRoomCode(): string {
  let code = '';
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  for (let i = 0; i < 6; i++) {
    code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return code;
}

export function generatePeerId(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 24);
}

export interface BroadcasterSession {
  roomCode: string;
  stop: () => Promise<void>;
}

export async function startFirestoreBroadcast(
  stream: MediaStream,
  onError?: (err: unknown) => void,
): Promise<BroadcasterSession> {
  const roomCode = generateRoomCode();
  const broadcasterId = generatePeerId();
  const roomPath = `screen_rooms/${roomCode}`;
  const roomRef = doc(db, 'screen_rooms', roomCode);
  const latestRef = doc(db, 'active_broadcast', 'latest');

  try {
    await setDoc(roomRef, {
      roomCode,
      broadcasterId,
      status: 'live',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, roomPath);
  }

  try {
    await setDoc(latestRef, {
      roomId: roomCode,
      broadcasterId,
      status: 'live',
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'active_broadcast/latest');
  }

  const peers = new Map<string, RTCPeerConnection>();
  const viewerUnsubs = new Map<string, Unsubscribe[]>();
  const handledAnswers = new Set<string>();
  const offeredViewers = new Set<string>();
  let stopped = false;

  const viewersColPath = `screen_rooms/${roomCode}/viewers`;
  const viewersColRef = collection(db, 'screen_rooms', roomCode, 'viewers');
  const viewersQuery = query(viewersColRef, where('roomId', '==', roomCode));

  const unsubViewers = onSnapshot(
    viewersQuery,
    (snapshot) => {
      if (stopped) return;

      for (const change of snapshot.docChanges()) {
        const viewerId = change.doc.id;
        const data = change.doc.data() as {
          status?: string;
          answerSdp?: string;
        };

        if (data.status === 'waiting' && !offeredViewers.has(viewerId)) {
          offeredViewers.add(viewerId);
          void setupPeerForViewer(viewerId);
        } else if (data.status === 'connected' && data.answerSdp && !handledAnswers.has(viewerId)) {
          const pc = peers.get(viewerId);
          if (pc) {
            handledAnswers.add(viewerId);
            void pc.setRemoteDescription(
              new RTCSessionDescription({ type: 'answer', sdp: data.answerSdp }),
            );
          }
        } else if (data.status === 'closed') {
          cleanupViewer(viewerId);
        }
      }
    },
    (error) => {
      onError?.(error);
      handleFirestoreError(error, OperationType.LIST, viewersColPath);
    },
  );

  function cleanupViewer(viewerId: string): void {
    const pc = peers.get(viewerId);
    if (pc) {
      pc.close();
      peers.delete(viewerId);
    }
    const unsubs = viewerUnsubs.get(viewerId);
    if (unsubs) {
      for (const unsub of unsubs) unsub();
      viewerUnsubs.delete(viewerId);
    }
  }

  async function setupPeerForViewer(viewerId: string): Promise<void> {
    if (stopped) return;
    const pc = new RTCPeerConnection(ICE_SERVERS);
    peers.set(viewerId, pc);

    for (const track of stream.getTracks()) {
      pc.addTrack(track, stream);
    }

    const offerCandidatesRef = collection(
      db,
      'screen_rooms',
      roomCode,
      'viewers',
      viewerId,
      'offerCandidates',
    );
    const offerCandPath = `screen_rooms/${roomCode}/viewers/${viewerId}/offerCandidates`;

    pc.onicecandidate = (event) => {
      if (!event.candidate || stopped) return;
      const candId = generatePeerId();
      const candJson = event.candidate.toJSON();
      void setDoc(doc(offerCandidatesRef, candId), {
        roomId: roomCode,
        viewerId,
        candidate: candJson.candidate || '',
        ...(candJson.sdpMid !== null && candJson.sdpMid !== undefined
          ? { sdpMid: candJson.sdpMid }
          : {}),
        ...(candJson.sdpMLineIndex !== null && candJson.sdpMLineIndex !== undefined
          ? { sdpMLineIndex: candJson.sdpMLineIndex }
          : {}),
        createdAt: serverTimestamp(),
      }).catch((err) => handleFirestoreError(err, OperationType.CREATE, `${offerCandPath}/${candId}`));
    };

    const answerCandidatesRef = collection(
      db,
      'screen_rooms',
      roomCode,
      'viewers',
      viewerId,
      'answerCandidates',
    );
    const answerCandPath = `screen_rooms/${roomCode}/viewers/${viewerId}/answerCandidates`;
    const answerCandidatesQuery = query(answerCandidatesRef, where('viewerId', '==', viewerId));

    const unsubAnswerCands = onSnapshot(
      answerCandidatesQuery,
      (candSnap) => {
        for (const change of candSnap.docChanges()) {
          if (change.type === 'added') {
            const d = change.doc.data() as {
              candidate?: string;
              sdpMid?: string;
              sdpMLineIndex?: number;
            };
            if (d.candidate) {
              void pc
                .addIceCandidate(
                  new RTCIceCandidate({
                    candidate: d.candidate,
                    sdpMid: d.sdpMid ?? null,
                    sdpMLineIndex: d.sdpMLineIndex ?? null,
                  }),
                )
                .catch(() => {});
            }
          }
        }
      },
      (error) => handleFirestoreError(error, OperationType.LIST, answerCandPath),
    );

    viewerUnsubs.set(viewerId, [unsubAnswerCands]);

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      const viewerDocPath = `screen_rooms/${roomCode}/viewers/${viewerId}`;
      await updateDoc(doc(db, 'screen_rooms', roomCode, 'viewers', viewerId), {
        offerSdp: offer.sdp || '',
        status: 'offered',
        updatedAt: serverTimestamp(),
      }).catch((err) => handleFirestoreError(err, OperationType.UPDATE, viewerDocPath));
    } catch (err) {
      onError?.(err);
    }
  }

  return {
    roomCode,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      unsubViewers();
      for (const viewerId of [...peers.keys()]) {
        cleanupViewer(viewerId);
      }

      try {
        await updateDoc(roomRef, {
          status: 'ended',
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, roomPath);
      }

      try {
        await updateDoc(latestRef, {
          roomId: roomCode,
          broadcasterId,
          status: 'ended',
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, 'active_broadcast/latest');
      }
    },
  };
}

export interface ViewerConnection {
  disconnect: () => Promise<void>;
}

export async function connectFirestoreViewer(
  roomCode: string,
  callbacks: {
    onStream: (stream: MediaStream) => void;
    onEnded: () => void;
    onNotFound: () => void;
    onError: (err: unknown) => void;
  },
): Promise<ViewerConnection> {
  const normalizedCode = roomCode.trim().toUpperCase();
  const roomPath = `screen_rooms/${normalizedCode}`;
  const roomRef = doc(db, 'screen_rooms', normalizedCode);

  let roomSnap;
  try {
    roomSnap = await getDoc(roomRef);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, roomPath);
  }

  if (!roomSnap.exists() || roomSnap.data()?.status !== 'live') {
    callbacks.onNotFound();
    return { disconnect: async () => {} };
  }

  const viewerId = generatePeerId();
  const viewerDocPath = `screen_rooms/${normalizedCode}/viewers/${viewerId}`;
  const viewerRef = doc(db, 'screen_rooms', normalizedCode, 'viewers', viewerId);

  const pc = new RTCPeerConnection(ICE_SERVERS);
  const inboundStream = new MediaStream();
  let disconnected = false;
  let handledOffer = false;

  pc.ontrack = (event) => {
    if (event.streams && event.streams[0]) {
      callbacks.onStream(event.streams[0]);
    } else {
      inboundStream.addTrack(event.track);
      callbacks.onStream(inboundStream);
    }
  };

  const answerCandidatesRef = collection(
    db,
    'screen_rooms',
    normalizedCode,
    'viewers',
    viewerId,
    'answerCandidates',
  );
  const answerCandPath = `screen_rooms/${normalizedCode}/viewers/${viewerId}/answerCandidates`;

  pc.onicecandidate = (event) => {
    if (!event.candidate || disconnected) return;
    const candId = generatePeerId();
    const candJson = event.candidate.toJSON();
    void setDoc(doc(answerCandidatesRef, candId), {
      roomId: normalizedCode,
      viewerId,
      candidate: candJson.candidate || '',
      ...(candJson.sdpMid !== null && candJson.sdpMid !== undefined
        ? { sdpMid: candJson.sdpMid }
        : {}),
      ...(candJson.sdpMLineIndex !== null && candJson.sdpMLineIndex !== undefined
        ? { sdpMLineIndex: candJson.sdpMLineIndex }
        : {}),
      createdAt: serverTimestamp(),
    }).catch((err) => handleFirestoreError(err, OperationType.CREATE, `${answerCandPath}/${candId}`));
  };

  try {
    await setDoc(viewerRef, {
      roomId: normalizedCode,
      viewerId,
      status: 'waiting',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    pc.close();
    handleFirestoreError(err, OperationType.CREATE, viewerDocPath);
  }

  const unsubRoom = onSnapshot(
    roomRef,
    (snap) => {
      if (!snap.exists() || snap.data()?.status === 'ended') {
        callbacks.onEnded();
      }
    },
    (err) => {
      callbacks.onError(err);
      handleFirestoreError(err, OperationType.GET, roomPath);
    },
  );

  const offerCandidatesRef = collection(
    db,
    'screen_rooms',
    normalizedCode,
    'viewers',
    viewerId,
    'offerCandidates',
  );
  const offerCandPath = `screen_rooms/${normalizedCode}/viewers/${viewerId}/offerCandidates`;
  const offerCandidatesQuery = query(offerCandidatesRef, where('viewerId', '==', viewerId));

  const unsubOfferCands = onSnapshot(
    offerCandidatesQuery,
    (candSnap) => {
      for (const change of candSnap.docChanges()) {
        if (change.type === 'added') {
          const d = change.doc.data() as {
            candidate?: string;
            sdpMid?: string;
            sdpMLineIndex?: number;
          };
          if (d.candidate) {
            void pc
              .addIceCandidate(
                new RTCIceCandidate({
                  candidate: d.candidate,
                  sdpMid: d.sdpMid ?? null,
                  sdpMLineIndex: d.sdpMLineIndex ?? null,
                }),
              )
              .catch(() => {});
          }
        }
      }
    },
    (err) => handleFirestoreError(err, OperationType.LIST, offerCandPath),
  );

  const unsubViewer = onSnapshot(
    viewerRef,
    async (snap) => {
      if (disconnected || !snap.exists()) return;
      const data = snap.data() as { status?: string; offerSdp?: string };
      if (data.status === 'offered' && data.offerSdp && !handledOffer) {
        handledOffer = true;
        try {
          await pc.setRemoteDescription(
            new RTCSessionDescription({ type: 'offer', sdp: data.offerSdp }),
          );
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          await updateDoc(viewerRef, {
            answerSdp: answer.sdp || '',
            status: 'connected',
            updatedAt: serverTimestamp(),
          });
        } catch (err) {
          callbacks.onError(err);
        }
      }
    },
    (err) => {
      callbacks.onError(err);
      handleFirestoreError(err, OperationType.GET, viewerDocPath);
    },
  );

  return {
    disconnect: async () => {
      if (disconnected) return;
      disconnected = true;
      unsubRoom();
      unsubOfferCands();
      unsubViewer();
      pc.close();
      try {
        const latestRoom = await getDoc(roomRef);
        if (latestRoom.exists() && latestRoom.data()?.status === 'live') {
          await updateDoc(viewerRef, {
            status: 'closed',
            updatedAt: serverTimestamp(),
          });
        }
      } catch {
        // Room already ended
      }
    },
  };
}

export function subscribeLatestBroadcast(
  onUpdate: (data: { roomId: string; status: 'live' | 'ended' } | null) => void,
  onError?: (err: unknown) => void,
): Unsubscribe {
  const latestRef = doc(db, 'active_broadcast', 'latest');
  return onSnapshot(
    latestRef,
    (snap) => {
      if (!snap.exists()) {
        onUpdate(null);
        return;
      }
      const data = snap.data() as { roomId?: string; status?: 'live' | 'ended' };
      if (data.roomId && data.status) {
        onUpdate({ roomId: data.roomId, status: data.status });
      } else {
        onUpdate(null);
      }
    },
    (err) => {
      onError?.(err);
      handleFirestoreError(err, OperationType.GET, 'active_broadcast/latest');
    },
  );
}

export type CallSignalStatus = 'idle' | 'ringing' | 'accepted' | 'declined' | 'cancelled';

export interface CallSignalData {
  callId: string;
  status: CallSignalStatus;
}

export async function ringAppDevice(): Promise<string> {
  const callId = generatePeerId();
  const callRef = doc(db, 'call_signals', 'latest');
  try {
    await setDoc(callRef, {
      callId,
      status: 'ringing',
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'call_signals/latest');
  }
  return callId;
}

export async function updateCallSignal(callId: string, status: CallSignalStatus): Promise<void> {
  const callRef = doc(db, 'call_signals', 'latest');
  try {
    await setDoc(callRef, {
      callId,
      status,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'call_signals/latest');
  }
}

export function subscribeCallSignal(
  onUpdate: (data: CallSignalData | null) => void,
  onError?: (err: unknown) => void,
): Unsubscribe {
  const callRef = doc(db, 'call_signals', 'latest');
  return onSnapshot(
    callRef,
    (snap) => {
      if (!snap.exists()) {
        onUpdate(null);
        return;
      }
      const data = snap.data() as { callId?: string; status?: CallSignalStatus };
      if (data.callId && data.status) {
        onUpdate({ callId: data.callId, status: data.status });
      } else {
        onUpdate(null);
      }
    },
    (err) => {
      onError?.(err);
      handleFirestoreError(err, OperationType.GET, 'call_signals/latest');
    },
  );
}
