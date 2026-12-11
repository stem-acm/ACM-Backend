import { Router } from 'express';
import { z } from 'zod';
import { create, getAll, getQRCode, remove, update } from '@/controllers/visitorBadgeController';
import { authMiddleware } from '@/middlewares/authMiddleware';
import { requirePermission } from '@/middlewares/permissionMiddleware';
import { validateRequest } from '@/middlewares/validateRequest';
import {
  createVisitorBadgeSchema,
  updateVisitorBadgeSchema,
  visitorBadgeParamsSchema,
} from '@/schemas/visitorBadgeSchema';

const router: Router = Router();

// Every route of the visitor badges needs the visitors.badges permission (#56).
router.use(authMiddleware, requirePermission('visitors.badges'));

const withId = validateRequest(z.object({ params: visitorBadgeParamsSchema }));

/**
 * @swagger
 * /api/visitor-badges:
 *   get:
 *     summary: List the visitor badges
 *     description: >
 *       The visitor badges sorted by id, each with the time of its last check-in
 *       (lastCheckinAt) and its number of check-ins (checkinCount). Only a badge without a
 *       check-in can be deleted. nextNumber is the number that the next new badge gets: a
 *       number is never given again, so after a deletion it is not the highest id + 1.
 *       Requires the visitors.badges permission.
 *     tags: [Visitor badges]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Visitor badges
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
 *                   example: Visitor badges
 *                 data:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/VisitorBadge'
 *                 nextNumber:
 *                   type: integer
 *                   example: 6
 *       401:
 *         description: Authentication required
 *       403:
 *         description: Access denied
 */
router.get('/', getAll);

/**
 * @swagger
 * /api/visitor-badges:
 *   post:
 *     summary: Create a visitor badge
 *     description: >
 *       Creates one active badge. Its id is the number printed on the badge. Writes a
 *       visitor_badge.created audit log row. Requires the visitors.badges permission.
 *     tags: [Visitor badges]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - label
 *             properties:
 *               label:
 *                 type: string
 *                 minLength: 1
 *                 maxLength: 60
 *                 example: Visitor 03
 *     responses:
 *       201:
 *         description: Visitor badge created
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
 *                   example: Visitor badge created
 *                 data:
 *                   $ref: '#/components/schemas/VisitorBadge'
 *       401:
 *         description: Authentication required
 *       403:
 *         description: Access denied
 *       409:
 *         description: Another badge has this label (A visitor badge already has this label)
 *       422:
 *         description: Invalid label
 */
router.post('/', validateRequest(createVisitorBadgeSchema), create);

/**
 * @swagger
 * /api/visitor-badges/{id}:
 *   put:
 *     summary: Rename, deactivate or reactivate a visitor badge
 *     description: >
 *       A deactivated badge is refused at the scan and keeps its check-ins. A change writes a
 *       visitor_badge.updated audit log row with the changed fields. Requires the
 *       visitors.badges permission.
 *     tags: [Visitor badges]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               label:
 *                 type: string
 *                 minLength: 1
 *                 maxLength: 60
 *               isActive:
 *                 type: boolean
 *     responses:
 *       200:
 *         description: Visitor badge updated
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
 *                   example: Visitor badge updated
 *                 data:
 *                   $ref: '#/components/schemas/VisitorBadge'
 *       401:
 *         description: Authentication required
 *       403:
 *         description: Access denied
 *       404:
 *         description: Visitor badge not found
 *       409:
 *         description: Another badge has this label (A visitor badge already has this label)
 *       422:
 *         description: Invalid id or body
 */
router.put(
  '/:id',
  validateRequest(z.object({ params: visitorBadgeParamsSchema, body: updateVisitorBadgeSchema })),
  update
);

/**
 * @swagger
 * /api/visitor-badges/{id}/qr-code:
 *   get:
 *     summary: Get the QR code data of a visitor badge
 *     description: >
 *       The content of the QR code of the badge. The signature is the HMAC-SHA256 of the text
 *       visitor:<id> with the QR secret: it is never valid as a member badge. Requires the
 *       visitors.badges permission.
 *     tags: [Visitor badges]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: QR code data generated successfully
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
 *                   example: QR code data generated successfully
 *                 data:
 *                   type: object
 *                   properties:
 *                     visitorBadgeId:
 *                       type: integer
 *                       example: 3
 *                     signature:
 *                       type: string
 *       401:
 *         description: Authentication required
 *       403:
 *         description: Access denied
 *       404:
 *         description: Visitor badge not found
 */
router.get('/:id/qr-code', withId, getQRCode);

/**
 * @swagger
 * /api/visitor-badges/{id}:
 *   delete:
 *     summary: Delete a visitor badge permanently
 *     description: >
 *       Deletes a badge that has no check-in, and writes a visitor_badge.deleted audit log row
 *       with the badge. A badge with check-ins can only be deactivated. The test and the
 *       delete are in one transaction. The id of a deleted badge is never given again.
 *       Requires the visitors.badges permission.
 *     tags: [Visitor badges]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Visitor badge deleted
 *       401:
 *         description: Authentication required
 *       403:
 *         description: Access denied
 *       404:
 *         description: Visitor badge not found
 *       409:
 *         description: The badge has check-ins (This visitor badge has check-ins)
 */
router.delete('/:id', withId, remove);

export default router;
