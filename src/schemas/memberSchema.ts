import { z } from 'zod';

const occupationEnum = z.enum(['student', 'unemployed', 'employee', 'entrepreneur']);

const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format')
  .refine(
    (date) => {
      const parsedDate = new Date(date);
      return !Number.isNaN(parsedDate.getTime());
    },
    { message: 'Invalid date format' }
  );

const pastDateSchema = dateSchema.refine(
  (date) => {
    const parsedDate = new Date(date);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return parsedDate < today;
  },
  { message: 'Date must be in the past' }
);

export const createMemberSchema = z.object({
  firstName: z.string().min(1, 'First name is required'),
  lastName: z.string().nullable(),
  title: z.enum(['Miss', 'Mr', 'Mrs']).nullable(),
  gender: z.enum(['male', 'female']).nullable(),
  birthDate: pastDateSchema.nullable(),
  birthPlace: z.string().nullable(),
  address: z.string().nullable(),
  occupation: occupationEnum.nullable(),
  phoneNumber: z.string().nullable(),
  studyOrWorkPlace: z
    .string()
    .nullable()
    .transform((val) => val?.trim() ?? null),
  joinDate: dateSchema.nullable(),
  profileImage: z.string().nullable().optional(),
});

/** The card print date can only be cleared ("mark as not printed"); printing sets it. */
export const updateMemberSchema = createMemberSchema.partial().extend({
  cardPrintedAt: z.null({ invalid_type_error: 'cardPrintedAt can only be set to null' }).optional(),
});

export const markCardsPrintedSchema = z.object({
  registrationNumbers: z
    .array(z.number().int().positive())
    .min(1)
    .max(1000)
    .transform((ids) => [...new Set(ids)]),
});

export const MEMBER_TABS = ['all', 'print', 'complete'] as const;
export const MEMBER_OCCUPATIONS = occupationEnum.options;
export const MEMBER_JOINED = ['month', '3m', 'year', 'old'] as const;
export const MEMBER_LAST_VISIT = ['30d', 'inactive90', 'never'] as const;

/** A comma list of occupations. An unknown value is refused. */
const occupationListSchema = z
  .string()
  .optional()
  .transform((val) =>
    (val ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
  )
  .pipe(z.array(occupationEnum));

/** The filters of the member list. `GET /members` and `GET /members/counts` share them. */
const memberFilterShape = {
  tab: z.enum(MEMBER_TABS).optional().default('all'),
  search: z.string().optional(),
  studyPlaces: z.string().optional(),
  occupations: occupationListSchema,
  joined: z.enum(MEMBER_JOINED).optional(),
  lastVisit: z.enum(MEMBER_LAST_VISIT).optional(),
};

export const memberQuerySchema = z.object({
  offset: z
    .string()
    .optional()
    .transform((val) => (val ? Number.parseInt(val, 10) : 0)),
  limit: z
    .string()
    .optional()
    .transform((val) => {
      const parsed = val ? Number.parseInt(val, 10) : 50;
      return Math.min(parsed, 100);
    }),
  ...memberFilterShape,
  sortBy: z
    .enum(['id', 'firstName', 'lastName', 'joinDate', 'name', 'createdAt', 'lastVisit'])
    .optional()
    .default('id'),
  order: z.enum(['asc', 'desc']).optional().default('asc'),
});

export const memberCountsQuerySchema = z.object(memberFilterShape);

export type CreateMemberInput = z.infer<typeof createMemberSchema>;
export type UpdateMemberInput = z.infer<typeof updateMemberSchema>;
export type MemberQueryInput = z.infer<typeof memberQuerySchema>;
export type MemberCountsQueryInput = z.infer<typeof memberCountsQuerySchema>;
export type MemberTab = (typeof MEMBER_TABS)[number];
export type MarkCardsPrintedInput = z.infer<typeof markCardsPrintedSchema>;
