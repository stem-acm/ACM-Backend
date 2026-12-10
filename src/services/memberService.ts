import {
  and,
  asc,
  type Column,
  desc,
  eq,
  getTableColumns,
  inArray,
  type SQL,
  sql,
} from 'drizzle-orm';
import { db } from '@/db/drizzle';
import { activities, checkins, members, volunteers } from '@/db/schema';
import {
  type CreateMemberInput,
  MEMBER_JOINED,
  MEMBER_LAST_VISIT,
  MEMBER_OCCUPATIONS,
  type MemberCountsQueryInput,
  type MemberQueryInput,
  type MemberTab,
  type UpdateMemberInput,
} from '@/schemas/memberSchema';
import { getTimezone } from '@/services/appSettingsService';
import { type Actor, diffRows, memberLabel, snapshot, writeLog } from '@/services/auditService';
import { getZoneDayAndDate, getZoneDayOffset } from '@/utils/checkinUtils';
import { signQRCode } from '@/utils/qrUtils';
import { searchCondition } from '@/utils/searchUtils';

type MemberPhotoInput = { profileImage?: string | null };

export async function createMember(input: CreateMemberInput & MemberPhotoInput, actor: Actor) {
  return db.transaction(async (tx) => {
    const [newMember] = await tx.insert(members).values(input).returning();
    await writeLog(tx, actor, {
      type: 'member.created',
      entity: 'members',
      entityId: newMember.registrationNumber,
      entityLabel: memberLabel(newMember),
      changes: snapshot(newMember),
    });
    return newMember;
  });
}

export async function getStudyPlaces() {
  const rows = await db
    .selectDistinct({ value: members.studyOrWorkPlace })
    .from(members)
    .where(
      and(sql`${members.studyOrWorkPlace} IS NOT NULL`, sql`${members.studyOrWorkPlace} != ''`)
    )
    .orderBy(members.studyOrWorkPlace);

  // Deduplicate case-insensitively and trim whitespace
  // (PG SELECT DISTINCT is case-sensitive and treats trailing spaces as significant)
  const seen = new Set<string>();
  return rows
    .map((r) => r.value?.trim() ?? '')
    .filter((place) => {
      if (!place) return false;
      const key = place.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort();
}

/**
 * The latest check-in time of the member of the outer query, or NULL. The two columns are
 * written with their table: Drizzle leaves the table name out of a query on one table, and
 * the two tables have a `registration_number` column.
 */
const lastVisitSql = sql<Date | null>`(
  select max(${checkins}.${sql.identifier(checkins.checkInTime.name)}) from ${checkins}
  where ${checkins}.${sql.identifier(checkins.registrationNumber.name)}
    = ${members}.${sql.identifier(members.registrationNumber.name)}
)`;

const blank = (column: Column) => sql`(${column} is null or trim(${column}) = '')`;

/**
 * An incomplete profile (R3): at least one of these eight fields printed on the member card is
 * empty: photo, title, first name, last name, phone number, birth date, birth place, address.
 * Join date, occupation and place of work / study are on the card too, but the rule skips them.
 */
const incompleteProfile = sql`(${sql.join(
  [
    blank(members.profileImage),
    sql`${members.title} is null`,
    blank(members.firstName),
    blank(members.lastName),
    blank(members.phoneNumber),
    sql`${members.birthDate} is null`,
    blank(members.birthPlace),
    blank(members.address),
  ],
  sql` or `
)})`;

/** The filter groups of the member list. The counts of a group leave its own filter out. */
type MemberFilterGroup = 'occupations' | 'studyPlaces' | 'joined' | 'lastVisit';

/** The instant and the time zone that the date filters use. */
interface MemberFilterContext {
  now: Date;
  timeZone: string;
}

/** The condition of a work queue of the member list (R5 for `print`, R3 for `complete`). */
export function tabCondition(tab: MemberTab): SQL | undefined {
  if (tab === 'print') return sql`(not ${incompleteProfile} and ${members.cardPrintedAt} is null)`;
  if (tab === 'complete') return incompleteProfile;
  return undefined;
}

function studyPlaceList(studyPlaces: string | undefined): string[] {
  return (studyPlaces ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function joinedCondition(
  joined: NonNullable<MemberCountsQueryInput['joined']>,
  { now, timeZone }: MemberFilterContext
): SQL {
  const today = getZoneDayAndDate(now, timeZone).date;
  const [year, month] = today.split('-');
  switch (joined) {
    case 'month': {
      const next =
        month === '12'
          ? `${Number(year) + 1}-01-01`
          : `${year}-${String(Number(month) + 1).padStart(2, '0')}-01`;
      return sql`(${members.joinDate} >= ${`${year}-${month}-01`} and ${members.joinDate} < ${next})`;
    }
    case '3m':
      return sql`${members.joinDate} >= ${getZoneDayOffset(now, -92, timeZone).date}`;
    case 'year':
      return sql`(${members.joinDate} >= ${`${year}-01-01`} and ${members.joinDate} < ${`${Number(year) + 1}-01-01`})`;
    default:
      return sql`${members.joinDate} < ${getZoneDayOffset(now, -365, timeZone).date}`;
  }
}

function lastVisitCondition(
  lastVisit: NonNullable<MemberCountsQueryInput['lastVisit']>,
  { now, timeZone }: MemberFilterContext
): SQL {
  // A Date in a raw `sql` needs the column encoder: postgres-js refuses a bare Date parameter.
  const limit = (days: number) =>
    sql.param(getZoneDayOffset(now, days, timeZone).start, checkins.checkInTime);
  switch (lastVisit) {
    case '30d':
      return sql`${lastVisitSql} >= ${limit(-30)}`;
    case 'inactive90':
      return sql`${lastVisitSql} < ${limit(-90)}`;
    default:
      return sql`${lastVisitSql} is null`;
  }
}

/**
 * The conditions of the member list: the tab, the search and the filters, combined with AND.
 * `getMembers` and `getMemberCounts` both use it. `tab` replaces the tab of the filters and
 * `skip` leaves one filter group out: the counts need both.
 */
export function memberConditions(
  filters: MemberCountsQueryInput,
  context: MemberFilterContext,
  options: { tab?: MemberTab; skip?: MemberFilterGroup } = {}
): SQL[] {
  const conditions: SQL[] = [];
  const tab = tabCondition(options.tab ?? filters.tab);
  if (tab) conditions.push(tab);

  const searchFilter = searchCondition(filters.search, [
    members.firstName,
    members.lastName,
    sql<string>`cast(${members.registrationNumber} as text)`,
    members.phoneNumber,
  ]);
  if (searchFilter) conditions.push(searchFilter);

  const places = studyPlaceList(filters.studyPlaces);
  if (options.skip !== 'studyPlaces' && places.length > 0) {
    conditions.push(inArray(members.studyOrWorkPlace, places));
  }
  if (options.skip !== 'occupations' && filters.occupations.length > 0) {
    conditions.push(inArray(members.occupation, filters.occupations));
  }
  if (options.skip !== 'joined' && filters.joined) {
    conditions.push(joinedCondition(filters.joined, context));
  }
  if (options.skip !== 'lastVisit' && filters.lastVisit) {
    conditions.push(lastVisitCondition(filters.lastVisit, context));
  }
  return conditions;
}

async function filterContext(now: Date): Promise<MemberFilterContext> {
  return { now, timeZone: await getTimezone() };
}

/** `now` is the server clock. Tests pass it to read the date filters at a chosen instant. */
export async function getMembers(query: MemberQueryInput, now: Date = new Date()) {
  const { offset, limit, sortBy, order } = query;

  const conditions = memberConditions(query, await filterContext(now));
  const where = conditions.length > 0 ? and(...conditions) : undefined;

  // Sorting. Every key ends with the registration number so that offset pages are stable.
  const direction = order === 'desc' ? desc : asc;
  const nullsLast = (value: SQL) => sql`${value} nulls last`;
  let orderBy: SQL[];
  switch (sortBy) {
    case 'firstName':
      orderBy = [direction(members.firstName), direction(members.registrationNumber)];
      break;
    case 'lastName':
      orderBy = [direction(members.lastName), direction(members.registrationNumber)];
      break;
    case 'joinDate':
      // Members with no join date come last in the two directions.
      orderBy = [nullsLast(direction(members.joinDate)), direction(members.registrationNumber)];
      break;
    case 'lastVisit':
      // Members with no visit come last in the two directions.
      orderBy = [nullsLast(direction(lastVisitSql)), direction(members.registrationNumber)];
      break;
    case 'name':
      // Mirrors memberName() and the newest-first tie-break of sortTableRows() in the frontend.
      orderBy = [
        direction(
          sql`lower(trim(coalesce(${members.lastName}, '') || ' ' || ${members.firstName}))`
        ),
        desc(members.createdAt),
        desc(members.registrationNumber),
      ];
      break;
    case 'createdAt':
      orderBy = [direction(members.createdAt), direction(members.registrationNumber)];
      break;
    default:
      orderBy = [direction(members.registrationNumber)];
  }

  const [totalResult, data] = await Promise.all([
    db.select({ count: sql<number>`count(*)` }).from(members).where(where),
    db
      .select({
        ...getTableColumns(members),
        lastVisit: lastVisitSql.mapWith(checkins.checkInTime),
      })
      .from(members)
      .where(where)
      .orderBy(...orderBy)
      .limit(limit)
      .offset(offset),
  ]);
  const total = Number(totalResult[0]?.count || 0);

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

/**
 * The counts of the member list. `tabs`: the count of each tab with the search and all the
 * filters. Each other group: the count of each option in the current tab, with the search
 * and the other filters, without the filter of its own group.
 */
export async function getMemberCounts(filters: MemberCountsQueryInput, now: Date = new Date()) {
  const context = await filterContext(now);
  const where = (options: { tab?: MemberTab; skip?: MemberFilterGroup }) => {
    const conditions = memberConditions(filters, context, options);
    return conditions.length > 0 ? and(...conditions) : undefined;
  };
  const count = (condition: SQL | undefined) =>
    condition ? sql<number>`count(*) filter (where ${condition})` : sql<number>`count(*)`;
  const numbers = <T extends Record<string, unknown>>(row: T | undefined) =>
    Object.fromEntries(Object.entries(row ?? {}).map(([key, value]) => [key, Number(value ?? 0)]));

  const [tabRows, occupationRows, placeRows, joinedRows, lastVisitRows, places] = await Promise.all(
    [
      db
        .select({
          all: count(undefined),
          print: count(tabCondition('print')),
          complete: count(tabCondition('complete')),
        })
        .from(members)
        .where(where({ tab: 'all' })),
      db
        .select({ value: members.occupation, count: sql<number>`count(*)` })
        .from(members)
        .where(where({ skip: 'occupations' }))
        .groupBy(members.occupation),
      db
        .select({ value: members.studyOrWorkPlace, count: sql<number>`count(*)` })
        .from(members)
        .where(where({ skip: 'studyPlaces' }))
        .groupBy(members.studyOrWorkPlace),
      db
        .select(
          Object.fromEntries(
            MEMBER_JOINED.map((value) => [value, count(joinedCondition(value, context))])
          )
        )
        .from(members)
        .where(where({ skip: 'joined' })),
      db
        .select(
          Object.fromEntries(
            MEMBER_LAST_VISIT.map((value) => [value, count(lastVisitCondition(value, context))])
          )
        )
        .from(members)
        .where(where({ skip: 'lastVisit' })),
      getStudyPlaces(),
    ]
  );

  const byOccupation = new Map(occupationRows.map((row) => [row.value, Number(row.count)]));
  const byPlace = new Map(placeRows.map((row) => [row.value, Number(row.count)]));
  return {
    tabs: numbers(tabRows[0]),
    occupations: Object.fromEntries(
      MEMBER_OCCUPATIONS.map((value) => [value, byOccupation.get(value) ?? 0])
    ),
    // The same values as getStudyPlaces(). The count is the result of the place filter.
    studyPlaces: Object.fromEntries(places.map((place) => [place, byPlace.get(place) ?? 0])),
    joined: numbers(joinedRows[0]),
    lastVisit: numbers(lastVisitRows[0]),
  };
}

export async function getMemberById(id: number) {
  const [member] = await db
    .select()
    .from(members)
    .where(eq(members.registrationNumber, id))
    .limit(1);
  return member || null;
}

export async function getMemberByRegistrationNumber(registrationNumber: string) {
  const parsedRegNum = Number.parseInt(registrationNumber, 10);
  if (Number.isNaN(parsedRegNum)) {
    return null;
  }
  const [member] = await db
    .select()
    .from(members)
    .where(eq(members.registrationNumber, parsedRegNum))
    .limit(1);
  return member || null;
}

export async function updateMember(
  id: number,
  input: UpdateMemberInput & MemberPhotoInput,
  actor: Actor
) {
  return db.transaction(async (tx) => {
    const [before] = await tx
      .select()
      .from(members)
      .where(eq(members.registrationNumber, id))
      .limit(1);
    if (!before) {
      throw new Error('Member not found');
    }

    const [updatedMember] = await tx
      .update(members)
      .set({
        ...input,
        updatedAt: new Date(),
      })
      .where(eq(members.registrationNumber, id))
      .returning();

    if (!updatedMember) {
      throw new Error('Member not found');
    }

    const changes = diffRows(before, updatedMember);
    if (Object.keys(changes).length > 0) {
      await writeLog(tx, actor, {
        type: 'member.updated',
        entity: 'members',
        entityId: updatedMember.registrationNumber,
        entityLabel: memberLabel(updatedMember),
        changes,
      });
    }
    return updatedMember;
  });
}

/**
 * Sets the card print date of the given members, in one transaction, with one `card_print`
 * log per member. A member whose card is already printed gets the new date. When one
 * registration number is unknown, nothing is written.
 */
export async function markCardsPrinted(registrationNumbers: number[], actor: Actor) {
  return db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(members)
      .where(inArray(members.registrationNumber, registrationNumbers))
      .orderBy(asc(members.registrationNumber));
    const found = new Set(rows.map((row) => row.registrationNumber));
    const missing = registrationNumbers.filter((id) => !found.has(id));
    if (missing.length > 0) {
      throw new Error(`Members not found: ${missing.join(', ')}`);
    }

    const printedAt = new Date();
    const ids = rows.map((row) => row.registrationNumber);
    await tx
      .update(members)
      .set({ cardPrintedAt: printedAt })
      .where(inArray(members.registrationNumber, ids));

    for (const row of rows) {
      await writeLog(tx, actor, {
        type: 'card_print',
        entity: 'members',
        entityId: row.registrationNumber,
        entityLabel: memberLabel(row),
        changes: { cardPrintedAt: { before: row.cardPrintedAt, after: printedAt } },
      });
    }
    return { cardPrintedAt: printedAt, registrationNumbers: ids };
  });
}

export async function isMemberPhotoReferenced(reference: string) {
  const [{ count }] = await db
    .select({ count: sql<number>`count(*)` })
    .from(members)
    .where(eq(members.profileImage, reference));
  return Number(count ?? 0) > 0;
}

export function getQRCodeData(registrationNumber: number) {
  return signQRCode(registrationNumber);
}

export async function deleteMember(id: number, actor: Actor) {
  return db.transaction(async (tx) => {
    const [member] = await tx
      .select()
      .from(members)
      .where(eq(members.registrationNumber, id))
      .limit(1);
    if (!member) {
      throw new Error('Member not found');
    }
    const parent = {
      parentEntity: 'members' as const,
      parentId: member.registrationNumber,
      parentLabel: memberLabel(member),
    };

    // Resolve the labels of the linked rows before they are deleted.
    const checkinActivities = await tx
      .select({ id: checkins.id, activityName: activities.name })
      .from(checkins)
      .innerJoin(activities, eq(checkins.activityId, activities.id))
      .where(eq(checkins.registrationNumber, id));
    const activityNames = new Map(checkinActivities.map((row) => [row.id, row.activityName]));

    // Delete associated check-ins
    const deletedCheckins = await tx
      .delete(checkins)
      .where(eq(checkins.registrationNumber, id))
      .returning();

    // Delete associated volunteer records
    const deletedVolunteers = await tx
      .delete(volunteers)
      .where(eq(volunteers.registrationNumber, id))
      .returning();

    const [deletedMember] = await tx
      .delete(members)
      .where(eq(members.registrationNumber, id))
      .returning();

    if (!deletedMember) {
      throw new Error('Member not found');
    }

    for (const checkin of deletedCheckins) {
      await writeLog(tx, actor, {
        type: 'checkin.cascade_deleted',
        entity: 'checkins',
        entityId: checkin.id,
        entityLabel: `${parent.parentLabel}, ${activityNames.get(checkin.id) ?? ''}`,
        ...parent,
        changes: snapshot(checkin),
      });
    }
    for (const volunteer of deletedVolunteers) {
      await writeLog(tx, actor, {
        type: 'volunteer.cascade_deleted',
        entity: 'volunteers',
        entityId: volunteer.id,
        entityLabel: parent.parentLabel,
        ...parent,
        changes: snapshot(volunteer),
      });
    }
    // Written last so that, newest first, the member comes before its linked rows.
    await writeLog(tx, actor, {
      type: 'member.deleted',
      entity: 'members',
      entityId: deletedMember.registrationNumber,
      entityLabel: parent.parentLabel,
      changes: snapshot(deletedMember),
    });

    return deletedMember;
  });
}
