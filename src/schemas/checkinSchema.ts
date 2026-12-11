import { z } from 'zod';

const isoDateTimeSchema = z
  .string()
  .datetime({ message: 'Invalid ISO 8601 datetime format' })
  .optional();

/**
 * The body of `POST /api/checkins`. There is no `checkInTime`: the server clock is the
 * check-in time, and an unknown field such as `checkInTime` is removed by the parse.
 * The mobile app sends `source: 'mobile'`: its check-ins write an audit log (#110).
 */
export const createCheckinSchema = z.object({
  registrationNumber: z.number(),
  signature: z.string().min(1, 'QR code signature is required'),
  activityId: z.number().int().positive('Activity ID must be a positive integer'),
  checkOutTime: isoDateTimeSchema,
  visitReason: z.string().max(500, 'Visit reason must be less than 500 characters').optional(),
  source: z.literal('mobile').optional(),
});

export const checkinQuerySchema = z.object({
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
  memberId: z
    .string()
    .optional()
    .transform((val) => (val ? Number.parseInt(val, 10) : undefined)),
  activityId: z
    .string()
    .optional()
    .transform((val) => (val ? Number.parseInt(val, 10) : undefined)),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format')
    .optional(),
  sortBy: z.enum(['id', 'checkInTime', 'createdAt']).optional().default('id'),
  order: z.enum(['asc', 'desc']).optional().default('desc'),
});

/** The body of `POST /api/checkins/verify`: the content of the QR code of a member badge. */
export const verifyBadgeSchema = z.object({
  registrationNumber: z.number().int().positive(),
  signature: z.string().min(1).max(128),
});

/**
 * The query of `GET /api/checkins/in-room`. Cursor pagination: `before` is the `nextBefore`
 * of the previous page. A `limit` above 100 is lowered to 100.
 */
export const inRoomQuerySchema = z.object({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .optional()
    .default(20)
    .transform((value) => Math.min(value, 100)),
  before: z.coerce.number().int().positive().optional(),
});

export type CreateCheckinInput = z.infer<typeof createCheckinSchema>;
export type CheckinQueryInput = z.infer<typeof checkinQuerySchema>;
export type VerifyBadgeInput = z.infer<typeof verifyBadgeSchema>;
export type InRoomQueryInput = z.infer<typeof inRoomQuerySchema>;
