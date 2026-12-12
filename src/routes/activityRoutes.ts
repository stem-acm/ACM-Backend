import { Router } from 'express';
import { create, getAll, getById, remove, update } from '@/controllers/activityController';
import { authMiddleware } from '@/middlewares/authMiddleware';
import { requirePermission } from '@/middlewares/permissionMiddleware';
import { validateRequest } from '@/middlewares/validateRequest';
import { createActivitySchema, updateActivitySchema } from '@/schemas/activitySchema';

const router: Router = Router();

/**
 * @swagger
 * /api/activities:
 *   get:
 *     summary: Get all activities
 *     description: Retrieve a paginated list of activities with optional filtering and sorting
 *     tags: [Activities]
 *     parameters:
 *       - in: query
 *         name: offset
 *         schema:
 *           type: integer
 *           default: 0
 *         description: Number of records to skip
 *       - in: query
 *         name: today
 *         schema:
 *           type: boolean
 *           default: false
 *         description: >
 *           The list of the check-in page. Only the activities of today, in the time zone of
 *           the app. The activities of today only come first, then the activities of every
 *           day by a score of freshness and check-ins. sortBy and order are not used.
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 50
 *           maximum: 100
 *         description: Maximum number of records to return
 *       - in: query
 *         name: isActive
 *         schema:
 *           type: boolean
 *         description: >
 *           Only the active (true) or the inactive (false) activities. Without it, the list has
 *           every activity.
 *       - in: query
 *         name: isPeriodic
 *         schema:
 *           type: boolean
 *         description: Only the periodic (true) or the one-off (false) activities.
 *       - in: query
 *         name: dayOfWeek
 *         schema:
 *           type: string
 *           enum: [everyday, monday, tuesday, wednesday, thursday, friday, saturday]
 *         description: >
 *           The activities of that day and those of every day. `everyday` gives only the
 *           activities of every day.
 *       - in: query
 *         name: period
 *         schema:
 *           type: string
 *           enum: [current, upcoming, ended]
 *         description: >
 *           Compared with today in the time zone of the app. `current` has started and not
 *           ended (an activity without dates is current), `upcoming` starts after today,
 *           `ended` ended before today.
 *       - in: query
 *         name: sortBy
 *         schema:
 *           type: string
 *           enum: [id, name, createdAt]
 *           default: id
 *         description: Field to sort by
 *       - in: query
 *         name: order
 *         schema:
 *           type: string
 *           enum: [asc, desc]
 *           default: asc
 *         description: Sort order
 *     responses:
 *       200:
 *         description: Activities retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: All activities
 *                 data:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/Activity'
 *                 pagination:
 *                   type: object
 *                   properties:
 *                     offset:
 *                       type: integer
 *                     limit:
 *                       type: integer
 *                     total:
 *                       type: integer
 *       400:
 *         description: Invalid query parameters
 */
router.get('/', authMiddleware, requirePermission('activities.view'), getAll);

/**
 * @swagger
 * /api/activities/{id}:
 *   get:
 *     summary: Get activity by ID
 *     description: Retrieve an activity by its ID
 *     tags: [Activities]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Activity ID
 *     responses:
 *       200:
 *         description: Activity retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: Activity found
 *                 data:
 *                   $ref: '#/components/schemas/Activity'
 *       404:
 *         description: Activity not found
 */
router.get('/:id', authMiddleware, requirePermission('activities.view'), getById);

/**
 * @swagger
 * /api/activities:
 *   post:
 *     summary: Create a new activity
 *     description: Create a new activity (requires authentication)
 *     tags: [Activities]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - name
 *             properties:
 *               name:
 *                 type: string
 *                 maxLength: 40
 *                 example: Workshop
 *               description:
 *                 type: string
 *                 example: A workshop about web development
 *               isActive:
 *                 type: boolean
 *                 default: true
 *                 example: true
 *               acceptsVisitors:
 *                 type: boolean
 *                 default: false
 *                 example: false
 *                 description: true lets a visitor badge check in on this activity.
 *     responses:
 *       201:
 *         description: Activity created successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: Activity created successfully
 *                 data:
 *                   $ref: '#/components/schemas/Activity'
 *       400:
 *         description: Invalid input
 */
router.post(
  '/',
  authMiddleware,
  requirePermission('activities.create'),
  validateRequest(createActivitySchema),
  create
);

/**
 * @swagger
 * /api/activities/{id}:
 *   put:
 *     summary: Update an activity
 *     description: Update activity information (requires authentication)
 *     tags: [Activities]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Activity ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *                 maxLength: 40
 *               description:
 *                 type: string
 *               isActive:
 *                 type: boolean
 *                 description: >
 *                   false deactivates the activity, true activates it again. An inactive
 *                   activity keeps its check-ins but takes no new check-in. The change is in the
 *                   audit log (activity.updated) and on the SSE activities stream.
 *               acceptsVisitors:
 *                 type: boolean
 *                 description: >
 *                   true lets a visitor badge check in on this activity, false refuses visitor
 *                   badges. The change is in the audit log (activity.updated) and on the SSE
 *                   activities stream.
 *     responses:
 *       200:
 *         description: Activity updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: Activity updated successfully
 *                 data:
 *                   $ref: '#/components/schemas/Activity'
 *       400:
 *         description: Invalid input
 *       404:
 *         description: Activity not found
 */
router.put(
  '/:id',
  authMiddleware,
  requirePermission('activities.update'),
  validateRequest(updateActivitySchema),
  update
);

/**
 * @swagger
 * /api/activities/{id}:
 *   delete:
 *     summary: Delete an activity
 *     description: Delete an activity by ID (requires authentication)
 *     tags: [Activities]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Activity ID
 *     responses:
 *       200:
 *         description: Activity deleted successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: Activity deleted successfully
 *                 data:
 *                   type: null
 *       400:
 *         description: Cannot delete activity with associated check-ins
 *       404:
 *         description: Activity not found
 */
router.delete('/:id', authMiddleware, requirePermission('activities.delete'), remove);

export default router;
