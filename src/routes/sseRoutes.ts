import { eq } from 'drizzle-orm';
import type { Router as ExpressRouter, Request, Response } from 'express';
import { Router } from 'express';
import { db } from '@/db/drizzle';
import { users } from '@/db/schema';
import type { AuthRequest } from '@/middlewares/authMiddleware';
import { authMiddleware } from '@/middlewares/authMiddleware';
import { requireAnyPermission, requirePermission } from '@/middlewares/permissionMiddleware';
import { type Feature, getRolePolicy, type Permissions, type Role } from '@/services/accessService';
import { type InRoomSource, toInRoomItem } from '@/services/checkinService';
import eventEmitter from '@/utils/eventEmitter';
import logger from '@/utils/logger';
import { isSessionCurrent } from '@/utils/sessionUtils';

const router: ExpressRouter = Router();

/**
 * The permissions of the user of an open stream, read again for each event, or `null` when the
 * account or the role is inactive, the session has ended, or the role has none of `features`.
 */
async function streamPermissions(req: Request, features: Feature[]): Promise<Permissions | null> {
  const id = (req as AuthRequest).user?.id;
  if (!id) return null;
  const [user] = await db
    .select({ role: users.role, active: users.active })
    .from(users)
    .where(eq(users.id, id))
    .limit(1);
  if (!user?.active) return null;
  // A stream opened before the daily reset of its role closes at the reset.
  if (!isSessionCurrent(user.role, (req as AuthRequest).tokenIssuedAt)) return null;
  const policy = await getRolePolicy(user.role as Role);
  if (!policy.active || !features.some((feature) => policy.permissions[feature])) return null;
  return policy.permissions;
}

const CHECKIN_STREAM_FEATURES: Feature[] = ['checkins.view', 'checkins.verify'];
const SCHEDULE_STREAM_FEATURES: Feature[] = ['checkins.create', 'checkins.verify'];

/**
 * @swagger
 * /api/sse/checkins:
 *   get:
 *     summary: Server-Sent Events endpoint for real-time check-in updates
 *     description: >
 *       Requires the checkins.view or the checkins.verify permission. A user with checkins.view
 *       receives the full check-in with the member and activity rows. A user with only
 *       checkins.verify receives the reduced check-in of GET /api/checkins/in-room. The
 *       permission is checked again before each event and each heartbeat; the stream closes
 *       when it is removed.
 *     tags: [SSE]
 *     responses:
 *       200:
 *         description: SSE stream established
 *         content:
 *           text/event-stream:
 *             schema:
 *               type: string
 */
router.get(
  '/checkins',
  authMiddleware,
  requireAnyPermission(...CHECKIN_STREAM_FEATURES),
  (req: Request, res: Response) => {
    // Set headers for SSE
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('Access-Control-Allow-Origin', '*');

    logger.info('SSE: New client connected');

    // Send initial connection message
    res.write('data: {"type":"connected"}\n\n');

    // Create event handler for new check-ins
    const checkinHandler = async (checkin: unknown) => {
      try {
        const permissions = await streamPermissions(req, CHECKIN_STREAM_FEATURES);
        if (!permissions) {
          res.end();
          return;
        }
        const event = permissions['checkins.view']
          ? checkin
          : toInRoomItem(checkin as InRoomSource);
        const data = JSON.stringify({ type: 'new-checkin', data: event });
        res.write(`data: ${data}\n\n`);
        logger.info('SSE: Sent new check-in event to client', { checkin });
      } catch (error) {
        logger.error('SSE: Error sending check-in event', error);
      }
    };

    // Register the event handler
    eventEmitter.checkinEmitter.onCheckin(checkinHandler);
    logger.info('SSE: Registered checkin event handler');

    // Handle client disconnect
    res.on('close', () => {
      eventEmitter.checkinEmitter.removeCheckinListener(checkinHandler);
      logger.info('SSE: Client disconnected, removed event handler');
      res.end();
    });

    // Send heartbeat every 30 seconds to keep connection alive
    const heartbeat = setInterval(async () => {
      try {
        if (!(await streamPermissions(req, CHECKIN_STREAM_FEATURES))) {
          res.end();
          return;
        }
        res.write(':heartbeat\n\n');
      } catch {
        res.end();
      }
    }, 30000);

    res.on('close', () => {
      clearInterval(heartbeat);
    });
  }
);

/**
 * @swagger
 * /api/sse/schedule:
 *   get:
 *     summary: Server-Sent Events endpoint for check-in schedule updates
 *     description: >
 *       Requires the checkins.create or the checkins.verify permission. Sends one
 *       schedule-updated event when an admin saves the check-in schedule or the time zone in
 *       Settings, so that the kiosk reads GET /api/checkins/schedule again at once. The
 *       permission is checked again before each event and each heartbeat; the stream closes
 *       when it is removed.
 *     tags: [SSE]
 *     responses:
 *       200:
 *         description: SSE stream established
 *         content:
 *           text/event-stream:
 *             schema:
 *               type: string
 */
router.get(
  '/schedule',
  authMiddleware,
  requireAnyPermission(...SCHEDULE_STREAM_FEATURES),
  (req: Request, res: Response) => {
    // Set headers for SSE
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('Access-Control-Allow-Origin', '*');

    logger.info('SSE: New schedule client connected');

    // Send initial connection message
    res.write('data: {"type":"connected"}\n\n');

    // Tell the kiosk to read the schedule again: the event needs no data, since the existing
    // GET /api/checkins/schedule returns the schedule and the time zone.
    const scheduleHandler = async () => {
      try {
        if (!(await streamPermissions(req, SCHEDULE_STREAM_FEATURES))) {
          res.end();
          return;
        }
        res.write('data: {"type":"schedule-updated"}\n\n');
        logger.info('SSE: Sent schedule update event to client');
      } catch (error) {
        logger.error('SSE: Error sending schedule event', error);
      }
    };

    eventEmitter.scheduleEmitter.onSchedule(scheduleHandler);

    const heartbeat = setInterval(async () => {
      try {
        if (!(await streamPermissions(req, SCHEDULE_STREAM_FEATURES))) {
          res.end();
          return;
        }
        res.write(':heartbeat\n\n');
      } catch {
        res.end();
      }
    }, 30000);

    res.on('close', () => {
      eventEmitter.scheduleEmitter.removeScheduleListener(scheduleHandler);
      clearInterval(heartbeat);
      logger.info('SSE: Schedule client disconnected, removed event handler');
      res.end();
    });
  }
);

/**
 * @swagger
 * /api/sse/activities:
 *   get:
 *     summary: Server-Sent Events endpoint for real-time activity updates
 *     description: >
 *       Requires the activities.view permission. Sends `new-activity` with the activity when an
 *       active activity is created, and `activity-updated` with the activity when one is
 *       updated, including when it is activated or deactivated (`isActive`) and when it starts
 *       or stops accepting visitors (`acceptsVisitors`).
 *     tags: [SSE]
 *     responses:
 *       200:
 *         description: SSE stream established
 *         content:
 *           text/event-stream:
 *             schema:
 *               type: string
 */
router.get(
  '/activities',
  authMiddleware,
  requirePermission('activities.view'),
  (req: Request, res: Response) => {
    // Set headers for SSE
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('Access-Control-Allow-Origin', '*');

    logger.info('SSE: New client connected');

    // Send initial connection message
    res.write('data: {"type":"connected"}\n\n');

    // Create event handler for new activities
    const activityHandler = async (activity: unknown) => {
      try {
        if (!(await streamPermissions(req, ['activities.view']))) {
          res.end();
          return;
        }
        const data = JSON.stringify({ type: 'new-activity', data: activity });
        res.write(`data: ${data}\n\n`);
        logger.info('SSE: Sent new activity event to client', { activity });
      } catch (error) {
        logger.error('SSE: Error sending activity event', error);
      }
    };

    // A changed activity: its fields or its active status (#92).
    const activityUpdatedHandler = async (activity: unknown) => {
      try {
        if (!(await streamPermissions(req, ['activities.view']))) {
          res.end();
          return;
        }
        const data = JSON.stringify({ type: 'activity-updated', data: activity });
        res.write(`data: ${data}\n\n`);
      } catch (error) {
        logger.error('SSE: Error sending activity update event', error);
      }
    };

    // Register the event handlers
    eventEmitter.activityEmitter.onActivity(activityHandler);
    eventEmitter.activityEmitter.onActivityUpdated(activityUpdatedHandler);
    logger.info('SSE: Registered activity event handler');

    // Handle client disconnect
    res.on('close', () => {
      eventEmitter.activityEmitter.removeActivityListener(activityHandler);
      eventEmitter.activityEmitter.removeActivityUpdatedListener(activityUpdatedHandler);
      logger.info('SSE: Client disconnected, removed event handler');
      res.end();
    });

    // Send heartbeat every 30 seconds to keep connection alive
    const heartbeat = setInterval(async () => {
      try {
        if (!(await streamPermissions(req, ['activities.view']))) {
          res.end();
          return;
        }
        res.write(':heartbeat\n\n');
      } catch {
        res.end();
      }
    }, 30000);

    res.on('close', () => {
      clearInterval(heartbeat);
    });
  }
);

export default router;
