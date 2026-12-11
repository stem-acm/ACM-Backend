import { z } from 'zod';

const labelSchema = z
  .string()
  .trim()
  .min(1, 'Badge label is required')
  .max(60, 'Badge label must be 60 characters or fewer');

/** The body of `POST /api/visitor-badges` (#56). */
export const createVisitorBadgeSchema = z.object({
  label: labelSchema,
});

/** The body of `PUT /api/visitor-badges/:id`: rename, deactivate or reactivate (#56). */
export const updateVisitorBadgeSchema = z.object({
  label: labelSchema.optional(),
  isActive: z.boolean().optional(),
});

/** The id of a badge in the path. */
export const visitorBadgeParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
});

export type CreateVisitorBadgeInput = z.infer<typeof createVisitorBadgeSchema>;
export type UpdateVisitorBadgeInput = z.infer<typeof updateVisitorBadgeSchema>;
