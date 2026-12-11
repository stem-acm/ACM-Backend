import type { Response } from 'express';
import type { AuthRequest } from '@/middlewares/authMiddleware';
import {
  createVisitorBadge,
  deleteVisitorBadge,
  getNextVisitorBadgeNumber,
  getVisitorBadgeQRCode,
  getVisitorBadges,
  updateVisitorBadge,
  VISITOR_BADGE_HAS_CHECKINS,
  VISITOR_BADGE_LABEL_TAKEN,
  VISITOR_BADGE_NOT_FOUND,
} from '@/services/visitorBadgeService';

const ERROR_STATUS: Record<string, number> = {
  [VISITOR_BADGE_NOT_FOUND]: 404,
  [VISITOR_BADGE_HAS_CHECKINS]: 409,
  [VISITOR_BADGE_LABEL_TAKEN]: 409,
};

/** Sends a known error with its status; an unknown error is a 500. */
function fail(res: Response, error: unknown, fallback: string): void {
  const message = error instanceof Error ? error.message : fallback;
  const status = ERROR_STATUS[message];
  res
    .status(status ?? 500)
    .json({ success: false, message: status ? message : fallback, data: null });
}

function unauthorized(res: Response): void {
  res.status(401).json({ success: false, message: 'Unauthorized', data: null });
}

export async function getAll(_req: AuthRequest, res: Response): Promise<void> {
  try {
    const [data, nextNumber] = await Promise.all([getVisitorBadges(), getNextVisitorBadgeNumber()]);
    res.status(200).json({ success: true, message: 'Visitor badges', data, nextNumber });
  } catch (error) {
    fail(res, error, 'Failed to retrieve the visitor badges');
  }
}

export async function create(req: AuthRequest, res: Response): Promise<void> {
  if (!req.user) return unauthorized(res);
  try {
    const data = await createVisitorBadge(req.body, req.user);
    res.status(201).json({ success: true, message: 'Visitor badge created', data });
  } catch (error) {
    fail(res, error, 'Failed to create the visitor badge');
  }
}

export async function update(req: AuthRequest, res: Response): Promise<void> {
  if (!req.user) return unauthorized(res);
  try {
    const data = await updateVisitorBadge(Number(req.params.id), req.body, req.user);
    res.status(200).json({ success: true, message: 'Visitor badge updated', data });
  } catch (error) {
    fail(res, error, 'Failed to update the visitor badge');
  }
}

export async function getQRCode(req: AuthRequest, res: Response): Promise<void> {
  try {
    const data = await getVisitorBadgeQRCode(Number(req.params.id));
    res.status(200).json({ success: true, message: 'QR code data generated successfully', data });
  } catch (error) {
    fail(res, error, 'Failed to generate QR code data');
  }
}

export async function remove(req: AuthRequest, res: Response): Promise<void> {
  if (!req.user) return unauthorized(res);
  try {
    await deleteVisitorBadge(Number(req.params.id), req.user);
    res.status(200).json({ success: true, message: 'Visitor badge deleted', data: null });
  } catch (error) {
    fail(res, error, 'Failed to delete the visitor badge');
  }
}
