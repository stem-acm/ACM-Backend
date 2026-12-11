import { eq } from 'drizzle-orm';
import type { NextFunction, Request, Response } from 'express';
import { db } from '@/db/drizzle';
import { users } from '@/db/schema';
import { getRolePolicy, type Role } from '@/services/accessService';
import { extractTokenFromHeader, verifyToken } from '@/utils/jwtUtils';
import { isSessionCurrent } from '@/utils/sessionUtils';

type RolePolicy = Awaited<ReturnType<typeof getRolePolicy>>;

export interface AuthRequest extends Request {
  user?: {
    id: number;
    username: string;
    email: string;
    role: Role;
    /** The registration number of the member linked to the account (#109), or `null`. */
    memberId: number | null;
  };
  /** Role policy loaded by authMiddleware, reused by the permission middlewares. */
  policy?: RolePolicy;
  /** The `iat` claim of the token, in seconds: long-lived streams check it again. */
  tokenIssuedAt?: number;
}

export async function authMiddleware(
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const token =
      extractTokenFromHeader(req.headers.authorization) ||
      (req.baseUrl === '/api/sse' && typeof req.query.auth === 'string' ? req.query.auth : null);

    if (!token) {
      res.status(401).json({
        success: false,
        message: 'Authentication token required',
        data: null,
      });
      return;
    }

    const decoded = verifyToken(token);

    // Verify user still exists in database
    const [user] = await db.select().from(users).where(eq(users.id, decoded.id)).limit(1);

    if (!user) {
      res.status(401).json({
        success: false,
        message: 'User not found',
        data: null,
      });
      return;
    }

    const policy = await getRolePolicy(user.role as Role);
    if (!user.active || !policy.active) {
      res.status(403).json({ success: false, message: 'Account or role is inactive', data: null });
      return;
    }

    // A `checkin` session ends at the daily reset (12:00 AM UTC+3), whatever the token expiry.
    if (!isSessionCurrent(user.role, decoded.iat)) {
      res.status(401).json({ success: false, message: 'Session expired', data: null });
      return;
    }

    req.user = {
      id: user.id,
      username: user.username,
      email: user.email,
      role: user.role as Role,
      memberId: user.memberId,
    };
    req.policy = policy;
    req.tokenIssuedAt = decoded.iat;

    next();
  } catch (error) {
    res.status(401).json({
      success: false,
      message: error instanceof Error ? error.message : 'Invalid or expired token',
      data: null,
    });
  }
}
