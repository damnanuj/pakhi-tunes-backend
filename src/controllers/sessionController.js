import ActiveSession, { sessionExpiryDate } from '../models/ActiveSession.js';
import User from '../models/User.js';
import mongoose from 'mongoose';
import { terminateSession } from '../services/sessionLifecycleService.js';
import { success } from '../utils/apiResponse.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { randomRoomCode } from '../utils/roomCode.js';

const DEFAULT_RADIUS_METERS = 500;
const MAX_RADIUS_METERS = 5000;
const ROOM_CODE_ATTEMPTS = 5;
const DUPLICATE_KEY = 11000;
const NEARBY_FRESH_MS = 15_000;

function parseCoordinates(lat, lng) {
  const latitude = parseFloat(lat);
  const longitude = parseFloat(lng);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    throw new AppError('Valid lat and lng query parameters are required', 400);
  }
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    throw new AppError('Invalid coordinates', 400);
  }
  return { latitude, longitude };
}

function parseRadius(radius) {
  const parsed = parseInt(radius, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_RADIUS_METERS;
  }
  return Math.min(parsed, MAX_RADIUS_METERS);
}

export const upsertSession = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user.id).select('name avatar discoverable').lean();
  if (!user) throw new AppError('User not found', 404);
  if (!user.discoverable) {
    throw new AppError('Enable nearby listening in your profile to host a session', 403);
  }

  const {
    trackId,
    trackTitle,
    trackArtist,
    trackArtwork,
    trackUri,
    trackDuration,
    playing,
    positionMs,
    latitude,
    longitude,
  } = req.body;

  if (!trackId) throw new AppError('trackId is required', 400);
  const { latitude: lat, longitude: lng } = parseCoordinates(latitude, longitude);

  const session = await ActiveSession.findOneAndUpdate(
    { hostId: req.user.id },
    {
      $set: {
        hostId: req.user.id,
        hostName: user.name,
        hostAvatar: user.avatar ?? null,
        trackId,
        trackTitle: trackTitle ?? '',
        trackArtist: trackArtist ?? '',
        trackArtwork: trackArtwork ?? '',
        trackUri: trackUri ?? '',
        trackDuration: Number(trackDuration) || 0,
        playing: playing !== false,
        positionMs: Math.max(0, Number(positionMs) || 0),
        positionAt: new Date(),
        visibility: 'nearby',
        hostConnected: false,
        hostLastSeenAt: new Date(),
        expiresAt: sessionExpiryDate(),
        location: {
          type: 'Point',
          coordinates: [lng, lat],
        },
      },
      $unset: { roomCode: 1 },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );

  success(res, { session: session.toPublicObject() }, 200);
});

/** What the host is playing while creating the room; nothing at all is fine too. */
function readPlayback(body) {
  const hasTrack = Boolean(body.trackId);
  const text = (value) => (hasTrack ? (value ?? '') : '');
  return {
    trackId: text(body.trackId),
    trackTitle: text(body.trackTitle),
    trackArtist: text(body.trackArtist),
    trackArtwork: text(body.trackArtwork),
    trackUri: text(body.trackUri),
    trackDuration: hasTrack ? Number(body.trackDuration) || 0 : 0,
    playing: hasTrack && body.playing !== false,
    positionMs: hasTrack ? Math.max(0, Number(body.positionMs) || 0) : 0,
    positionAt: new Date(),
  };
}

export const createPrivateRoom = asyncHandler(async (req, res) => {
  const hostId = req.user.id;
  const [user, existing] = await Promise.all([
    User.findById(hostId).select('name avatar').lean(),
    ActiveSession.findOne({ hostId }).select('visibility roomCode').lean(),
  ]);
  if (!user) throw new AppError('User not found', 404);

  const now = new Date();
  const $set = {
    hostName: user.name,
    hostAvatar: user.avatar ?? null,
    ...readPlayback(req.body ?? {}),
    visibility: 'private',
    hostConnected: false,
    hostLastSeenAt: now,
    expiresAt: sessionExpiryDate(now.getTime()),
  };

  // Opening a room that is still there keeps its code, listeners and queue.
  const isReopening = existing?.visibility === 'private' && Boolean(existing.roomCode);
  if (!isReopening) Object.assign($set, { listeners: [], queue: [] });

  for (let attempt = 1; ; attempt += 1) {
    try {
      const session = await ActiveSession.findOneAndUpdate(
        { hostId },
        {
          $set: { ...$set, roomCode: isReopening ? existing.roomCode : randomRoomCode() },
          $unset: { location: 1 },
        },
        { upsert: true, new: true, setDefaultsOnInsert: false }
      );
      success(res, { session: session.toPublicObject() }, 200);
      return;
    } catch (error) {
      // → the code is taken: try another one
      if (error?.code !== DUPLICATE_KEY || attempt >= ROOM_CODE_ATTEMPTS) throw error;
    }
  }
});

export const getSessionByCode = asyncHandler(async (req, res) => {
  const code = String(req.params.code ?? '').trim();
  if (!/^\d{4}$/.test(code)) {
    throw new AppError('Room code must be a 4-digit number', 400);
  }

  const session = await ActiveSession.findOne({
    roomCode: code,
    visibility: 'private',
  });
  if (!session) {
    throw new AppError('Room not found', 404);
  }

  success(res, { session: session.toPublicObject() });
});

export const getNearbySessions = asyncHandler(async (req, res) => {
  const { latitude, longitude } = parseCoordinates(req.query.lat, req.query.lng);
  const radiusMeters = parseRadius(req.query.radius);

  const sessions = await ActiveSession.aggregate([
    {
      $geoNear: {
        near: { type: 'Point', coordinates: [longitude, latitude] },
        distanceField: 'distanceMeters',
        maxDistance: radiusMeters,
        spherical: true,
        query: {
          hostId: { $ne: new mongoose.Types.ObjectId(req.user.id) },
          visibility: { $ne: 'private' },
          // → a host's app reports every few seconds; older means it stopped
          updatedAt: { $gte: new Date(Date.now() - NEARBY_FRESH_MS) },
          'location.coordinates.0': { $exists: true },
        },
      },
    },
    // → $geoNear already returns the closest first
    { $limit: 50 },
    { $project: { queue: 0, 'listeners.avatar': 0 } },
  ]);

  const results = sessions.map((s) => ({
    id: s._id.toString(),
    hostId: s.hostId.toString(),
    hostName: s.hostName ?? 'Listener',
    hostAvatar: s.hostAvatar ?? null,
    trackId: s.trackId,
    trackTitle: s.trackTitle ?? '',
    trackArtist: s.trackArtist ?? '',
    trackArtwork: s.trackArtwork ?? '',
    trackUri: s.trackUri ?? '',
    trackDuration: s.trackDuration ?? 0,
    playing: s.playing,
    positionMs: s.positionMs,
    listenerCount: s.listeners?.length ?? 0,
    visibility: s.visibility ?? 'nearby',
    roomCode: s.roomCode ?? null,
    distanceMeters: Math.round(s.distanceMeters ?? 0),
    updatedAt: s.updatedAt,
  }));

  success(res, { sessions: results, radiusMeters });
});

export const deleteSession = asyncHandler(async (req, res) => {
  const session = await ActiveSession.findById(req.params.id).select('hostId').lean();

  // Idempotent: the socket host:stop path may have already ended and broadcast
  // this room, and clients call REST as a fallback.
  if (!session) {
    success(res, { stopped: true, alreadyStopped: true });
    return;
  }

  if (session.hostId.toString() !== req.user.id) {
    throw new AppError('Only the host can stop this session', 403);
  }

  await terminateSession(session._id, { source: 'rest' });
  success(res, { stopped: true });
});

/** Older apps report a nearby host's position here; newer ones use the socket. */
export const updateSessionPosition = asyncHandler(async (req, res) => {
  const session = await ActiveSession.findById(req.params.id);
  if (!session) throw new AppError('Session not found', 404);
  if (session.hostId.toString() !== req.user.id) {
    throw new AppError('Only the host can update this session', 403);
  }

  // Private rooms are kept up to date over the socket only.
  if (session.visibility !== 'private') {
    const { positionMs, playing, latitude, longitude, trackId } = req.body;
    if (positionMs !== undefined) {
      session.positionMs = Math.max(0, Number(positionMs) || 0);
      session.positionAt = new Date();
    }
    if (playing !== undefined) session.playing = Boolean(playing);
    if (trackId) session.trackId = trackId;
    if (latitude !== undefined && longitude !== undefined) {
      const coords = parseCoordinates(latitude, longitude);
      session.location = {
        type: 'Point',
        coordinates: [coords.longitude, coords.latitude],
      };
    }
    await session.save();
  }

  success(res, { session: session.toPublicObject() });
});

export const getMySession = asyncHandler(async (req, res) => {
  const session = await ActiveSession.findOne({ hostId: req.user.id });
  if (!session) {
    success(res, { session: null });
    return;
  }
  success(res, { session: session.toPublicObject() });
});
