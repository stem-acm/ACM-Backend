import type { Response } from 'express';
import type { AuthRequest } from '@/middlewares/authMiddleware';
import type { DashboardQueryInput } from '@/schemas/dashboardSchema';
import { getRolePolicy } from '@/services/accessService';
import { getDashboardStats } from '@/services/dashboardService';

export async function getDashboard(req: AuthRequest, res: Response): Promise<void> {
  try {
    if (!req.user) {
      res.status(401).json({ success: false, message: 'Authentication required', data: null });
      return;
    }
    const { date } = req.query as DashboardQueryInput;
    const result = await getDashboardStats(date);
    const policy = await getRolePolicy(req.user.role);
    // Each part that the role cannot read is empty or zero.
    if (!policy.permissions['checkins.view']) {
      result.checkins = [];
      result.visitsToday = 0;
      result.inRoom = 0;
    }
    if (!policy.permissions['members.view']) {
      result.members = 0;
      result.cardsToPrint = 0;
      result.profilesToComplete = 0;
    }
    if (!policy.permissions['activities.view']) {
      result.activities = 0;
      result.todayActivities = [];
    }
    if (!policy.permissions['books.view']) {
      result.overdueLoans = { count: 0, oldestDaysLate: null };
    }
    res.status(200).json({
      success: true,
      message: 'All Statistics',
      data: result,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to retrieve dashboard stats';
    res.status(400).json({
      success: false,
      message,
      data: null,
    });
  }
}
