import { and, asc, count, eq, gt, gte, isNull, lte, or, sql } from 'drizzle-orm';
import { db } from '@/db/drizzle';
import { activities, bookLoans, checkins, members, visitorBadges } from '@/db/schema';
import type { OverdueLoans, TodayActivity, TodayActivityStatus } from '@/schemas/dashboardSchema';
import { todayCondition } from '@/services/activityService';
import { getTimezone } from '@/services/appSettingsService';
import { bookLoanStatusCondition } from '@/services/bookLoanService';
import { tabCondition } from '@/services/memberService';
import { getZoneDayAndDate, getZoneDayAndTime, getZoneDayOffset } from '@/utils/checkinUtils';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The first and the last millisecond of a day in the time zone of the app: the day of `now`,
 * or the `YYYY-MM-DD` date when one is given.
 */
function dayBounds(now: Date, timeZone: string, date?: string): { start: Date; end: Date } {
  const today = getZoneDayAndDate(now, timeZone).date;
  const offset = date ? Math.round((Date.parse(date) - Date.parse(today)) / DAY_MS) : 0;
  const start = getZoneDayOffset(now, offset, timeZone).start;
  const next = getZoneDayOffset(now, offset + 1, timeZone).start;
  return { start, end: new Date(next.getTime() - 1) };
}

/**
 * The status of each activity of a day from the `HH:mm` time of the clock. The activities must
 * be sorted by start time. `ended`: the end time is past. `now`: it has started and has not
 * ended. `next`: the first one that has not started. `later`: the other ones not started.
 */
export function activityStatuses(
  rows: { startTime: string; endTime: string }[],
  time: string
): TodayActivityStatus[] {
  const clock = `${time}:00`;
  let nextGiven = false;
  return rows.map((row) => {
    if (row.endTime <= clock) return 'ended';
    if (row.startTime <= clock) return 'now';
    if (nextGiven) return 'later';
    nextGiven = true;
    return 'next';
  });
}

/** The activities of today with their check-ins of today and their status. */
async function getTodayActivities(
  now: Date,
  timeZone: string,
  bounds: { start: Date; end: Date }
): Promise<TodayActivity[]> {
  const { day, date } = getZoneDayAndDate(now, timeZone);
  const checkinCount = sql<number>`(
    select count(*) from ${checkins}
    where ${checkins}.activity_id = ${activities}.id
      and ${checkins}.check_in_time >= ${bounds.start.toISOString()}::timestamptz at time zone 'UTC'
      and ${checkins}.check_in_time <= ${bounds.end.toISOString()}::timestamptz at time zone 'UTC'
  )`;
  const rows = await db
    .select({
      id: activities.id,
      name: activities.name,
      emoji: activities.emoji,
      startTime: activities.startTime,
      endTime: activities.endTime,
      checkinCount: checkinCount.mapWith(Number),
    })
    .from(activities)
    // An inactive activity takes no check-in: it is not on the program of the day (#92).
    .where(and(todayCondition(day, date), eq(activities.isActive, true)))
    .orderBy(
      asc(activities.startTime),
      asc(activities.endTime),
      asc(activities.name),
      asc(activities.id)
    );
  const statuses = activityStatuses(rows, getZoneDayAndTime(now, timeZone).time);
  return rows.map((row, index) => ({ ...row, status: statuses[index] }));
}

/** The loans past their expected return date (the "overdue" filter of the Books page). */
async function getOverdueLoans(): Promise<OverdueLoans> {
  const [row] = await db
    .select({
      count: count(),
      oldestDaysLate: sql<number | null>`current_date - min(${bookLoans.expectedReturnDate})`,
    })
    .from(bookLoans)
    .where(bookLoanStatusCondition('overdue'));
  const total = Number(row?.count ?? 0);
  return {
    count: total,
    oldestDaysLate: total > 0 && row?.oldestDaysLate != null ? Number(row.oldestDaysLate) : null,
  };
}

/** The work queues of the member list: cards to print (R5) and profiles to complete (R3). */
async function getMemberQueues() {
  const queue = (tab: 'print' | 'complete') =>
    sql<number>`count(*) filter (where ${tabCondition(tab)})`.mapWith(Number);
  const [row] = await db
    .select({ cardsToPrint: queue('print'), profilesToComplete: queue('complete') })
    .from(members);
  return {
    cardsToPrint: row?.cardsToPrint ?? 0,
    profilesToComplete: row?.profilesToComplete ?? 0,
  };
}

/** The check-ins of today and the ones still in the room (no check-out, or one after `now`). */
async function getCheckinCounts(now: Date, bounds: { start: Date; end: Date }) {
  const ofToday = and(
    gte(checkins.checkInTime, bounds.start),
    lte(checkins.checkInTime, bounds.end)
  );
  const [row] = await db
    .select({
      visitsToday: count(),
      inRoom: sql<number>`count(*) filter (where ${or(
        isNull(checkins.checkOutTime),
        gt(checkins.checkOutTime, now)
      )})`.mapWith(Number),
    })
    .from(checkins)
    .where(ofToday);
  return { visitsToday: Number(row?.visitsToday ?? 0), inRoom: row?.inRoom ?? 0 };
}

/**
 * The data of the home page. "Today" is the day of `now` in the time zone of the app. `date`
 * selects another day for the `checkins` list only.
 */
export async function getDashboardStats(date?: string, now: Date = new Date()) {
  const timeZone = await getTimezone();
  const today = dayBounds(now, timeZone);
  const listDay = date ? dayBounds(now, timeZone, date) : today;

  // Get check-ins for the date
  const checkinsList = await db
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
    .from(checkins)
    .where(and(gte(checkins.checkInTime, listDay.start), lte(checkins.checkInTime, listDay.end)));

  // Get member (or visitor badge, #56) and activity details for each check-in
  const checkinsWithDetails = await Promise.all(
    checkinsList.map(async (checkin) => {
      const [member] =
        checkin.registrationNumber === null
          ? []
          : await db
              .select()
              .from(members)
              .where(eq(members.registrationNumber, checkin.registrationNumber))
              .limit(1);

      const [visitorBadge] =
        checkin.visitorBadgeId === null
          ? []
          : await db
              .select({ id: visitorBadges.id, label: visitorBadges.label })
              .from(visitorBadges)
              .where(eq(visitorBadges.id, checkin.visitorBadgeId))
              .limit(1);

      const [activity] = await db
        .select()
        .from(activities)
        .where(eq(activities.id, checkin.activityId))
        .limit(1);

      return {
        ...checkin,
        Member: member || null,
        VisitorBadge: visitorBadge || null,
        Activity: activity || null,
      };
    })
  );

  // Get total counts
  const [membersCount] = await db.select({ count: sql<number>`count(*)` }).from(members);

  // Only the active activities: the inactive ones take no new check-in (#92).
  const [activitiesCount] = await db
    .select({ count: sql<number>`count(*)` })
    .from(activities)
    .where(eq(activities.isActive, true));

  const [checkinCounts, overdueLoans, memberQueues, todayActivities] = await Promise.all([
    getCheckinCounts(now, today),
    getOverdueLoans(),
    getMemberQueues(),
    getTodayActivities(now, timeZone, today),
  ]);

  return {
    checkins: checkinsWithDetails,
    members: Number(membersCount?.count || 0),
    activities: Number(activitiesCount?.count || 0),
    visitsToday: checkinCounts.visitsToday,
    inRoom: checkinCounts.inRoom,
    overdueLoans,
    cardsToPrint: memberQueues.cardsToPrint,
    profilesToComplete: memberQueues.profilesToComplete,
    todayActivities,
  };
}
