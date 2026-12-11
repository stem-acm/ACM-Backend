import { type Router as ExpressRouter, Router } from 'express';
import { z } from 'zod';
import { type AuthRequest, authMiddleware } from '@/middlewares/authMiddleware';
import { requirePermission } from '@/middlewares/permissionMiddleware';
import { auditLogQuerySchema } from '@/schemas/auditSchema';
import { checkinScheduleSchema } from '@/schemas/checkinScheduleSchema';
import { timezoneInputSchema } from '@/schemas/timezoneSchema';
import {
  FEATURES,
  getAllRolePolicies,
  getRolePolicy,
  ROLES,
  saveRolePolicy,
} from '@/services/accessService';
import { getTimezone, saveTimezone } from '@/services/appSettingsService';
import { getLogs } from '@/services/auditService';
import { getCheckinSchedule, saveCheckinSchedule } from '@/services/checkinScheduleService';
import { listUsers, updateUserAccess } from '@/services/userService';
import eventEmitter from '@/utils/eventEmitter';

const router: ExpressRouter = Router();
router.use(authMiddleware, requirePermission('settings.manage'));

const policySchema = z.object({
  active: z.boolean(),
  permissions: z
    .record(z.boolean())
    .refine(
      (value) => Object.keys(value).every((key) => (FEATURES as readonly string[]).includes(key)),
      'Unknown feature'
    ),
});

router.get('/roles', async (_req, res, next) => {
  try {
    res.json({ success: true, message: 'Role policies', data: await getAllRolePolicies() });
  } catch (error) {
    next(error);
  }
});

router.put('/roles/:role', async (req: AuthRequest, res, next) => {
  try {
    if (!req.user) {
      res.status(401).json({ success: false, message: 'Authentication required', data: null });
      return;
    }
    const role = z.enum(ROLES).safeParse(req.params.role);
    const input = policySchema.safeParse(req.body);
    if (!role.success || !input.success) {
      res.status(400).json({ success: false, message: 'Invalid role policy', data: null });
      return;
    }
    if (role.data === 'admin' && !input.data.active) {
      res
        .status(400)
        .json({ success: false, message: 'Admin role must remain active', data: null });
      return;
    }
    const existing = await getRolePolicy(role.data);
    const permissions = { ...existing.permissions, ...input.data.permissions };
    const saved = await saveRolePolicy(role.data, input.data.active, permissions, req.user);
    res.json({ success: true, message: 'Role policy updated', data: saved });
  } catch (error) {
    next(error);
  }
});

/**
 * @swagger
 * components:
 *   schemas:
 *     SettingsUser:
 *       type: object
 *       properties:
 *         id: { type: integer, example: 3 }
 *         username: { type: string, example: Rebecca }
 *         email: { type: string, example: rebecca@example.com }
 *         role: { type: string, enum: [admin, intern, volunteer, checkin] }
 *         active: { type: boolean }
 *         member:
 *           type: object
 *           nullable: true
 *           description: The member linked to the account, null for an account with no link
 *           properties:
 *             registrationNumber: { type: integer, example: 118 }
 *             firstName: { type: string, example: Rebecca }
 *             lastName: { type: string, nullable: true, example: Tata }
 *             photoUrl: { type: string, nullable: true, example: /uploads/members/3f1c2a.jpg }
 * /api/settings/users:
 *   get:
 *     summary: List the user accounts
 *     description: >
 *       The accounts in the order of their username, each with its linked member or null.
 *       Requires the settings.manage permission (admin role only).
 *     tags: [Settings]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Users
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 message: { type: string, example: Users }
 *                 data:
 *                   type: array
 *                   items: { $ref: '#/components/schemas/SettingsUser' }
 *       401: { description: Authentication required }
 *       403: { description: Access denied }
 * /api/settings/users/{id}:
 *   put:
 *     summary: Update the role, the status and the linked member of an account
 *     description: >
 *       Sets the role and the status of the account. memberId is optional: without it the link
 *       to a member is not changed, a registration number sets or changes the link, and null
 *       removes it. A member is linked to at most one account. A change of the role, of the
 *       status and of the link each write one audit log (user.role_changed,
 *       user.activation_changed, user.member_link_changed with memberId before and after).
 *       Requires the settings.manage permission (admin role only).
 *     tags: [Settings]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: integer }, description: User id }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [role, active]
 *             properties:
 *               role: { type: string, enum: [admin, intern, volunteer, checkin] }
 *               active: { type: boolean }
 *               memberId:
 *                 type: integer
 *                 nullable: true
 *                 example: 118
 *                 description: Registration number of the member to link, or null to remove the link
 *     responses:
 *       200:
 *         description: User access updated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 message: { type: string, example: User access updated }
 *                 data: { $ref: '#/components/schemas/SettingsUser' }
 *       400: { description: 'Invalid user update, own admin access removed, or no other active admin' }
 *       401: { description: Authentication required }
 *       403: { description: Access denied }
 *       404: { description: User not found, or no member has this registration number (Member not found) }
 *       409: { description: The member is linked to another user (Member already linked to another account) }
 */
router.get('/users', async (_req, res, next) => {
  try {
    res.json({ success: true, message: 'Users', data: await listUsers() });
  } catch (error) {
    next(error);
  }
});

const updateUserSchema = z.object({
  role: z.enum(ROLES),
  active: z.boolean(),
  memberId: z.number().int().positive().nullable().optional(),
});

const USER_ACCESS_ERRORS: Record<string, number> = {
  'User not found': 404,
  'Member not found': 404,
  'Member already linked to another account': 409,
  'You cannot remove your own admin access': 400,
  'At least one active admin is required': 400,
};

router.put('/users/:id', async (req: AuthRequest, res, next) => {
  try {
    const id = Number(req.params.id);
    const input = updateUserSchema.safeParse(req.body);
    if (!Number.isSafeInteger(id) || id < 1 || !input.success) {
      res.status(400).json({ success: false, message: 'Invalid user update', data: null });
      return;
    }
    if (!req.user) {
      res.status(401).json({ success: false, message: 'Authentication required', data: null });
      return;
    }
    const updated = await updateUserAccess(id, input.data, req.user);
    res.json({ success: true, message: 'User access updated', data: updated });
  } catch (error) {
    const status = error instanceof Error ? USER_ACCESS_ERRORS[error.message] : undefined;
    if (status && error instanceof Error) {
      res.status(status).json({ success: false, message: error.message, data: null });
      return;
    }
    next(error);
  }
});

/**
 * @swagger
 * /api/settings/checkin-schedule:
 *   get:
 *     summary: Get the check-in schedule
 *     description: >
 *       The open days and the check-in slots of each day. Times are in the time zone of the
 *       app (GET /api/settings/timezone).
 *       Requires the settings.manage permission (admin role only).
 *     tags: [Settings]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Check-in schedule
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 message: { type: string, example: Check-in schedule }
 *                 data: { $ref: '#/components/schemas/CheckinSchedule' }
 *       401: { description: Authentication required }
 *       403: { description: Access denied }
 *   put:
 *     summary: Update the check-in schedule
 *     description: >
 *       Replaces the whole schedule (the 7 days). Times are HH:mm in the time zone of the app, a slot
 *       ends after it starts, the slots of a day do not overlap, and an open day has at least
 *       one slot. A closed day is stored without slots. A change writes one
 *       checkin_schedule.updated audit log. Requires the settings.manage permission (admin role only).
 *     tags: [Settings]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/CheckinSchedule' }
 *     responses:
 *       200:
 *         description: Check-in schedule updated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 message: { type: string, example: Check-in schedule updated }
 *                 data: { $ref: '#/components/schemas/CheckinSchedule' }
 *       401: { description: Authentication required }
 *       403: { description: Access denied }
 *       422: { description: Invalid schedule, with one error for each wrong field }
 */
router.get('/checkin-schedule', async (_req, res, next) => {
  try {
    res.json({ success: true, message: 'Check-in schedule', data: await getCheckinSchedule() });
  } catch (error) {
    next(error);
  }
});

router.put('/checkin-schedule', async (req: AuthRequest, res, next) => {
  try {
    if (!req.user) {
      res.status(401).json({ success: false, message: 'Authentication required', data: null });
      return;
    }
    const input = checkinScheduleSchema.safeParse(req.body);
    if (!input.success) {
      res.status(422).json({
        success: false,
        message: input.error.issues.map((issue) => issue.message).join(','),
        data: {
          errors: input.error.issues.map((issue) => ({
            field: issue.path.join('.'),
            message: issue.message,
          })),
        },
      });
      return;
    }
    const saved = await saveCheckinSchedule(input.data, req.user);
    // The kiosks read the schedule again at once instead of waiting for their next poll.
    eventEmitter.scheduleEmitter.emitSchedule();
    res.json({ success: true, message: 'Check-in schedule updated', data: saved });
  } catch (error) {
    next(error);
  }
});

/**
 * @swagger
 * /api/settings/timezone:
 *   get:
 *     summary: Get the time zone of the app
 *     description: >
 *       The IANA time zone in which the check-in times and the opening hours are read.
 *       Requires the settings.manage permission (admin role only).
 *     tags: [Settings]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Time zone
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 message: { type: string, example: Time zone }
 *                 data:
 *                   type: object
 *                   properties:
 *                     timezone: { type: string, example: Indian/Antananarivo }
 *       401: { description: Authentication required }
 *       403: { description: Access denied }
 *   put:
 *     summary: Update the time zone of the app
 *     description: >
 *       Sets the IANA time zone (for example Indian/Antananarivo or UTC). A change writes one
 *       timezone.updated audit log. Requires the settings.manage permission (admin role only).
 *     tags: [Settings]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [timezone]
 *             properties:
 *               timezone: { type: string, example: Indian/Antananarivo }
 *     responses:
 *       200:
 *         description: Time zone updated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 message: { type: string, example: Time zone updated }
 *                 data:
 *                   type: object
 *                   properties:
 *                     timezone: { type: string, example: Indian/Antananarivo }
 *       401: { description: Authentication required }
 *       403: { description: Access denied }
 *       422: { description: 'Unknown time zone, with the error on the field timezone' }
 */
router.get('/timezone', async (_req, res, next) => {
  try {
    res.json({ success: true, message: 'Time zone', data: { timezone: await getTimezone() } });
  } catch (error) {
    next(error);
  }
});

router.put('/timezone', async (req: AuthRequest, res, next) => {
  try {
    if (!req.user) {
      res.status(401).json({ success: false, message: 'Authentication required', data: null });
      return;
    }
    const input = timezoneInputSchema.safeParse(req.body);
    if (!input.success) {
      res.status(422).json({
        success: false,
        message: input.error.issues.map((issue) => issue.message).join(','),
        data: {
          errors: input.error.issues.map((issue) => ({
            field: issue.path.join('.'),
            message: issue.message,
          })),
        },
      });
      return;
    }
    const timezone = await saveTimezone(input.data.timezone, req.user);
    // The opening hours are read in this zone: the kiosks must read the schedule again.
    eventEmitter.scheduleEmitter.emitSchedule();
    res.json({ success: true, message: 'Time zone updated', data: { timezone } });
  } catch (error) {
    next(error);
  }
});

/**
 * @swagger
 * /api/settings/logs:
 *   get:
 *     summary: List audit logs
 *     description: >
 *       One row for each logged insert, update and delete, newest first.
 *       Requires the settings.manage permission (admin role only).
 *     tags: [Settings]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 25, maximum: 100 } }
 *       - { in: query, name: type, schema: { type: string, example: member.updated }, description: One log type }
 *       - { in: query, name: entity, schema: { type: string, enum: [users, role_policies, members, activities, checkins, volunteers, book_loans, app_settings, visitor_badges] } }
 *       - { in: query, name: actorId, schema: { type: integer }, description: Id of the user that made the change }
 *       - { in: query, name: from, schema: { type: string, example: '2026-11-01' }, description: 'Start of the period: a day (YYYY-MM-DD) or an ISO 8601 date-time' }
 *       - { in: query, name: to, schema: { type: string, example: '2026-11-13' }, description: 'End of the period, included: a day (YYYY-MM-DD) or an ISO 8601 date-time' }
 *       - { in: query, name: search, schema: { type: string }, description: Text in the record label or in the username of the actor }
 *     responses:
 *       200: { description: Audit logs retrieved }
 *       401: { description: Authentication required }
 *       403: { description: Access denied }
 *       422: { description: Invalid query parameters }
 */
router.get('/logs', async (req, res, next) => {
  try {
    const query = auditLogQuerySchema.safeParse(req.query);
    if (!query.success) {
      res.status(422).json({
        success: false,
        message: query.error.issues.map((issue) => issue.message).join(','),
        data: {
          errors: query.error.issues.map((issue) => ({
            field: issue.path.join('.'),
            message: issue.message,
          })),
        },
      });
      return;
    }
    const result = await getLogs(query.data);
    res.json({
      success: true,
      message: 'Audit logs',
      data: result.data,
      pagination: result.pagination,
    });
  } catch (error) {
    next(error);
  }
});

export default router;
