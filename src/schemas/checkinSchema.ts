import { z } from 'zod';

const isoDateTimeSchema = z
  .string()
  .datetime({ message: 'Invalid ISO 8601 datetime format' })
  .optional();

/**
 * Parses `body` with the schema of its kind: the body of a visitor badge has a
 * `visitorBadgeId`, every other body is the body of a member badge (#56). The issues are those
 * of the chosen schema, so a member body keeps its field messages.
 */
function byBadgeKind<M extends z.ZodTypeAny, V extends z.ZodTypeAny>(member: M, visitor: V) {
  return z.unknown().transform((body, ctx): z.infer<M> | z.infer<V> => {
    const isVisitor = typeof body === 'object' && body !== null && 'visitorBadgeId' in body;
    const result = (isVisitor ? visitor : member).safeParse(body);
    if (!result.success) {
      for (const issue of result.error.issues) ctx.addIssue(issue as z.IssueData);
      return z.NEVER;
    }
    return result.data;
  });
}

/**
 * The body of `POST /api/checkins` for a member badge. There is no `checkInTime`: the server
 * clock is the check-in time, and an unknown field such as `checkInTime` is removed by the
 * parse. The mobile app sends `source: 'mobile'`: its check-ins write an audit log (#110).
 */
export const memberCheckinSchema = z.object({
  registrationNumber: z.number(),
  signature: z.string().min(1, 'QR code signature is required'),
  activityId: z.number().int().positive('Activity ID must be a positive integer'),
  checkOutTime: isoDateTimeSchema,
  visitReason: z.string().max(500, 'Visit reason must be less than 500 characters').optional(),
  source: z.literal('mobile').optional(),
});

/** The body of `POST /api/checkins` for a visitor badge (#56): no visit reason. */
export const visitorCheckinSchema = z.object({
  visitorBadgeId: z.number().int().positive('Visitor badge ID must be a positive integer'),
  signature: z.string().min(1, 'QR code signature is required'),
  activityId: z.number().int().positive('Activity ID must be a positive integer'),
  checkOutTime: isoDateTimeSchema,
});

/** The body of `POST /api/checkins`: a member badge or a visitor badge (#56). */
export const createCheckinSchema = byBadgeKind(memberCheckinSchema, visitorCheckinSchema);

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
  /** Only the check-ins of members, or only those of visitor badges (#56). Without it, both. */
  kind: z.enum(['member', 'visitor']).optional(),
  sortBy: z.enum(['id', 'checkInTime', 'createdAt']).optional().default('id'),
  order: z.enum(['asc', 'desc']).optional().default('desc'),
});

/** The body of `POST /api/checkins/verify` for a member badge: the content of its QR code. */
export const verifyMemberBadgeSchema = z.object({
  registrationNumber: z.number().int().positive(),
  signature: z.string().min(1).max(128),
});

/** The body of `POST /api/checkins/verify` for a visitor badge: the content of its QR code. */
export const verifyVisitorBadgeSchema = z.object({
  visitorBadgeId: z.number().int().positive(),
  signature: z.string().min(1).max(128),
});

/** The body of `POST /api/checkins/verify`: a member badge or a visitor badge (#56). */
export const verifyBadgeSchema = byBadgeKind(verifyMemberBadgeSchema, verifyVisitorBadgeSchema);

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
export type MemberCheckinInput = z.infer<typeof memberCheckinSchema>;
export type VisitorCheckinInput = z.infer<typeof visitorCheckinSchema>;
export type CheckinQueryInput = z.infer<typeof checkinQuerySchema>;
export type VerifyBadgeInput = z.infer<typeof verifyBadgeSchema>;
export type VerifyMemberBadgeInput = z.infer<typeof verifyMemberBadgeSchema>;
export type VerifyVisitorBadgeInput = z.infer<typeof verifyVisitorBadgeSchema>;
export type InRoomQueryInput = z.infer<typeof inRoomQuerySchema>;
