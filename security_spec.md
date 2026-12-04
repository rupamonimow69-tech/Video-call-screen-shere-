# Firestore Security Specification

## 1. Data Invariants
1. A `ScreenRoom` document ID must be an exact 6-character uppercase code (`^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$`) and match `roomCode`.
2. A `ScreenRoom` starts in `status: "live"` with `createdAt == request.time` and `updatedAt == request.time`, and once `status == "ended"`, no further updates are permitted (terminal state lock).
3. `/screen_rooms` cannot be listed (`allow list` is denied); viewers must know the 6-character code or read the single fixed pointer `/active_broadcast/latest`.
4. `/active_broadcast/latest` can only reference an existing `ScreenRoom` document and only accepts `{ roomId, broadcasterId, status, updatedAt }`.
5. `RoomViewer` documents inside `/screen_rooms/{roomId}/viewers/{viewerId}` require the parent `ScreenRoom` to exist and be `live` (`Master Gate`), and `roomId` + `viewerId` fields must match the path variables.
6. Every `IceCandidate` document in `offerCandidates` or `answerCandidates` requires the parent `ScreenRoom` to be `live` and the parent `RoomViewer` to exist, with strict string size caps (`<= 2048`).
7. Shadow fields, oversized payloads, invalid types, and client-forged timestamps are rejected across all collections.

## 2. Adversarial Payloads ("Dirty Dozen")
1. **Oversized Room ID**: `doc(db, 'screen_rooms', 'A'.repeat(200))` -> `PERMISSION_DENIED` (fails `isValidRoomId`).
2. **Shadow Field on Room Create**: `{ roomCode: 'K7M3P9', broadcasterId: 'abc12345', status: 'live', admin: true, createdAt: serverTimestamp(), updatedAt: serverTimestamp() }` -> `PERMISSION_DENIED` (fails `hasOnly`).
3. **Forged Timestamp on Room Create**: `{ roomCode: 'K7M3P9', broadcasterId: 'abc12345', status: 'live', createdAt: new Date(0), updatedAt: serverTimestamp() }` -> `PERMISSION_DENIED` (fails `createdAt == request.time`).
4. **Update Ended Room (Terminal Lock)**: Updating `screen_rooms/K7M3P9` back to `'live'` after `status == 'ended'` -> `PERMISSION_DENIED`.
5. **Mutating Immutable Broadcaster ID**: Changing `broadcasterId` on room update -> `PERMISSION_DENIED`.
6. **Collection List Scrape on Rooms**: `getDocs(collection(db, 'screen_rooms'))` -> `PERMISSION_DENIED`.
7. **Orphaned Pointer in ActiveBroadcast**: Writing `/active_broadcast/latest` pointing to non-existent `roomId: 'ZZZZZZ'` -> `PERMISSION_DENIED` (`exists()` fails).
8. **Arbitrary Doc ID in ActiveBroadcast**: Writing `/active_broadcast/other` -> `PERMISSION_DENIED`.
9. **Orphaned Viewer in Ended Room**: Creating `screen_rooms/ENDED1/viewers/viewer01` when room status is `'ended'` -> `PERMISSION_DENIED` (`Master Gate` fails).
10. **Oversized SDP Offer Injection**: Updating `offerSdp` with a 100KB string -> `PERMISSION_DENIED` (`offerSdp.size() <= 65536` fails).
11. **Skipped Handshake State on Viewer Create**: Creating viewer directly with `status: 'connected'` and `answerSdp` -> `PERMISSION_DENIED`.
12. **Oversized ICE Candidate Injection**: Creating candidate with 5KB `candidate` string -> `PERMISSION_DENIED`.
