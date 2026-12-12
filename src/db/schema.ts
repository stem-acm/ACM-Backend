import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  serial,
  smallint,
  text,
  time,
  timestamp,
  varchar,
} from 'drizzle-orm/pg-core';
import { DEFAULT_TIMEZONE } from '../schemas/timezoneSchema';

// Occupation enum
export const occupationEnum = pgEnum('occupation', [
  'student',
  'unemployed',
  'employee',
  'entrepreneur',
]);

// Day of week enum
export const dayOfWeekEnum = pgEnum('day_of_week', [
  'everyday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
]);

// Title enum
export const titleEnum = pgEnum('title', ['Miss', 'Mr', 'Mrs']);

// Gender enum
export const genderEnum = pgEnum('gender', ['male', 'female']);

// Users table
export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  username: varchar('username', { length: 255 }).notNull().unique(),
  password: varchar('password', { length: 255 }).notNull(),
  email: varchar('email', { length: 255 }).notNull().unique(),
  role: varchar('role', { length: 20 }).notNull().default('volunteer'),
  active: boolean('active').notNull().default(true),
  /** The member of this account (#109): optional, and a member has at most one account. */
  memberId: integer('member_id')
    .unique()
    .references(() => members.registrationNumber, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

export const rolePolicies = pgTable('role_policies', {
  role: varchar('role', { length: 20 }).primaryKey(),
  active: boolean('active').notNull().default(true),
  permissions: jsonb('permissions').$type<Record<string, boolean>>().notNull().default({}),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

// Application settings: one row (id 1) with one column per setting.
export const appSettings = pgTable(
  'app_settings',
  {
    id: smallint('id').primaryKey().default(1),
    timezone: varchar('timezone', { length: 64 }).notNull().default(DEFAULT_TIMEZONE),
    checkinSchedule: jsonb('checkin_schedule').$type<unknown>().notNull(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (t) => [check('app_settings_single_row', sql`${t.id} = 1`)]
);

// Members table
export const members = pgTable('members', {
  registrationNumber: serial('registration_number').primaryKey(),
  firstName: varchar('first_name', { length: 255 }).notNull(),
  lastName: varchar('last_name', { length: 255 }),
  title: titleEnum('title'),
  gender: genderEnum('gender'),
  birthDate: date('birth_date'),
  birthPlace: varchar('birth_place', { length: 255 }),
  address: text('address'),
  occupation: occupationEnum('occupation'),
  phoneNumber: varchar('phone_number', { length: 255 }),
  studyOrWorkPlace: varchar('study_or_work_place', { length: 255 }),
  joinDate: date('join_date'),
  profileImage: varchar('profile_image', { length: 500 }),
  cardPrintedAt: timestamp('card_printed_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

// Activities table
export const activities = pgTable('activities', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 255 }).notNull(),
  description: text('description'),
  emoji: varchar('emoji', { length: 10 }),
  isPeriodic: boolean('is_periodic').notNull().default(true),
  dayOfWeek: dayOfWeekEnum('day_of_week'),
  startTime: time('start_time').notNull(),
  endTime: time('end_time').notNull(),
  startDate: date('start_date'),
  endDate: date('end_date'),
  /** An inactive activity keeps its check-ins but takes no new check-in (#92). */
  isActive: boolean('is_active').notNull().default(true),
  /** A visitor badge is accepted only on an activity that accepts visitors (#56). */
  acceptsVisitors: boolean('accepts_visitors').notNull().default(false),
  createdBy: integer('created_by')
    .notNull()
    .references(() => users.id),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

/**
 * Visitor badges (#56): a visitor is not a member and has no row in `members`. A badge names no
 * person; its id is the number printed on it. A deactivated badge keeps its check-ins.
 */
export const visitorBadges = pgTable('visitor_badges', {
  id: serial('id').primaryKey(),
  label: varchar('label', { length: 60 }).notNull().unique(),
  isActive: boolean('is_active').notNull().default(true),
  createdBy: integer('created_by')
    .notNull()
    .references(() => users.id),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

// Checkins table: the check-in of a member (registration number) or of a visitor badge (#56).
export const checkins = pgTable(
  'checkins',
  {
    id: serial('id').primaryKey(),
    registrationNumber: integer('registration_number').references(() => members.registrationNumber),
    visitorBadgeId: integer('visitor_badge_id').references(() => visitorBadges.id),
    activityId: integer('activity_id')
      .notNull()
      .references(() => activities.id),
    checkInTime: timestamp('check_in_time').notNull().defaultNow(),
    checkOutTime: timestamp('check_out_time'),
    visitReason: varchar('visit_reason', { length: 500 }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    index('checkins_registration_number_check_in_time_idx').on(
      table.registrationNumber,
      table.checkInTime
    ),
    index('checkins_visitor_badge_id_check_in_time_idx').on(
      table.visitorBadgeId,
      table.checkInTime
    ),
    // Exactly one of the member and the visitor badge (#56).
    check(
      'checkins_member_or_visitor_badge',
      sql`(${table.registrationNumber} is null) <> (${table.visitorBadgeId} is null)`
    ),
  ]
);

export const volunteers = pgTable('volunteers', {
  id: serial('id').primaryKey(),
  registrationNumber: integer('registration_number').references(() => members.registrationNumber),
  joinDate: date('join_date'),
  role: varchar('role', { length: 255 }),
  expirationDate: date('expiration_date'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
  createdBy: integer('created_by')
    .notNull()
    .references(() => users.id),
});

export const bookLoans = pgTable('book_loans', {
  id: serial('id').primaryKey(),
  registrationNumber: integer('registration_number')
    .notNull()
    .references(() => members.registrationNumber),
  bookTitle: varchar('book_title', { length: 255 }).notNull(),
  borrowingDate: date('borrowing_date').notNull(),
  expectedReturnDate: date('expected_return_date').notNull(),
  effectiveReturnDate: date('effective_return_date'),
  createdBy: integer('created_by').references(() => users.id),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

// Audit logs: one row per logged insert, update or delete. Rows are only added, never changed.
export const auditLogs = pgTable(
  'audit_logs',
  {
    id: serial('id').primaryKey(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    actorId: integer('actor_id').notNull(),
    actorUsername: varchar('actor_username', { length: 255 }).notNull(),
    actorRole: varchar('actor_role', { length: 20 }).notNull(),
    type: varchar('type', { length: 64 }).notNull(),
    entity: varchar('entity', { length: 64 }).notNull(),
    entityId: varchar('entity_id', { length: 64 }).notNull(),
    entityLabel: varchar('entity_label', { length: 1024 }).notNull(),
    parentEntity: varchar('parent_entity', { length: 64 }),
    parentId: varchar('parent_id', { length: 64 }),
    parentLabel: varchar('parent_label', { length: 1024 }),
    changes: jsonb('changes').$type<Record<string, unknown>>().notNull(),
  },
  (table) => [
    index('audit_logs_created_at_idx').on(table.createdAt),
    index('audit_logs_type_idx').on(table.type),
    index('audit_logs_entity_entity_id_idx').on(table.entity, table.entityId),
    index('audit_logs_actor_id_idx').on(table.actorId),
  ]
);

// Type exports for TypeScript
export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;

export type Member = typeof members.$inferSelect;
export type NewMember = typeof members.$inferInsert;

export type Activity = typeof activities.$inferSelect;
export type NewActivity = typeof activities.$inferInsert;

export type VisitorBadge = typeof visitorBadges.$inferSelect;
export type NewVisitorBadge = typeof visitorBadges.$inferInsert;

export type Checkin = typeof checkins.$inferSelect;
export type NewCheckin = typeof checkins.$inferInsert;

export type Volunteer = typeof volunteers.$inferSelect;
export type NewVolunteer = typeof volunteers.$inferInsert;

export type BookLoan = typeof bookLoans.$inferSelect;
export type NewBookLoan = typeof bookLoans.$inferInsert;

export type AppSetting = typeof appSettings.$inferSelect;

export type AuditLog = typeof auditLogs.$inferSelect;
export type NewAuditLog = typeof auditLogs.$inferInsert;
