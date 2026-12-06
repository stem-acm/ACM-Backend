import jwt from 'jsonwebtoken';
import { config } from '@/config';

interface TokenPayload {
  id: number;
  username: string;
  email: string;
}

/** A verified token: its payload and its standard claims. */
export interface DecodedToken extends TokenPayload {
  /** Issued at, in seconds since the epoch. */
  iat?: number;
  /** Expires at, in seconds since the epoch. */
  exp?: number;
}

interface GenerateTokenOptions {
  /** The token expires at this time when it comes before `JWT_EXPIRES_IN`. */
  expiresAt?: Date | null;
}

export function generateToken(payload: TokenPayload, options: GenerateTokenOptions = {}): string {
  if (!config.jwt.secret) {
    throw new Error('JWT secret is not configured');
  }
  const token = jwt.sign(payload, config.jwt.secret, {
    expiresIn: config.jwt.expiresIn as jwt.SignOptions['expiresIn'],
  });
  if (!options.expiresAt) return token;
  const { iat, exp } = jwt.decode(token) as DecodedToken;
  const limit = Math.floor(options.expiresAt.getTime() / 1000);
  if (iat === undefined || (exp !== undefined && exp <= limit)) return token;
  return jwt.sign(payload, config.jwt.secret, { expiresIn: Math.max(limit - iat, 1) });
}

export function verifyToken(token: string): DecodedToken {
  try {
    const decoded = jwt.verify(token, config.jwt.secret) as DecodedToken;
    return decoded;
  } catch (error) {
    throw new Error('Invalid or expired token', { cause: error });
  }
}

export function extractTokenFromHeader(authHeader: string | undefined): string | null {
  if (!authHeader) {
    return null;
  }

  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer') {
    return null;
  }

  return parts[1];
}
