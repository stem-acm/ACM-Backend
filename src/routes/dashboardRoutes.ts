import { Router } from 'express';
import { z } from 'zod';
import { getDashboard } from '@/controllers/dashboardController';
import { authMiddleware } from '@/middlewares/authMiddleware';
import { requirePermission } from '@/middlewares/permissionMiddleware';
import { validateRequest } from '@/middlewares/validateRequest';
import { dashboardQuerySchema } from '@/schemas/dashboardSchema';

const router: Router = Router();

/**
 * @swagger
 * /api/dashboard:
 *   get:
 *     summary: Get the data of the home page
 *     description: |
 *       The data of the home page for today, in the time zone of the app (requires
 *       authentication and dashboard.view). Each part that the role cannot read is empty or
 *       zero: checkins, visitsToday and inRoom need checkins.view; members, cardsToPrint and
 *       profilesToComplete need members.view; activities and todayActivities need
 *       activities.view; overdueLoans needs books.view.
 *     tags: [Dashboard]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: date
 *         schema:
 *           type: string
 *           format: date
 *         description: Day of the checkins list (YYYY-MM-DD). The other fields are for today.
 *     responses:
 *       200:
 *         description: Dashboard statistics retrieved successfully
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
 *                   example: All Statistics
 *                 data:
 *                   type: object
 *                   properties:
 *                     checkins:
 *                       type: array
 *                       description: The check-ins of the day, with their Member and Activity
 *                       items:
 *                         type: object
 *                     members:
 *                       type: integer
 *                       description: Total number of members
 *                       example: 100
 *                     activities:
 *                       type: integer
 *                       description: Number of active activities
 *                       example: 10
 *                     visitsToday:
 *                       type: integer
 *                       description: Number of check-ins of today
 *                       example: 41
 *                     inRoom:
 *                       type: integer
 *                       description: Check-ins of today with no check-out time or one in the future
 *                       example: 18
 *                     overdueLoans:
 *                       type: object
 *                       properties:
 *                         count:
 *                           type: integer
 *                           description: Loans with an expected return date before today and no effective return date
 *                           example: 4
 *                         oldestDaysLate:
 *                           type: integer
 *                           nullable: true
 *                           description: Days late of the oldest overdue loan, null when none
 *                           example: 23
 *                     cardsToPrint:
 *                       type: integer
 *                       description: Complete profiles with no card print date (tab "print" of GET /api/members)
 *                       example: 12
 *                     profilesToComplete:
 *                       type: integer
 *                       description: Profiles with an empty card field (tab "complete" of GET /api/members)
 *                       example: 37
 *                     todayActivities:
 *                       type: array
 *                       description: The active activities of today, by start time
 *                       items:
 *                         type: object
 *                         properties:
 *                           id:
 *                             type: integer
 *                           name:
 *                             type: string
 *                           emoji:
 *                             type: string
 *                             nullable: true
 *                           startTime:
 *                             type: string
 *                             example: '14:00:00'
 *                           endTime:
 *                             type: string
 *                             example: '16:00:00'
 *                           checkinCount:
 *                             type: integer
 *                             description: Check-ins of today for the activity
 *                           status:
 *                             type: string
 *                             enum: [ended, now, next, later]
 *                             description: From the clock. next is the first activity not started; later the other ones not started.
 *       400:
 *         description: Failed to retrieve dashboard stats
 */
router.get(
  '/',
  authMiddleware,
  requirePermission('dashboard.view'),
  validateRequest(z.object({ query: dashboardQuerySchema })),
  getDashboard
);

export default router;
