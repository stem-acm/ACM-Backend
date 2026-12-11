import { Router } from 'express';
import {
  getCard,
  login,
  register,
  updateProfile,
  verifyTokenEndpoint,
} from '@/controllers/authController';
import { authMiddleware } from '@/middlewares/authMiddleware';
import { requirePermission } from '@/middlewares/permissionMiddleware';
import {
  generalRateLimiter,
  loginRateLimiter,
  profileRateLimiter,
} from '@/middlewares/rateLimiter';
import { validateRequest } from '@/middlewares/validateRequest';
import { loginSchema, registerSchema, updateProfileSchema } from '@/schemas/userSchema';

const router: Router = Router();

/**
 * @swagger
 * /api/auth/login:
 *   post:
 *     summary: User login
 *     description: Authenticate a user and return a JWT token
 *     tags: [Authentication]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - username
 *               - password
 *             properties:
 *               username:
 *                 type: string
 *                 example: admin
 *               password:
 *                 type: string
 *                 format: password
 *                 example: password123
 *     responses:
 *       200:
 *         description: Login successful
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
 *                   example: User connected successfully
 *                 data:
 *                   type: object
 *                   properties:
 *                     token:
 *                       type: string
 *                       example: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...
 *                     user:
 *                       type: object
 *                       properties:
 *                         id:
 *                           type: integer
 *                         username:
 *                           type: string
 *                         email:
 *                           type: string
 *                         memberId:
 *                           type: integer
 *                           nullable: true
 *                           description: Registration number of the member linked to the account, or null
 *                           example: 118
 *       401:
 *         description: Invalid credentials
 *       404:
 *         description: User not found
 *       500:
 *         description: Internal server error
 */
router.post('/login', loginRateLimiter, validateRequest(loginSchema), login);

/**
 * @swagger
 * /api/auth/register:
 *   post:
 *     summary: Register a new user
 *     description: Create a new user account (admin only)
 *     tags: [Authentication]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - username
 *               - email
 *               - password
 *               - role
 *             properties:
 *               username:
 *                 type: string
 *                 minLength: 3
 *                 pattern: '^[a-zA-Z0-9]+$'
 *                 example: newuser
 *               email:
 *                 type: string
 *                 format: email
 *                 example: user@example.com
 *               password:
 *                 type: string
 *                 minLength: 8
 *                 format: password
 *                 example: password123
 *               role:
 *                 type: string
 *                 enum: [admin, intern, volunteer, checkin]
 *     responses:
 *       201:
 *         description: User created successfully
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
 *                   example: User created successfully
 *                 data:
 *                   type: object
 *                   properties:
 *                     id:
 *                       type: integer
 *                     username:
 *                       type: string
 *                     email:
 *                       type: string
 *       400:
 *         description: Invalid input
 *       409:
 *         description: Username or email already exists
 */
router.post(
  '/register',
  generalRateLimiter,
  authMiddleware,
  requirePermission('settings.manage'),
  validateRequest(registerSchema),
  register
);

/**
 * @swagger
 * /api/auth/token:
 *   get:
 *     summary: Verify JWT token
 *     description: Verify if a JWT token is valid and return user information
 *     tags: [Authentication]
 *     parameters:
 *       - in: query
 *         name: auth
 *         schema:
 *           type: string
 *         description: JWT token (deprecated, use Authorization header instead)
 *       - in: header
 *         name: Authorization
 *         schema:
 *           type: string
 *         description: Bearer token (e.g., Bearer {token})
 *     responses:
 *       200:
 *         description: Token is valid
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
 *                   example: Token valid
 *                 data:
 *                   type: object
 *                   properties:
 *                     id:
 *                       type: integer
 *                     username:
 *                       type: string
 *                     email:
 *                       type: string
 *                     memberId:
 *                       type: integer
 *                       nullable: true
 *                       description: Registration number of the member linked to the account, or null
 *                       example: 118
 *       400:
 *         description: Token parameter is required
 *       401:
 *         description: Invalid or expired token
 */
router.get('/token', generalRateLimiter, verifyTokenEndpoint);

/**
 * @swagger
 * /api/auth/card:
 *   get:
 *     summary: Get the member card of the signed-in account
 *     description: >
 *       The member linked to the signed-in account and the content of the QR code of its
 *       printed card. The member is read from the account of the token only: the route takes
 *       no parameter and never returns another member. Requires authentication only, no
 *       feature permission.
 *     tags: [Authentication]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Member card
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
 *                   example: Member card
 *                 data:
 *                   type: object
 *                   properties:
 *                     member:
 *                       type: object
 *                       properties:
 *                         registrationNumber:
 *                           type: integer
 *                           example: 42
 *                         firstName:
 *                           type: string
 *                         lastName:
 *                           type: string
 *                           nullable: true
 *                         joinDate:
 *                           type: string
 *                           format: date
 *                           nullable: true
 *                           example: '2025-03-12'
 *                         photoUrl:
 *                           type: string
 *                           nullable: true
 *                           example: /uploads/members/3f1c2a.jpg
 *                     qr:
 *                       type: object
 *                       description: The content of the QR code of the printed card
 *                       properties:
 *                         registrationNumber:
 *                           type: integer
 *                           example: 42
 *                         signature:
 *                           type: string
 *                           description: The HMAC signature of the QR code, 64 hexadecimal characters
 *       401:
 *         description: Authentication required
 *       403:
 *         description: Account or role is inactive
 *       404:
 *         description: The account has no linked member (code NO_LINKED_MEMBER)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: false
 *                 message:
 *                   type: string
 *                   example: No member linked to this account
 *                 code:
 *                   type: string
 *                   example: NO_LINKED_MEMBER
 *                 data:
 *                   type: object
 *                   nullable: true
 *                   example: null
 */
router.get('/card', authMiddleware, getCard);

router.put(
  '/profile',
  profileRateLimiter,
  authMiddleware,
  requirePermission('profile.edit'),
  validateRequest(updateProfileSchema),
  updateProfile
);

export default router;
