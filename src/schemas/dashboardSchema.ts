import { z } from 'zod';

/** The query of `GET /api/dashboard`. `date` selects the day of the `checkins` list. */
export const dashboardQuerySchema = z.object({
  date: z.string().date().optional(),
});

export type DashboardQueryInput = z.infer<typeof dashboardQuerySchema>;

/**
 * The status of an activity of today, from the clock: `ended` when its end time is past, `now`
 * while it runs, `next` for the first one that has not started, `later` for the others.
 */
export const todayActivityStatusSchema = z.enum(['ended', 'now', 'next', 'later']);

export type TodayActivityStatus = z.infer<typeof todayActivityStatusSchema>;

/** One activity of today in the dashboard. */
export const todayActivitySchema = z.object({
  id: z.number().int(),
  name: z.string(),
  emoji: z.string().nullable(),
  startTime: z.string(),
  endTime: z.string(),
  checkinCount: z.number().int().nonnegative(),
  status: todayActivityStatusSchema,
});

export type TodayActivity = z.infer<typeof todayActivitySchema>;

/** The overdue loans: their count and the delay of the oldest one, in days (null when none). */
export const overdueLoansSchema = z.object({
  count: z.number().int().nonnegative(),
  oldestDaysLate: z.number().int().positive().nullable(),
});

export type OverdueLoans = z.infer<typeof overdueLoansSchema>;
