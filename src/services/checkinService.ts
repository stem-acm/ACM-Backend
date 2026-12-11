import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { db } from '@/db/drizzle';
import { activities, checkins, members, visitorBadges } from '@/db/schema';
import type { CheckinSchedule } from '@/schemas/checkinScheduleSchema';
import type {
  CheckinQueryInput,
  CreateCheckinInput,
  InRoomQueryInput,
  MemberCheckinInput,
  VerifyBadgeInput,
  VerifyMemberBadgeInput,
  VerifyVisitorBadgeInput,
  VisitorCheckinInput,
} from '@/schemas/checkinSchema';
import { getTimezone } from '@/services/appSettingsService';
import {
  type Actor,
  checkinPersonLabel,
  memberLabel,
  snapshot,
  writeLog,
} from '@/services/auditService';
import { getCheckinSchedule } from '@/services/checkinScheduleService';
import {
  type CheckinSlot,
  getCheckinSlot,
  getSlotOverview,
  getZoneDayBounds,
  validateCheckinTime,
} from '@/utils/checkinUtils';
import { verifyQRCode, verifyVisitorBadge } from '@/utils/qrUtils';

/**
 * The check-in of the member on the day of `now` (in the time zone of the app) that is in
 * `slot`, or `undefined`. The slot of a check-in comes from the current schedule: a check-in
 * that is now outside all slots (the schedule changed) has no slot and is never returned.
 */
export async function findCheckinInSlot(
  registrationNumber: number,
  slot: CheckinSlot,
  now: Date,
  schedule: CheckinSchedule,
  timeZone: string
) {
  const { start, end } = getZoneDayBounds(now, timeZone);
  const todaysCheckins = await db
    .select()
    .from(checkins)
    .where(
      and(
        eq(checkins.registrationNumber, registrationNumber),
        gte(checkins.checkInTime, start),
        lte(checkins.checkInTime, end)
      )
    )
    .orderBy(asc(checkins.id));
  return todaysCheckins.find(
    (checkin) => getCheckinSlot(checkin.checkInTime, schedule, timeZone) === slot
  );
}

/** The error of a check-in on an inactive activity. */
export const ACTIVITY_INACTIVE = 'This activity is inactive';

/** The error of a check-in of the member linked to the signed-in account (#111). */
export const OWN_BADGE = 'You cannot check in your own badge';

/** The signed-in user of a check-in, with the member linked to the account, if any. */
export type CheckinActor = Actor & { memberId?: number | null };

/** The errors of the check-in of a visitor badge (#56). */
export const VISITOR_BADGE_NOT_FOUND = 'Visitor badge not found';
export const VISITOR_BADGE_INACTIVE = 'This visitor badge is inactive';
export const ACTIVITY_REFUSES_VISITORS = 'This activity does not accept visitors';

/** The visitor badge of a check-in, as the reads of check-ins give it (#56). */
export interface CheckinVisitorBadge {
  id: number;
  label: string;
}

/** The activity of a check-in: it must exist and be active. */
async function findActiveActivity(activityId: number) {
  const [activity] = await db
    .select()
    .from(activities)
    .where(eq(activities.id, activityId))
    .limit(1);
  if (!activity) {
    throw new Error('Activity not found');
  }
  // A deactivated activity keeps its check-ins but takes no new one (#92).
  if (!activity.isActive) {
    throw new Error(ACTIVITY_INACTIVE);
  }
  return activity;
}

/**
 * The leaving time of a check-in at `checkInTime`, and the slot of the schedule: the leaving
 * time must be after the check-in time, and the check-in time inside a slot.
 */
async function validateTimes(checkInTime: Date, checkOutTimeInput: string | undefined) {
  const checkOutTime = checkOutTimeInput ? new Date(checkOutTimeInput) : undefined;
  if (checkOutTime && checkOutTime <= checkInTime) {
    throw new Error('Check-out time must be after check-in time');
  }

  // Read the schedule and the time zone once: the new scan and the earlier scans use the
  // same ones.
  const [schedule, timeZone] = await Promise.all([getCheckinSchedule(), getTimezone()]);
  const validation = validateCheckinTime(checkInTime, schedule, timeZone);
  if (!validation.allowed) {
    throw new Error(validation.reason);
  }
  return { checkOutTime, schedule, timeZone, slot: validation.slot };
}

/**
 * Creates a check-in at `now`, for a member badge or for a visitor badge (#56). The HTTP route
 * always passes the server clock: the `checkInTime` of a request is not used, so a client
 * cannot scan outside the schedule by sending another time. Tests pass `now` to scan at a
 * chosen instant.
 *
 * `actor` is the signed-in user. A check-in of a member badge from the mobile app
 * (`source: 'mobile'`) writes one `checkin.created` audit row in the transaction of the
 * insert; without `source` (the kiosk) no log is written. An account with a linked member
 * never checks in that member, whatever the source: its own check-in is made at the kiosk,
 * whose account has no linked member.
 */
export async function createCheckin(
  input: CreateCheckinInput,
  actor: CheckinActor,
  now: Date = new Date()
) {
  if ('visitorBadgeId' in input) {
    return createVisitorCheckin(input, now);
  }
  return createMemberCheckin(input, actor, now);
}

async function createMemberCheckin(input: MemberCheckinInput, actor: CheckinActor, now: Date) {
  // Verify QR code signature to prevent forged badges
  if (!verifyQRCode({ registrationNumber: input.registrationNumber, signature: input.signature })) {
    throw new Error('Invalid QR code signature');
  }

  // After the signature check: a forged badge keeps its own error.
  if (typeof actor.memberId === 'number' && actor.memberId === input.registrationNumber) {
    throw new Error(OWN_BADGE);
  }

  // Find member by registration number
  const [member] = await db
    .select()
    .from(members)
    .where(eq(members.registrationNumber, input.registrationNumber))
    .limit(1);

  if (!member) {
    throw new Error('Member not found');
  }

  const activity = await findActiveActivity(input.activityId);

  const checkInTime = now;
  const { checkOutTime, schedule, timeZone, slot } = await validateTimes(
    checkInTime,
    input.checkOutTime
  );

  // One scan per slot: refuse the scan if the member already has a scan of this day
  // in the same slot. The slot of an earlier scan comes from the current schedule; an
  // earlier scan that is now outside all slots (the schedule changed) has no slot and
  // does not block the new scan.
  if (
    slot &&
    (await findCheckinInSlot(member.registrationNumber, slot, checkInTime, schedule, timeZone))
  ) {
    throw new Error('Already scanned for this half day');
  }

  const newCheckin = await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(checkins)
      .values({
        registrationNumber: member.registrationNumber,
        activityId: input.activityId,
        checkInTime,
        checkOutTime,
        visitReason: input.visitReason,
      })
      .returning();
    if (input.source === 'mobile') {
      await writeLog(tx, actor, {
        type: 'checkin.created',
        entity: 'checkins',
        entityId: created.id,
        entityLabel: `${memberLabel(member)}, ${activity.name}`,
        parentEntity: 'members',
        parentId: member.registrationNumber,
        parentLabel: memberLabel(member),
        changes: {
          activityId: activity.id,
          activityName: activity.name,
          checkInTime: created.checkInTime,
          checkOutTime: created.checkOutTime,
        },
      });
    }
    return created;
  });

  // Return the complete checkin with member and activity details for SSE
  return {
    ...newCheckin,
    registrationNumber: member.registrationNumber,
    Member: member,
    VisitorBadge: null,
    Activity: activity,
  };
}

/**
 * The check-in of a visitor badge (#56). A visitor badge can be used several times: there is
 * no "one scan per slot" test, each scan creates a check-in. The schedule applies as for a
 * member badge.
 */
async function createVisitorCheckin(input: VisitorCheckinInput, now: Date) {
  if (!verifyVisitorBadge({ visitorBadgeId: input.visitorBadgeId, signature: input.signature })) {
    throw new Error('Invalid QR code signature');
  }

  const [badge] = await db
    .select()
    .from(visitorBadges)
    .where(eq(visitorBadges.id, input.visitorBadgeId))
    .limit(1);
  if (!badge) {
    throw new Error(VISITOR_BADGE_NOT_FOUND);
  }
  // A deactivated badge keeps its check-ins but takes no new one.
  if (!badge.isActive) {
    throw new Error(VISITOR_BADGE_INACTIVE);
  }

  const activity = await findActiveActivity(input.activityId);
  if (!activity.acceptsVisitors) {
    throw new Error(ACTIVITY_REFUSES_VISITORS);
  }

  const checkInTime = now;
  const { checkOutTime } = await validateTimes(checkInTime, input.checkOutTime);

  const [newCheckin] = await db
    .insert(checkins)
    .values({
      registrationNumber: null,
      visitorBadgeId: badge.id,
      activityId: activity.id,
      checkInTime,
      checkOutTime,
    })
    .returning();

  return {
    ...newCheckin,
    Member: null,
    VisitorBadge: { id: badge.id, label: badge.label },
    Activity: activity,
  };
}

/**
 * Adds the member, the visitor badge and the activity to each check-in row. A row has a member
 * or a visitor badge; the other one is `null` (#56).
 */
export async function withCheckinDetails<
  T extends {
    registrationNumber: number | null;
    visitorBadgeId: number | null;
    activityId: number;
  },
>(rows: T[]) {
  const ids = (values: (number | null)[]) => [
    ...new Set(values.filter((value): value is number => value !== null)),
  ];
  const memberIds = ids(rows.map((row) => row.registrationNumber));
  const badgeIds = ids(rows.map((row) => row.visitorBadgeId));
  const activityIds = ids(rows.map((row) => row.activityId));
  const [memberRows, badgeRows, activityRows] = await Promise.all([
    memberIds.length
      ? db.select().from(members).where(inArray(members.registrationNumber, memberIds))
      : [],
    badgeIds.length
      ? db
          .select({ id: visitorBadges.id, label: visitorBadges.label })
          .from(visitorBadges)
          .where(inArray(visitorBadges.id, badgeIds))
      : [],
    activityIds.length
      ? db.select().from(activities).where(inArray(activities.id, activityIds))
      : [],
  ]);
  const memberById = new Map(memberRows.map((row) => [row.registrationNumber, row]));
  const badgeById = new Map(badgeRows.map((row) => [row.id, row]));
  const activityById = new Map(activityRows.map((row) => [row.id, row]));
  return rows.map((row) => ({
    ...row,
    Member:
      row.registrationNumber === null ? null : (memberById.get(row.registrationNumber) ?? null),
    VisitorBadge:
      row.visitorBadgeId === null
        ? null
        : ((badgeById.get(row.visitorBadgeId) as CheckinVisitorBadge | undefined) ?? null),
    Activity: activityById.get(row.activityId) ?? null,
  }));
}

export async function getCheckins(query: CheckinQueryInput) {
  const { offset, limit, memberId, activityId, date, kind, sortBy, order } = query;

  let queryBuilder = db
    .select({
      id: checkins.id,
      registrationNumber: checkins.registrationNumber,
      visitorBadgeId: checkins.visitorBadgeId,
      activityId: checkins.activityId,
      checkInTime: checkins.checkInTime,
      checkOutTime: checkins.checkOutTime,
      visitReason: checkins.visitReason,
      createdAt: checkins.createdAt,
      updatedAt: checkins.updatedAt,
    })
    .from(checkins);

  // Apply filters
  const conditions = [];
  if (memberId) {
    conditions.push(eq(checkins.registrationNumber, memberId));
  }
  if (activityId) {
    conditions.push(eq(checkins.activityId, activityId));
  }
  // The check-ins of members or those of visitor badges (#56).
  if (kind === 'member') {
    conditions.push(isNotNull(checkins.registrationNumber));
  } else if (kind === 'visitor') {
    conditions.push(isNotNull(checkins.visitorBadgeId));
  }
  if (date) {
    const startOfDay = new Date(date);
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(date);
    endOfDay.setHours(23, 59, 59, 999);
    conditions.push(gte(checkins.checkInTime, startOfDay));
    conditions.push(lte(checkins.checkInTime, endOfDay));
  }

  // Get total count with same conditions
  let countQuery = db.select({ count: sql<number>`count(*)` }).from(checkins);
  if (conditions.length > 0) {
    countQuery = countQuery.where(and(...conditions)) as typeof countQuery;
  }
  const totalResult = await countQuery;
  const total = Number(totalResult[0]?.count || 0);

  // Apply filters to data query
  if (conditions.length > 0) {
    queryBuilder = queryBuilder.where(and(...conditions)) as typeof queryBuilder;
  }

  // Apply sorting
  const orderBy = order === 'desc' ? desc : asc;
  let sortedQuery = queryBuilder;
  switch (sortBy) {
    case 'checkInTime':
      sortedQuery = queryBuilder.orderBy(orderBy(checkins.checkInTime)) as typeof queryBuilder;
      break;
    case 'createdAt':
      sortedQuery = queryBuilder.orderBy(orderBy(checkins.createdAt)) as typeof queryBuilder;
      break;
    default:
      sortedQuery = queryBuilder.orderBy(orderBy(checkins.id)) as typeof queryBuilder;
  }

  // Apply pagination
  const data = await sortedQuery.limit(limit).offset(offset);

  // Get the member or the visitor badge, and the activity, of each check-in
  const checkinsWithMembersAndActivities = await withCheckinDetails(data);

  return {
    data: checkinsWithMembersAndActivities,
    pagination: {
      offset,
      limit,
      total,
      hasMore: offset + limit < total,
    },
  };
}

export async function getCheckinsByRegistrationNumber(
  registrationNumber: string,
  query: Omit<CheckinQueryInput, 'memberId'>
) {
  const parsedRegNum = Number.parseInt(registrationNumber, 10);
  if (Number.isNaN(parsedRegNum)) {
    throw new Error('Invalid registration number');
  }

  // Find member by registration number
  const [member] = await db
    .select()
    .from(members)
    .where(eq(members.registrationNumber, parsedRegNum))
    .limit(1);

  if (!member) {
    throw new Error('Member not found');
  }

  return getCheckins({ ...query, memberId: member.registrationNumber });
}

export async function getCheckinById(id: number) {
  const [checkin] = await db.select().from(checkins).where(eq(checkins.id, id)).limit(1);
  return checkin || null;
}

export async function deleteCheckin(id: number, actor: Actor) {
  return db.transaction(async (tx) => {
    // Resolve the label before the row is deleted.
    const [names] = await tx
      .select({
        firstName: members.firstName,
        lastName: members.lastName,
        badgeLabel: visitorBadges.label,
        activityName: activities.name,
      })
      .from(checkins)
      .leftJoin(members, eq(checkins.registrationNumber, members.registrationNumber))
      .leftJoin(visitorBadges, eq(checkins.visitorBadgeId, visitorBadges.id))
      .innerJoin(activities, eq(checkins.activityId, activities.id))
      .where(eq(checkins.id, id))
      .limit(1);

    const [deletedCheckin] = await tx.delete(checkins).where(eq(checkins.id, id)).returning();

    if (!deletedCheckin) {
      throw new Error('Check-in not found');
    }

    await writeLog(tx, actor, {
      type: 'checkin.deleted',
      entity: 'checkins',
      entityId: deletedCheckin.id,
      entityLabel: names
        ? `${checkinPersonLabel(names)}, ${names.activityName}`
        : String(deletedCheckin.id),
      changes: snapshot(deletedCheckin),
    });

    return deletedCheckin;
  });
}

export const VERIFY_STATUSES = [
  'CHECKED_IN',
  'NOT_CHECKED_IN',
  'NO_SLOT',
  'INVALID_BADGE',
] as const;
export type VerifyStatus = (typeof VERIFY_STATUSES)[number];

/** The URL path of the photo of a member, or `null` without a photo. */
export function photoUrl(profileImage: string | null): string | null {
  return profileImage ? `/uploads/${profileImage}` : null;
}

/** A check-in found by a badge check: its id, its time and the name of its activity. */
type VerifiedCheckin = { id: number; time: Date; activity: string };

async function verifiedCheckin(found: { id: number; checkInTime: Date; activityId: number }) {
  const [activity] = await db
    .select({ name: activities.name })
    .from(activities)
    .where(eq(activities.id, found.activityId))
    .limit(1);
  return { id: found.id, time: found.checkInTime, activity: activity?.name ?? '' };
}

/**
 * The most recent check-in of a visitor badge on the day of `now` that is in `slot` and still
 * in the room: no leaving time, or a leaving time after `now` (#56). A visitor badge can have
 * several check-ins in one slot.
 */
async function findVisitorCheckinInRoom(
  visitorBadgeId: number,
  slot: CheckinSlot,
  now: Date,
  schedule: CheckinSchedule,
  timeZone: string
) {
  const { start, end } = getZoneDayBounds(now, timeZone);
  const rows = await db
    .select()
    .from(checkins)
    .where(
      and(
        eq(checkins.visitorBadgeId, visitorBadgeId),
        gte(checkins.checkInTime, start),
        lte(checkins.checkInTime, end),
        or(isNull(checkins.checkOutTime), gt(checkins.checkOutTime, now))
      )
    )
    .orderBy(desc(checkins.checkInTime), desc(checkins.id));
  return rows.find((checkin) => getCheckinSlot(checkin.checkInTime, schedule, timeZone) === slot);
}

/**
 * Tells whether the member of a badge, or a visitor badge (#56), has a check-in in the current
 * slot. It changes no check-in. Each call writes one audit row (`member.badge_verified` or
 * `visitor_badge.verified`), in a transaction: when the row cannot be written, the call fails
 * and gives no result.
 *
 * A wrong signature and an unknown member give the same `INVALID_BADGE` answer, so that the
 * answer does not tell which registration numbers exist. For a visitor badge, an inactive
 * badge also gives `INVALID_BADGE`.
 */
export async function verifyBadge(input: VerifyBadgeInput, actor: Actor, now: Date = new Date()) {
  // Read the schedule and the time zone once, as `createCheckin` does.
  const [schedule, timeZone] = await Promise.all([getCheckinSchedule(), getTimezone()]);
  const overview = getSlotOverview(now, schedule, timeZone);

  const result =
    'visitorBadgeId' in input
      ? await verifyVisitorBadgeCheck(input, actor, now, overview, schedule, timeZone)
      : await verifyMemberBadge(input, actor, now, overview, schedule, timeZone);

  return {
    ...result,
    nextSlot: overview.nextSlot,
    todaySlots: overview.todaySlots,
    closedToday: overview.closedToday,
    now: { day: overview.day, time: overview.time },
    timezone: timeZone,
    serverTime: now.toISOString(),
  };
}

type SlotOverview = ReturnType<typeof getSlotOverview>;

async function verifyMemberBadge(
  input: VerifyMemberBadgeInput,
  actor: Actor,
  now: Date,
  overview: SlotOverview,
  schedule: CheckinSchedule,
  timeZone: string
) {
  const { registrationNumber, signature } = input;
  const [member] = verifyQRCode({ registrationNumber, signature })
    ? await db
        .select()
        .from(members)
        .where(eq(members.registrationNumber, registrationNumber))
        .limit(1)
    : [];

  let status: VerifyStatus;
  let checkIn: VerifiedCheckin | null = null;
  if (!member) {
    status = 'INVALID_BADGE';
  } else if (!overview.slot) {
    status = 'NO_SLOT';
  } else {
    const found = await findCheckinInSlot(
      member.registrationNumber,
      overview.slot.id,
      now,
      schedule,
      timeZone
    );
    if (found) {
      checkIn = await verifiedCheckin(found);
      status = 'CHECKED_IN';
    } else {
      status = 'NOT_CHECKED_IN';
    }
  }

  const slot = member && overview.slot ? overview.slot : null;
  // The signature is never stored.
  await db.transaction(async (tx) => {
    await writeLog(tx, actor, {
      type: 'member.badge_verified',
      entity: 'members',
      entityId: registrationNumber,
      entityLabel: member ? memberLabel(member) : `Unknown badge #${registrationNumber}`,
      changes: { status, slot: slot?.id ?? null, checkinId: checkIn?.id ?? null },
    });
  });

  return {
    status,
    member: member
      ? {
          registrationNumber: member.registrationNumber,
          firstName: member.firstName,
          lastName: member.lastName,
          photoUrl: photoUrl(member.profileImage),
        }
      : null,
    visitorBadge: null,
    slot: slot ? { day: slot.day, start: slot.start, end: slot.end } : null,
    checkIn,
  };
}

/** The check of a visitor badge (#56). */
async function verifyVisitorBadgeCheck(
  input: VerifyVisitorBadgeInput,
  actor: Actor,
  now: Date,
  overview: SlotOverview,
  schedule: CheckinSchedule,
  timeZone: string
) {
  const { visitorBadgeId, signature } = input;
  const [badge] = verifyVisitorBadge({ visitorBadgeId, signature })
    ? await db.select().from(visitorBadges).where(eq(visitorBadges.id, visitorBadgeId)).limit(1)
    : [];
  // A deactivated badge is refused at the scan: it is not a valid badge.
  const valid = badge?.isActive ? badge : undefined;

  let status: VerifyStatus;
  let checkIn: VerifiedCheckin | null = null;
  if (!valid) {
    status = 'INVALID_BADGE';
  } else if (!overview.slot) {
    status = 'NO_SLOT';
  } else {
    const found = await findVisitorCheckinInRoom(
      valid.id,
      overview.slot.id,
      now,
      schedule,
      timeZone
    );
    if (found) {
      checkIn = await verifiedCheckin(found);
      status = 'CHECKED_IN';
    } else {
      status = 'NOT_CHECKED_IN';
    }
  }

  const slot = valid && overview.slot ? overview.slot : null;
  // The signature is never stored.
  await db.transaction(async (tx) => {
    await writeLog(tx, actor, {
      type: 'visitor_badge.verified',
      entity: 'visitor_badges',
      entityId: visitorBadgeId,
      entityLabel: badge ? badge.label : `Unknown visitor badge #${visitorBadgeId}`,
      changes: { status, slot: slot?.id ?? null, checkinId: checkIn?.id ?? null },
    });
  });

  return {
    status,
    member: null,
    visitorBadge: valid ? { id: valid.id, label: valid.label } : null,
    slot: slot ? { day: slot.day, start: slot.start, end: slot.end } : null,
    checkIn,
  };
}

/** The fields of a check-in that `toInRoomItem` reads. */
export interface InRoomSource {
  id: number;
  registrationNumber: number | null;
  visitorBadgeId?: number | null;
  activityId: number;
  checkInTime: Date | string;
  checkOutTime: Date | string | null;
  visitReason: string | null;
  /** `null` for the check-in of a visitor badge (#56). */
  Member: {
    registrationNumber: number;
    firstName: string;
    lastName: string | null;
    profileImage: string | null;
  } | null;
  /** `null` (or missing) for the check-in of a member (#56). */
  VisitorBadge?: CheckinVisitorBadge | null;
  Activity: { id: number; name: string };
}

/**
 * The reduced check-in that a user without `checkins.view` receives: no address, phone number
 * or other personal field of the member.
 */
export function toInRoomItem(row: InRoomSource) {
  return {
    id: row.id,
    registrationNumber: row.registrationNumber,
    visitorBadgeId: row.visitorBadgeId ?? null,
    activityId: row.activityId,
    checkInTime: row.checkInTime,
    checkOutTime: row.checkOutTime ?? null,
    visitReason: row.visitReason ?? null,
    Member: row.Member
      ? {
          registrationNumber: row.Member.registrationNumber,
          firstName: row.Member.firstName,
          lastName: row.Member.lastName,
          profileImage: row.Member.profileImage,
        }
      : null,
    VisitorBadge: row.VisitorBadge
      ? { id: row.VisitorBadge.id, label: row.VisitorBadge.label }
      : null,
    Activity: { id: row.Activity.id, name: row.Activity.name },
  };
}

/**
 * The check-ins of today (in the time zone of the app) that are still in the room: without a
 * check-out time or with a check-out time after `now`. Newest first, with cursor pagination
 * on the id: `before` returns the rows with a smaller id, so a new check-in between two pages
 * does not move the rows of the next page. Since #65 the check-in time is the server clock,
 * so the order of the ids is the order of the check-in times.
 *
 * `full` gives the full member and activity rows (users with `checkins.view`); else each row
 * is reduced by `toInRoomItem`.
 */
export async function getInRoomCheckins(
  { limit, before }: InRoomQueryInput,
  full: boolean,
  now: Date = new Date()
) {
  const [schedule, timeZone] = await Promise.all([getCheckinSchedule(), getTimezone()]);
  const { start, end } = getZoneDayBounds(now, timeZone);
  const inRoom: SQL[] = [
    gte(checkins.checkInTime, start),
    lte(checkins.checkInTime, end),
    or(isNull(checkins.checkOutTime), gt(checkins.checkOutTime, now)) as SQL,
  ];

  const [{ count }] = await db
    .select({ count: sql<number>`count(*)` })
    .from(checkins)
    .where(and(...inRoom));

  // A check-in has a member or a visitor badge (#56): left joins on both.
  const rows = await db
    .select({
      checkin: checkins,
      Member: members,
      VisitorBadge: { id: visitorBadges.id, label: visitorBadges.label },
      Activity: activities,
    })
    .from(checkins)
    .leftJoin(members, eq(checkins.registrationNumber, members.registrationNumber))
    .leftJoin(visitorBadges, eq(checkins.visitorBadgeId, visitorBadges.id))
    .innerJoin(activities, eq(checkins.activityId, activities.id))
    .where(and(...inRoom, ...(before ? [lt(checkins.id, before)] : [])))
    .orderBy(desc(checkins.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit).map(({ checkin, Member, VisitorBadge, Activity }) => {
    const row = { ...checkin, Member, VisitorBadge, Activity };
    return full ? row : toInRoomItem(row);
  });
  const slot = getSlotOverview(now, schedule, timeZone).slot;

  return {
    data: {
      checkins: page,
      slot: slot ? { day: slot.day, start: slot.start, end: slot.end } : null,
      timezone: timeZone,
      serverTime: now.toISOString(),
    },
    pagination: {
      limit,
      total: Number(count ?? 0),
      hasMore,
      nextBefore: hasMore ? page[page.length - 1].id : null,
    },
  };
}
