import { and, asc, desc, eq, getTableColumns, ilike, isNull, or, sql } from 'drizzle-orm';
import { db } from '@/db/drizzle';
import { activities, checkins, members, visitorBadges } from '@/db/schema';
import type {
  ActivityQueryInput,
  CreateActivityInput,
  UpdateActivityInput,
} from '@/schemas/activitySchema';
import { getTimezone } from '@/services/appSettingsService';
import {
  type Actor,
  checkinPersonLabel,
  diffRows,
  snapshot,
  writeLog,
} from '@/services/auditService';
import { getZoneDayAndDate } from '@/utils/checkinUtils';

export async function createActivity(input: CreateActivityInput, actor: Actor) {
  return db.transaction(async (tx) => {
    const [newActivity] = await tx
      .insert(activities)
      .values({
        ...input,
        createdBy: actor.id,
      })
      .returning();
    await writeLog(tx, actor, {
      type: 'activity.created',
      entity: 'activities',
      entityId: newActivity.id,
      entityLabel: newActivity.name,
      changes: snapshot(newActivity),
    });
    return newActivity;
  });
}

/**
 * The activities of a day of the week for the filter of the admin list: those of that day
 * and those of every day. `everyday` gives only the activities of every day.
 */
export function dayOfWeekCondition(day: NonNullable<ActivityQueryInput['dayOfWeek']>) {
  if (day === 'everyday') return eq(activities.dayOfWeek, 'everyday');
  return or(eq(activities.dayOfWeek, 'everyday'), eq(activities.dayOfWeek, day));
}

/**
 * The activities of a period, `date` being today (YYYY-MM-DD). An activity without dates is
 * current: it has no start and no end.
 */
export function periodCondition(period: NonNullable<ActivityQueryInput['period']>, date: string) {
  switch (period) {
    case 'upcoming':
      return sql`${activities.startDate} > ${date}`;
    case 'ended':
      return sql`${activities.endDate} < ${date}`;
    default:
      return and(
        or(isNull(activities.startDate), sql`${activities.startDate} <= ${date}`),
        or(isNull(activities.endDate), sql`${activities.endDate} >= ${date}`)
      );
  }
}

/** An activity is fresh during this number of days. Its freshness goes from 1 to 0. */
export const FRESHNESS_DAYS = 30;

/** The part of freshness in the score of an activity. The other part is its check-ins. */
export const FRESHNESS_WEIGHT = 0.5;

/**
 * The columns carry their table name: Drizzle writes a bare "id" in a one-table query, which
 * would be the id of the check-in inside the subquery.
 */
const checkinCount = sql<number>`(select count(*) from ${checkins} where ${checkins}.activity_id = ${activities}.id)`;

const isEveryday = sql`(${activities.dayOfWeek} is not distinct from 'everyday')`;

/**
 * The activities of a day: the activities of every day, the periodic activities of that day
 * of the week and the dated activities whose dates include that day.
 */
export function todayCondition(day: string, date: string) {
  return or(
    eq(activities.dayOfWeek, 'everyday'),
    and(eq(activities.isPeriodic, true), sql`${activities.dayOfWeek}::text = ${day}`),
    and(
      eq(activities.isPeriodic, false),
      sql`${activities.startDate} <= ${date}`,
      sql`${activities.endDate} >= ${date}`
    )
  );
}

/**
 * The order of the check-in page (stem-acm/ACM-Frontend#207).
 *
 * First the activities of today only (a day of the week or dates), newest first. Then the
 * activities of every day, best score first. The score is a weighted sum of two numbers
 * between 0 and 1:
 *
 * - freshness: 1 at the creation, 0 after `FRESHNESS_DAYS` days;
 * - check-ins: the number of check-ins, divided by the highest number among the activities
 *   of every day in the list.
 *
 * So a new activity is near the top although it has no check-in, and goes down in a month
 * if members do not choose it.
 */
function checkinPageOrder(now: Date) {
  const ageDays = sql`(extract(epoch from (${now.toISOString()}::timestamptz at time zone 'UTC') - ${activities.createdAt}) / 86400.0)`;
  const freshness = sql`least(1, greatest(0, 1 - ${ageDays} / ${FRESHNESS_DAYS}))`;
  const mostCheckins = sql`max(case when ${isEveryday} then ${checkinCount} end) over ()`;
  const popularity = sql`coalesce(${checkinCount}::float / nullif(${mostCheckins}, 0), 0)`;
  const score = sql`(${FRESHNESS_WEIGHT} * ${freshness} + ${1 - FRESHNESS_WEIGHT} * ${popularity})`;
  return [
    sql`case when ${isEveryday} then 1 else 0 end`,
    sql`case when ${isEveryday} then ${score} end desc nulls last`,
    desc(activities.createdAt),
    desc(activities.id),
  ];
}

export async function getActivities(query: ActivityQueryInput, now = new Date()) {
  const { offset, limit, sortBy, order, search, today, isActive, isPeriodic, dayOfWeek, period } =
    query;

  // Build where conditions
  const conditions = [];
  if (search) {
    conditions.push(or(ilike(activities.name, `%${search}%`)));
  }
  // Without `isActive`, the list has every activity: the admin table shows the inactive ones.
  if (isActive !== undefined) {
    conditions.push(eq(activities.isActive, isActive));
  }
  if (isPeriodic !== undefined) {
    conditions.push(eq(activities.isPeriodic, isPeriodic));
  }
  if (dayOfWeek) {
    conditions.push(dayOfWeekCondition(dayOfWeek));
  }
  if (today || period) {
    // "Today" is the day in the time zone of the app, as for the opening hours.
    const { day, date } = getZoneDayAndDate(now, await getTimezone());
    if (today) conditions.push(todayCondition(day, date));
    if (period) conditions.push(periodCondition(period, date));
  }

  // Get total count
  let countQuery = db.select({ count: sql<number>`count(*)` }).from(activities);
  if (conditions.length > 0) {
    countQuery = countQuery.where(and(...conditions)) as typeof countQuery;
  }
  const totalResult = await countQuery;
  const total = Number(totalResult[0]?.count || 0);

  // Build query. `checkinCount` is the number of check-ins of the activity (#93).
  let dataQuery = db
    .select({
      ...getTableColumns(activities),
      checkinCount: checkinCount.mapWith(Number),
    })
    .from(activities);
  if (conditions.length > 0) {
    dataQuery = dataQuery.where(and(...conditions)) as typeof dataQuery;
  }

  // Apply sorting
  const orderBy = order === 'desc' ? desc : asc;
  if (today) {
    dataQuery = dataQuery.orderBy(...checkinPageOrder(now)) as typeof dataQuery;
  } else {
    switch (sortBy) {
      case 'name':
        dataQuery = dataQuery.orderBy(orderBy(activities.name)) as typeof dataQuery;
        break;
      case 'createdAt':
        dataQuery = dataQuery.orderBy(orderBy(activities.createdAt)) as typeof dataQuery;
        break;
      default:
        dataQuery = dataQuery.orderBy(orderBy(activities.id)) as typeof dataQuery;
    }
  }

  // Apply pagination
  const data = await dataQuery.limit(limit).offset(offset);

  return {
    data,
    pagination: {
      offset,
      limit,
      total,
      hasMore: offset + limit < total,
    },
  };
}

export async function getActivityById(id: number) {
  const [activity] = await db.select().from(activities).where(eq(activities.id, id)).limit(1);
  return activity || null;
}

export async function updateActivity(id: number, input: UpdateActivityInput, actor: Actor) {
  return db.transaction(async (tx) => {
    const [before] = await tx.select().from(activities).where(eq(activities.id, id)).limit(1);
    if (!before) {
      throw new Error('Activity not found');
    }

    const [updatedActivity] = await tx
      .update(activities)
      .set({
        ...input,
        updatedAt: new Date(),
      })
      .where(eq(activities.id, id))
      .returning();

    if (!updatedActivity) {
      throw new Error('Activity not found');
    }

    const changes = diffRows(before, updatedActivity);
    if (Object.keys(changes).length > 0) {
      await writeLog(tx, actor, {
        type: 'activity.updated',
        entity: 'activities',
        entityId: updatedActivity.id,
        entityLabel: updatedActivity.name,
        changes,
      });
    }
    return updatedActivity;
  });
}

export async function deleteActivity(id: number, actor: Actor) {
  return db.transaction(async (tx) => {
    const [activity] = await tx.select().from(activities).where(eq(activities.id, id)).limit(1);
    if (!activity) {
      throw new Error('Activity not found');
    }
    const parent = {
      parentEntity: 'activities' as const,
      parentId: activity.id,
      parentLabel: activity.name,
    };

    // Resolve the labels of the linked check-ins before they are deleted.
    // A check-in has a member or a visitor badge (#56).
    const checkinMembers = await tx
      .select({
        id: checkins.id,
        firstName: members.firstName,
        lastName: members.lastName,
        badgeLabel: visitorBadges.label,
      })
      .from(checkins)
      .leftJoin(members, eq(checkins.registrationNumber, members.registrationNumber))
      .leftJoin(visitorBadges, eq(checkins.visitorBadgeId, visitorBadges.id))
      .where(eq(checkins.activityId, id));
    const memberNames = new Map(checkinMembers.map((row) => [row.id, checkinPersonLabel(row)]));

    // Delete associated check-ins
    const deletedCheckins = await tx
      .delete(checkins)
      .where(eq(checkins.activityId, id))
      .returning();

    const [deletedActivity] = await tx.delete(activities).where(eq(activities.id, id)).returning();

    if (!deletedActivity) {
      throw new Error('Activity not found');
    }

    for (const checkin of deletedCheckins) {
      await writeLog(tx, actor, {
        type: 'checkin.cascade_deleted',
        entity: 'checkins',
        entityId: checkin.id,
        entityLabel: `${memberNames.get(checkin.id) ?? ''}, ${parent.parentLabel}`,
        ...parent,
        changes: snapshot(checkin),
      });
    }
    // Written last so that, newest first, the activity comes before its check-ins.
    await writeLog(tx, actor, {
      type: 'activity.deleted',
      entity: 'activities',
      entityId: deletedActivity.id,
      entityLabel: parent.parentLabel,
      changes: snapshot(deletedActivity),
    });

    return deletedActivity;
  });
}
