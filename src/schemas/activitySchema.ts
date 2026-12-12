import { z } from 'zod';

export const createActivitySchema = z.object({
  name: z
    .string()
    .min(1, 'Activity name is required')
    .max(40, 'Activity name must be 40 characters or fewer.'),
  description: z.string().optional(),
  emoji: z.string().max(10).optional(),
  isPeriodic: z.boolean().default(true),
  dayOfWeek: z
    .enum(['everyday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'])
    .nullable(),
  startTime: z.string().time(),
  endTime: z.string().time(),
  startDate: z.string().date().nullable(),
  endDate: z.string().date().nullable(),
  /** An inactive activity keeps its check-ins but takes no new check-in (#92). */
  isActive: z.boolean().default(true),
  /** A visitor badge is accepted only on an activity that accepts visitors (#56). */
  acceptsVisitors: z.boolean().default(false),
});

export const updateActivitySchema = createActivitySchema.partial();

export const activityQuerySchema = z.object({
  offset: z
    .string()
    .optional()
    .transform((val) => (val ? Number.parseInt(val, 10) : 0)),
  limit: z
    .string()
    .optional()
    .transform((val) => {
      const parsed = val ? Number.parseInt(val, 10) : 50;
      return Math.min(parsed, 100); // Max 100
    }),
  isActive: z
    .string()
    .optional()
    .transform((val) => {
      if (val === 'true') return true;
      if (val === 'false') return false;
      return undefined;
    }),
  /** Only the periodic (true) or the one-off (false) activities. Without it, both. */
  isPeriodic: z
    .string()
    .optional()
    .transform((val) => {
      if (val === 'true') return true;
      if (val === 'false') return false;
      return undefined;
    }),
  /**
   * The activities of a day of the week: those of that day and those of every day.
   * `everyday` gives only the activities of every day.
   */
  dayOfWeek: z
    .enum(['everyday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'])
    .optional(),
  /**
   * The dates of the activities, compared with today in the time zone of the app:
   * `current` has started (or has no start date) and has not ended (or has no end date),
   * `upcoming` starts after today, `ended` ended before today.
   */
  period: z.enum(['current', 'upcoming', 'ended']).optional(),
  /**
   * `true` gives the list of the check-in page: only the activities of today, in the order
   * of the check-in page. `sortBy` and `order` are not used then.
   */
  today: z
    .enum(['true', 'false'])
    .optional()
    .transform((val) => val === 'true'),
  sortBy: z.enum(['id', 'name', 'createdAt']).optional().default('id'),
  order: z.enum(['asc', 'desc']).optional().default('asc'),
  search: z.string().optional(),
});

export type CreateActivityInput = z.infer<typeof createActivitySchema>;
export type UpdateActivityInput = z.infer<typeof updateActivitySchema>;
export type ActivityQueryInput = z.infer<typeof activityQuerySchema>;
