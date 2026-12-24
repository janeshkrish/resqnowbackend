import { Server } from "socket.io";
import { verifyLoginToken } from "./loginToken.js";
import { isOriginAllowed } from "../config/network.js";
import { getPool } from "../db.js";
import { notificationService } from "./notificationService.js";
import { logLiveTrackingDiagnostic } from './liveTrackingDiagnostics.js';
import { validateCredentialSession } from './credentialSessions.js';
import { signSocketPayloads } from './uploadLinks.js';

export const ADMIN_ROOM = 'admins';

function resolveSocketToken(handshake = {}) {
  const authToken = handshake?.auth?.token;
  if (typeof authToken === 'string' && authToken.trim()) return authToken.trim();

  const authorization = String(handshake?.headers?.authorization || '').trim();
  return authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
}

export class SocketAuthError extends Error {
  constructor(message = 'Unauthorized') {
    super(message);
    this.name = 'SocketAuthError';
    this.code = 'UNAUTHENTICATED';
  }
}

export function authenticateSocketToken(token) {
  if (!token || typeof token !== 'string') throw new SocketAuthError();

  try {
    const { payload, role } = verifyLoginToken(token);
    const id = payload?.id ?? payload?.userId ?? payload?.technicianId ?? payload?.email;
    if (!id) throw new SocketAuthError();
    // A temporary-password login cannot receive jobs: it may only choose a new password.
    if (payload?.pwc) throw new SocketAuthError();
    return {
      id: String(id),
      email: String(payload?.email || ''),
      role,
      sessionVersion: payload.sv ?? 0,
    };
  } catch (error) {
    if (error instanceof SocketAuthError) throw error;
    throw new SocketAuthError();
  }
}

export function createSocketAccessControl({ getPool: resolvePool = getPool } = {}) {
  if (typeof resolvePool !== 'function') throw new TypeError('getPool must be a function.');

  return {
    async canSubscribeToRequest(identity, requestId) {
      return Boolean(await this.getTrackingRequest(identity, requestId));
    },

    async getTrackingRequest(identity, requestId) {
      if (!identity?.id || !requestId || !['user', 'admin'].includes(identity.role)) return null;

      const pool = await resolvePool();
      const isAdmin = identity.role === 'admin';
      const [rows] = await pool.execute(
        isAdmin
          ? `SELECT id, technician_id FROM service_requests WHERE id = ? LIMIT 1`
          : `SELECT id, technician_id FROM service_requests WHERE id = ? AND user_id = ? LIMIT 1`,
        isAdmin ? [requestId] : [requestId, identity.id],
      );
      const request = rows?.[0];
      if (!request) return null;
      return {
        requestId: String(request.id),
        technicianId: request.technician_id == null ? null : String(request.technician_id),
      };
    },
  };
}

export class SocketService {
  constructor() {
    this.io = null;
    this.activeTechnicians = new Map();
    this.pushes = new Set();
  }

  /**
   * For a process without an HTTP server (workers/dispatchWorker.js): its events go through Redis to the
   * API servers, which hold everybody's connection. Without this, nothing it sends would arrive.
   */
  startSending({ socketAdapter }) {
    this.io = new Server();
    this.io.adapter(socketAdapter);
    signSocketPayloads(this.io);
  }

  init(httpServer, {
    accessControl = createSocketAccessControl(),
    trackingIngestion = null,
    socketAdapter = null,
    onTrackingAccepted = null,
    isReady = () => true,
    validateSession = validateCredentialSession,
    // Access that is taken away closes the connection at once (revokeSessions); this check is the safety net,
    // so an app that is only open costs one small query a minute (LOAD-009).
    sessionCheckIntervalMs = 60_000,
  } = {}) {
    this.accessControl = accessControl;
    this.trackingIngestion = trackingIngestion;
    this.onTrackingAccepted = typeof onTrackingAccepted === 'function'
      ? onTrackingAccepted
      : ({ location }) => this.publishTrackingLocation(location);
    this.io = new Server(httpServer, {
      cors: {
        origin: (origin, callback) => {
          if (isOriginAllowed(origin)) return callback(null, true);
          return callback(new Error(`CORS policy violation for origin: ${origin}`));
        },
        methods: ["GET", "POST"],
        credentials: true,
        allowedHeaders: ["Authorization", "Content-Type"],
      },
    });
    if (socketAdapter) this.io.adapter(socketAdapter);
    // Job alerts and request updates carry photo/voice links: sign them like REST responses.
    signSocketPayloads(this.io);

    this.io.use(async (socket, next) => {
      if (!isReady()) return next(new Error('Database initialization is in progress. Retry shortly.'));
      try {
        socket.data.identity = authenticateSocketToken(resolveSocketToken(socket.handshake));
        await validateSession(socket.data.identity);
        next();
      } catch (error) {
        next(new Error(error instanceof SocketAuthError || error.statusCode === 401 ? 'Unauthorized' : 'Socket authentication failed'));
      }
    });

    this.io.on("connection", (socket) => {
      const identity = socket.data.identity;
      socket.join(`session_${identity.role}_${identity.id}`);
      const checkSession = async () => {
        try { await validateSession(identity); return true; }
        catch (error) {
          // A database that is busy for a moment must not disconnect everybody.
          if (error?.statusCode !== 503) socket.disconnect(true);
          return false;
        }
      };
      socket.use(async (_packet, next) => {
        if (await checkSession()) next();
        else next(new Error('Unauthorized'));
      });
      const sessionTimer = setInterval(() => { void checkSession(); }, sessionCheckIntervalMs);
      sessionTimer.unref?.();
      socket.once('disconnect', () => clearInterval(sessionTimer));
      console.log(`[Socket] connected ${socket.id}`);
      // Admin screens get admin events; customers' and technicians' apps never do.
      if (socket.data.identity?.role === 'admin') socket.join(ADMIN_ROOM);
      logLiveTrackingDiagnostic('[RT-BACKEND-IN]', 'socket_connected', {
        socketId: socket.id,
        role: socket.data.identity?.role || null,
        identityId: socket.data.identity?.id || null,
      });

      socket.on("join_technician_room", (technicianId, acknowledgement = () => {}) => {
        const identity = socket.data.identity;
        const id = String(technicianId || '');
        if (identity?.role !== 'technician' || !id || id !== String(identity.id)) {
          acknowledgement({ ok: false, code: 'FORBIDDEN' });
          return;
        }
        this.activeTechnicians.set(id, socket.id);
        socket.join(`technician_${id}`);
        acknowledgement({ ok: true });
      });

      socket.on("join_user_room", (userId, acknowledgement = () => {}) => {
        const identity = socket.data.identity;
        const id = String(userId || '');
        if (identity?.role !== 'user' || !id || id !== String(identity.id)) {
          acknowledgement({ ok: false, code: 'FORBIDDEN' });
          return;
        }
        socket.join(`user_${id}`);
        acknowledgement({ ok: true });
      });

      const subscribeToRequest = async (requestId, acknowledgement = () => {}) => {
        try {
          const normalizedRequestId = String(requestId || '');
          const trackingRequest = normalizedRequestId
            ? await this.accessControl.getTrackingRequest(socket.data.identity, normalizedRequestId)
            : null;
          if (!trackingRequest) {
            logLiveTrackingDiagnostic('[RT-BACKEND-IN]', 'subscription_rejected', {
              socketId: socket.id,
              role: socket.data.identity?.role || null,
              identityId: socket.data.identity?.id || null,
              requestId: normalizedRequestId,
              code: 'FORBIDDEN',
            });
            acknowledgement({ ok: false, code: 'FORBIDDEN' });
            return;
          }
          const room = `request_${normalizedRequestId}`;
          socket.join(room);
          let location = null;
          if (this.trackingIngestion && trackingRequest.technicianId) {
            location = await this.trackingIngestion.getRecoverySnapshot({
              technicianId: trackingRequest.technicianId,
              requestId: normalizedRequestId,
            });
          }
          logLiveTrackingDiagnostic('[RT-BACKEND-IN]', 'subscription_accepted', {
            socketId: socket.id,
            role: socket.data.identity?.role || null,
            identityId: socket.data.identity?.id || null,
            requestId: normalizedRequestId,
            room,
            recoverySequenceId: location?.sequenceId ?? null,
          });
          acknowledgement({ ok: true, location });
        } catch {
          acknowledgement({ ok: false, code: 'STORE_UNAVAILABLE' });
        }
      };

      socket.on("join_request_room", subscribeToRequest);
      socket.on("tracking:subscribe:v1", ({ requestId } = {}, acknowledgement = () => {}) => {
        void subscribeToRequest(requestId, acknowledgement);
      });

      socket.on("tracking:location:v1", (data = {}, acknowledgement = () => {}) => {
        logLiveTrackingDiagnostic('[RT-BACKEND-IN]', 'location_received', {
          socketId: socket.id,
          role: socket.data.identity?.role || null,
          technicianId: socket.data.identity?.id || null,
          requestId: data?.jobId ?? data?.requestId ?? null,
          sequenceId: data?.sequenceId ?? null,
          lat: data?.lat ?? null,
          lng: data?.lng ?? null,
          recordedAt: data?.recordedAt ?? null,
        });
        if (!this.trackingIngestion) {
          acknowledgement({ ok: false, code: 'STORE_UNAVAILABLE' });
          return;
        }
        void this.trackingIngestion.ingest({
          identity: socket.data.identity,
          payload: data,
          source: 'socket',
        }).then(async (result) => {
          logLiveTrackingDiagnostic('[RT-BACKEND-IN]', result.ok ? 'location_accepted' : 'location_rejected', {
            socketId: socket.id,
            technicianId: socket.data.identity?.id || null,
            requestId: result.location?.requestId ?? data?.jobId ?? null,
            sequenceId: result.location?.sequenceId ?? data?.sequenceId ?? null,
            code: result.code ?? null,
          });
          if (result.ok) await this.publishAcceptedTracking(result);
          acknowledgement(result);
        }).catch((error) => {
          logLiveTrackingDiagnostic('[RT-BACKEND-IN]', 'location_handler_failure', {
            socketId: socket.id,
            technicianId: socket.data.identity?.id || null,
            message: error?.message || String(error),
          });
          acknowledgement({ ok: false, code: 'STORE_UNAVAILABLE' });
        });
      });

      socket.on("disconnect", () => {
        for (const [technicianId, socketId] of this.activeTechnicians.entries()) {
          if (socketId === socket.id) {
            this.activeTechnicians.delete(technicianId);
            break;
          }
        }
      });
    });
  }

  revokeSessions(role, id) {
    this.io?.in(`session_${role}_${id}`).disconnectSockets(true);
  }

  notifyTechnician(technicianId, event, data) {
    if (!this.io || !technicianId) return;
    this.io.to(`technician_${String(technicianId)}`).emit(event, data);

    // Also send push notification
    this.push(technicianId, 'technician', event, data);
  }

  push(id, role, event, data) {
    const sending = notificationService.sendPushNotification(id, role, event, data).catch(err => {
      console.error("[SocketService] Push notification error:", err);
    }).finally(() => this.pushes.delete(sending));
    this.pushes.add(sending);
  }

  /** Push messages still on their way. A process that stops waits for them. */
  async pushesSent() {
    await Promise.all(this.pushes);
  }

  /** An event for this technician's open apps only; no push alert. */
  tellTechnician(technicianId, event, data) {
    if (!this.io || !technicianId) return;
    this.io.to(`technician_${String(technicianId)}`).emit(event, data);
  }

  notifyUser(userId, event, data) {
    if (!this.io || !userId) return;
    const room = `user_${String(userId)}`;
    this.io.to(room).emit(event, data);
    if (data?.requestId) {
      this.io.to(`request_${String(data.requestId)}`).emit(event, data);
    }

    // Also send push notification
    this.push(userId, 'user', event, data);
  }

  publishTechnicianLocation(data = {}, event = "location_update") {
    if (!this.io) return;
    const technicianId = data.technicianId ? String(data.technicianId) : null;
    if (!technicianId) return;

    this.io.to(`technician_${technicianId}`).emit("location_update", data);

    if (data.requestId) {
      this.io.to(`request_${String(data.requestId)}`).emit(event, data);
    }
  }

  publishTrackingLocation(location) {
    if (!this.io || !location?.requestId) return;
    const room = `request_${String(location.requestId)}`;
    const receivedAtMs = Date.parse(String(location.receivedAt ?? ''));
    logLiveTrackingDiagnostic('[RT-ROOM-EMIT]', 'room_emission', {
      room,
      requestId: String(location.requestId),
      technicianId: location.technicianId ?? null,
      sequenceId: location.sequenceId ?? null,
      lat: location.lat ?? null,
      lng: location.lng ?? null,
      roomSocketCount: this.io.sockets.adapter.rooms.get(room)?.size ?? null,
      receivedAt: location.receivedAt ?? null,
      backendToEmitMs: Number.isFinite(receivedAtMs) ? Date.now() - receivedAtMs : null,
      routeMetrics: location.durationMinutes != null,
    });
    this.io.to(room).emit('tracking:location:v1', location);
    this.io.to(room).emit('technician:location_update', location);
  }

  publishAcceptedTracking(result) {
    return Promise.resolve(this.onTrackingAccepted(result));
  }

  broadcast(event, data) {
    if (!this.io) return;
    this.io.emit(event, data);
  }

  /** Admin-only events (request changes, payments, alerts): sent to signed-in admins only. */
  notifyAdmins(event, data) {
    if (!this.io) return;
    this.io.to(ADMIN_ROOM).emit(event, data);
  }
}

export const socketService = new SocketService();

