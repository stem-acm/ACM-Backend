import { Router } from 'express';
import {
  create,
  getAll,
  getById,
  getByRegistrationNumber,
  getCounts,
  getQRCode,
  getStudyPlacesHandler,
  markCardsPrinted,
  remove,
  update,
} from '@/controllers/memberController';
import { authMiddleware } from '@/middlewares/authMiddleware';
import { normalizeMemberMultipart, uploadMemberPhoto } from '@/middlewares/memberPhotoUpload';
import { requirePermission } from '@/middlewares/permissionMiddleware';
import { validateRequest } from '@/middlewares/validateRequest';
import {
  createMemberSchema,
  markCardsPrintedSchema,
  updateMemberSchema,
} from '@/schemas/memberSchema';

const router: Router = Router();

/**
 * @swagger
 * /api/members:
 *   get:
 *     summary: Get all members
 *     description: Retrieve a paginated list of members with optional filtering and sorting
 *     tags: [Members]
 *     parameters:
 *       - in: query
 *         name: offset
 *         schema:
 *           type: integer
 *           default: 0
 *         description: Number of records to skip
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 50
 *           maximum: 100
 *         description: Maximum number of records to return
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Search words; each word must be in the first name, the last name, the registration number or the phone number
 *       - in: query
 *         name: studyPlaces
 *         schema:
 *           type: string
 *         description: Comma-separated list of study or work places; returns only members whose place is one of them
 *       - in: query
 *         name: tab
 *         schema:
 *           type: string
 *           enum: [all, print, complete]
 *           default: all
 *         description: >
 *           Work queue. `complete` returns the incomplete profiles: a field printed on the card
 *           (photo, title, first name, last name, join date, phone number, birth date, birth place, address) is empty. `print` returns the complete
 *           profiles with no card print date.
 *       - in: query
 *         name: occupations
 *         schema:
 *           type: string
 *         description: Comma-separated list of occupations (student, unemployed, employee, entrepreneur); returns only members whose occupation is one of them. An unknown value is refused.
 *       - in: query
 *         name: joined
 *         schema:
 *           type: string
 *           enum: [month, 3m, year, old]
 *         description: >
 *           Join date, read in the time zone of the app. `month` is the current calendar month,
 *           `3m` the last 92 days, `year` the current calendar year, `old` more than 365 days ago.
 *           A member with no join date matches none.
 *       - in: query
 *         name: lastVisit
 *         schema:
 *           type: string
 *           enum: [30d, inactive90, never]
 *         description: >
 *           Latest check-in of the member. `30d` is 30 days ago or less, `inactive90` more than
 *           90 days ago, `never` no check-in.
 *       - in: query
 *         name: sortBy
 *         schema:
 *           type: string
 *           enum: [id, firstName, lastName, joinDate, name, createdAt, lastVisit]
 *           default: id
 *         description: >
 *           Field to sort by. `name` sorts case-insensitively on the displayed name
 *           (last name, then first name), newest first on ties. `createdAt` sorts on the
 *           creation time. `lastVisit` sorts on the latest check-in. With `joinDate` and
 *           `lastVisit`, the members with no value come last in the two directions.
 *           Ties are broken by registration number so offset pages are stable.
 *       - in: query
 *         name: order
 *         schema:
 *           type: string
 *           enum: [asc, desc]
 *           default: asc
 *         description: Sort order
 *     responses:
 *       200:
 *         description: Members retrieved successfully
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
 *                   example: Members retrieved successfully
 *                 data:
 *                   type: array
 *                   items:
 *                     allOf:
 *                       - $ref: '#/components/schemas/Member'
 *                       - type: object
 *                         properties:
 *                           lastVisit:
 *                             type: string
 *                             format: date-time
 *                             nullable: true
 *                             description: Latest check-in of the member, or null
 *                 pagination:
 *                   type: object
 *                   properties:
 *                     offset:
 *                       type: integer
 *                     limit:
 *                       type: integer
 *                     total:
 *                       type: integer
 *                     hasMore:
 *                       type: boolean
 *                       description: True when more members follow this page
 *       400:
 *         description: Invalid query parameters
 */
router.get('/', authMiddleware, requirePermission('members.view'), getAll);

/**
 * @swagger
 * /api/members/registration/{registrationNumber}:
 *   get:
 *     summary: Get member by registration number
 *     description: Retrieve a member by their registration number
 *     tags: [Members]
 *     parameters:
 *       - in: path
 *         name: registrationNumber
 *         required: true
 *         schema:
 *           type: string
 *         description: Member registration number
 *     responses:
 *       200:
 *         description: Member retrieved successfully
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
 *                   example: Member retrieved successfully
 *                 data:
 *                   $ref: '#/components/schemas/Member'
 *       404:
 *         description: Member not found
 */
router.get(
  '/registration/:registrationNumber',
  authMiddleware,
  requirePermission('members.view'),
  getByRegistrationNumber
);

/**
 * @swagger
 * /api/members/registration/{registrationNumber}/qr-code:
 *   get:
 *     summary: Get QR code data for a member
 *     description: Get signed QR code data (registration number + HMAC signature) for a member badge
 *     tags: [Members]
 *     parameters:
 *       - in: path
 *         name: registrationNumber
 *         required: true
 *         schema:
 *           type: string
 *         description: Member registration number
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
 *                 message:
 *                   type: string
 *                 data:
 *                   type: object
 *                   properties:
 *                     registrationNumber:
 *                       type: integer
 *                     signature:
 *                       type: string
 *       404:
 *         description: Member not found
 */
router.get(
  '/registration/:registrationNumber/qr-code',
  authMiddleware,
  requirePermission('members.cards'),
  getQRCode
);

/**
 * @swagger
 * /api/members/counts:
 *   get:
 *     summary: Get the counts of the member list
 *     description: >
 *       The count of each tab with the search and all the filters, and the count of each filter
 *       option in the current tab with the search and the other filters (the filter of its own
 *       group is left out).
 *     tags: [Members]
 *     parameters:
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Same as GET /api/members
 *       - in: query
 *         name: studyPlaces
 *         schema:
 *           type: string
 *         description: Same as GET /api/members
 *       - in: query
 *         name: tab
 *         schema:
 *           type: string
 *           enum: [all, print, complete]
 *           default: all
 *         description: >
 *           Work queue. `complete` returns the incomplete profiles: a field printed on the card
 *           (photo, title, first name, last name, join date, phone number, birth date, birth place, address) is empty. `print` returns the complete
 *           profiles with no card print date.
 *       - in: query
 *         name: occupations
 *         schema:
 *           type: string
 *         description: Comma-separated list of occupations (student, unemployed, employee, entrepreneur); returns only members whose occupation is one of them. An unknown value is refused.
 *       - in: query
 *         name: joined
 *         schema:
 *           type: string
 *           enum: [month, 3m, year, old]
 *         description: >
 *           Join date, read in the time zone of the app. `month` is the current calendar month,
 *           `3m` the last 92 days, `year` the current calendar year, `old` more than 365 days ago.
 *           A member with no join date matches none.
 *       - in: query
 *         name: lastVisit
 *         schema:
 *           type: string
 *           enum: [30d, inactive90, never]
 *         description: >
 *           Latest check-in of the member. `30d` is 30 days ago or less, `inactive90` more than
 *           90 days ago, `never` no check-in.
 *     responses:
 *       200:
 *         description: Member counts retrieved successfully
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
 *                 data:
 *                   type: object
 *                   properties:
 *                     tabs:
 *                       type: object
 *                       properties:
 *                         all:
 *                           type: integer
 *                         print:
 *                           type: integer
 *                         complete:
 *                           type: integer
 *                     occupations:
 *                       type: object
 *                       properties:
 *                         student:
 *                           type: integer
 *                         unemployed:
 *                           type: integer
 *                         employee:
 *                           type: integer
 *                         entrepreneur:
 *                           type: integer
 *                     studyPlaces:
 *                       type: object
 *                       description: One count for each value of GET /api/members/study-places
 *                       additionalProperties:
 *                         type: integer
 *                     joined:
 *                       type: object
 *                       properties:
 *                         month:
 *                           type: integer
 *                         3m:
 *                           type: integer
 *                         year:
 *                           type: integer
 *                         old:
 *                           type: integer
 *                     lastVisit:
 *                       type: object
 *                       properties:
 *                         30d:
 *                           type: integer
 *                         inactive90:
 *                           type: integer
 *                         never:
 *                           type: integer
 *       400:
 *         description: Invalid query
 */
router.get('/counts', authMiddleware, requirePermission('members.view'), getCounts);

/**
 * @swagger
 * /api/members/study-places:
 *   get:
 *     summary: Get all study/work places
 *     description: Retrieve distinct study or workplace values from members
 *     tags: [Members]
 *     responses:
 *       200:
 *         description: Study places retrieved successfully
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
 *                 data:
 *                   type: array
 *                   items:
 *                     type: string
 */
router.get(
  '/study-places',
  authMiddleware,
  requirePermission('members.view'),
  getStudyPlacesHandler
);

/**
 * @swagger
 * /api/members:
 *   post:
 *     summary: Create a new member
 *     description: Create a new member (requires authentication)
 *     tags: [Members]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               firstName:
 *                 type: string
 *                 example: John
 *               lastName:
 *                 type: string
 *                 example: Doe
 *               birthDate:
 *                 type: string
 *                 format: date
 *                 pattern: '^\d{4}-\d{2}-\d{2}$'
 *                 example: '1990-01-01'
 *               birthPlace:
 *                 type: string
 *                 example: New York
 *               address:
 *                 type: string
 *                 example: 123 Main St
 *               occupation:
 *                 type: string
 *                 enum: [student, unemployed, employee, entrepreneur]
 *                 example: student
 *               phoneNumber:
 *                 type: string
 *                 example: '+1234567890'
 *               studyOrWorkPlace:
 *                 type: string
 *                 example: University
 *               joinDate:
 *                 type: string
 *                 format: date
 *                 pattern: '^\d{4}-\d{2}-\d{2}$'
 *                 example: '2024-01-01'
 *               photo:
 *                 type: string
 *                 format: binary
 *     responses:
 *       201:
 *         description: Member created successfully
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
 *                   example: Member created successfully
 *                 data:
 *                   $ref: '#/components/schemas/Member'
 *       400:
 *         description: Invalid input
 */
router.post(
  '/',
  authMiddleware,
  requirePermission('members.create'),
  uploadMemberPhoto,
  normalizeMemberMultipart,
  validateRequest(createMemberSchema),
  create
);

/**
 * @swagger
 * /api/members/card-prints:
 *   post:
 *     summary: Mark member cards as printed
 *     description: >
 *       Sets the card print date of the given members to the current time, in one transaction.
 *       A member whose card is already printed gets the new date. Each member gets one
 *       card_print audit log entry. When one registration number is unknown, nothing changes.
 *     tags: [Members]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [registrationNumbers]
 *             properties:
 *               registrationNumbers:
 *                 type: array
 *                 minItems: 1
 *                 maxItems: 1000
 *                 items:
 *                   type: integer
 *                   minimum: 1
 *                 example: [1, 2, 3]
 *     responses:
 *       200:
 *         description: Cards marked as printed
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
 *                   example: Cards marked as printed
 *                 data:
 *                   type: object
 *                   properties:
 *                     cardPrintedAt:
 *                       type: string
 *                       format: date-time
 *                     registrationNumbers:
 *                       type: array
 *                       items:
 *                         type: integer
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: The role does not have the members.cards permission
 *       404:
 *         description: One or more members not found
 *       422:
 *         description: Invalid list of registration numbers
 */
router.post(
  '/card-prints',
  authMiddleware,
  requirePermission('members.cards'),
  validateRequest(markCardsPrintedSchema),
  markCardsPrinted
);

/**
 * @swagger
 * /api/members/{id}:
 *   get:
 *     summary: Get member by ID
 *     description: Retrieve a member by their ID (requires authentication)
 *     tags: [Members]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Member ID
 *     responses:
 *       200:
 *         description: Member retrieved successfully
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
 *                   example: Member retrieved successfully
 *                 data:
 *                   $ref: '#/components/schemas/Member'
 *       404:
 *         description: Member not found
 */
router.get('/:id', authMiddleware, requirePermission('members.view'), getById);

/**
 * @swagger
 * /api/members/{id}:
 *   put:
 *     summary: Update a member
 *     description: Update member information (requires authentication)
 *     tags: [Members]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Member ID
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               firstName:
 *                 type: string
 *               lastName:
 *                 type: string
 *               birthDate:
 *                 type: string
 *                 format: date
 *               birthPlace:
 *                 type: string
 *               address:
 *                 type: string
 *               occupation:
 *                 type: string
 *                 enum: [student, unemployed, employee, entrepreneur]
 *               phoneNumber:
 *                 type: string
 *               studyOrWorkPlace:
 *                 type: string
 *               joinDate:
 *                 type: string
 *                 format: date
 *               photo:
 *                 type: string
 *                 format: binary
 *               removeProfileImage:
 *                 type: boolean
 *               cardPrintedAt:
 *                 type: string
 *                 nullable: true
 *                 description: >
 *                   Only an empty value (multipart) or null (JSON) is accepted. It clears the
 *                   card print date (mark as not printed).
 *     responses:
 *       200:
 *         description: Member updated successfully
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
 *                   example: Member updated successfully
 *                 data:
 *                   $ref: '#/components/schemas/Member'
 *       400:
 *         description: Invalid input
 *       404:
 *         description: Member not found
 */
router.put(
  '/:id',
  authMiddleware,
  requirePermission('members.update'),
  uploadMemberPhoto,
  normalizeMemberMultipart,
  validateRequest(updateMemberSchema),
  update
);

/**
 * @swagger
 * /api/members/{id}:
 *   delete:
 *     summary: Delete a member
 *     description: Delete a member by ID (requires authentication)
 *     tags: [Members]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Member ID
 *     responses:
 *       200:
 *         description: Member deleted successfully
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
 *                   example: Member deleted successfully
 *                 data:
 *                   type: null
 *       400:
 *         description: Cannot delete member with associated check-ins
 *       404:
 *         description: Member not found
 */
router.delete('/:id', authMiddleware, requirePermission('members.delete'), remove);

export default router;
