import { asc, count, eq, max, sql } from 'drizzle-orm';
import { db } from '@/db/drizzle';
import { checkins, visitorBadges } from '@/db/schema';
import type {
  CreateVisitorBadgeInput,
  UpdateVisitorBadgeInput,
} from '@/schemas/visitorBadgeSchema';
import { type Actor, diffRows, snapshot, writeLog } from '@/services/auditService';
import { signVisitorBadge } from '@/utils/qrUtils';

export const VISITOR_BADGE_NOT_FOUND = 'Visitor badge not found';
export const VISITOR_BADGE_HAS_CHECKINS = 'This visitor badge has check-ins';
export const VISITOR_BADGE_LABEL_TAKEN = 'A visitor badge already has this label';

/** The PostgreSQL error code of an error that Drizzle may wrap in another error. */
function pgErrorCode(error: unknown): string | undefined {
  const direct = (error as { code?: unknown })?.code;
  if (typeof direct === 'string') return direct;
  const cause = (error as { cause?: { code?: unknown } })?.cause?.code;
  return typeof cause === 'string' ? cause : undefined;
}

/** A label that another badge has: the label is unique. */
function labelTaken(error: unknown): never {
  if (pgErrorCode(error) === '23505') throw new Error(VISITOR_BADGE_LABEL_TAKEN);
  throw error;
}

/**
 * The visitor badges sorted by id, each with the time of its last check-in and its number of
 * check-ins: only a badge without a check-in can be deleted.
 */
export async function getVisitorBadges() {
  const usage = db
    .select({
      visitorBadgeId: checkins.visitorBadgeId,
      lastCheckinAt: max(checkins.checkInTime).as('last_checkin_at'),
      checkinCount: count().as('checkin_count'),
    })
    .from(checkins)
    .groupBy(checkins.visitorBadgeId)
    .as('usage');
  const rows = await db
    .select({ badge: visitorBadges, lastCheckinAt: usage.lastCheckinAt, count: usage.checkinCount })
    .from(visitorBadges)
    .leftJoin(usage, eq(usage.visitorBadgeId, visitorBadges.id))
    .orderBy(asc(visitorBadges.id));
  return rows.map(({ badge, lastCheckinAt, count: checkinCount }) => ({
    ...badge,
    lastCheckinAt: lastCheckinAt ?? null,
    checkinCount: Number(checkinCount ?? 0),
  }));
}

/**
 * The number that the next new badge gets: the next value of the sequence of the ids. A number
 * is never given again, so after a deletion it is not "the highest id + 1". Reading the
 * sequence does not take a number.
 */
export async function getNextVisitorBadgeNumber(): Promise<number> {
  const [row] = await db
    .select({
      lastValue: sql<string>`last_value`,
      isCalled: sql<boolean>`is_called`,
    })
    .from(sql`visitor_badges_id_seq`);
  return Number(row.lastValue) + (row.isCalled ? 1 : 0);
}

export async function getVisitorBadgeById(id: number) {
  const [badge] = await db.select().from(visitorBadges).where(eq(visitorBadges.id, id)).limit(1);
  return badge ?? null;
}

export async function createVisitorBadge(input: CreateVisitorBadgeInput, actor: Actor) {
  return db
    .transaction(async (tx) => {
      const [badge] = await tx
        .insert(visitorBadges)
        .values({ label: input.label, createdBy: actor.id })
        .returning();
      await writeLog(tx, actor, {
        type: 'visitor_badge.created',
        entity: 'visitor_badges',
        entityId: badge.id,
        entityLabel: badge.label,
        changes: snapshot(badge),
      });
      return badge;
    })
    .catch(labelTaken);
}

/** Renames, deactivates or reactivates a badge. A deactivated badge keeps its check-ins. */
export async function updateVisitorBadge(id: number, input: UpdateVisitorBadgeInput, actor: Actor) {
  return db
    .transaction(async (tx) => {
      const [before] = await tx
        .select()
        .from(visitorBadges)
        .where(eq(visitorBadges.id, id))
        .limit(1);
      if (!before) throw new Error(VISITOR_BADGE_NOT_FOUND);

      const changes = diffRows(before, { ...before, ...input });
      if (Object.keys(changes).length === 0) return before;

      const [after] = await tx
        .update(visitorBadges)
        .set({ ...input, updatedAt: new Date() })
        .where(eq(visitorBadges.id, id))
        .returning();
      await writeLog(tx, actor, {
        type: 'visitor_badge.updated',
        entity: 'visitor_badges',
        entityId: after.id,
        entityLabel: after.label,
        changes,
      });
      return after;
    })
    .catch(labelTaken);
}

/** The content of the QR code of a badge: `{ visitorBadgeId, signature }`. */
export async function getVisitorBadgeQRCode(id: number) {
  const badge = await getVisitorBadgeById(id);
  if (!badge) throw new Error(VISITOR_BADGE_NOT_FOUND);
  return signVisitorBadge(badge.id);
}

/**
 * Deletes a badge that has no check-in. The test and the delete are in one transaction, and
 * the row of the badge is locked first: a check-in that comes meanwhile waits, then fails on
 * its foreign key. A badge with check-ins can only be deactivated.
 */
export async function deleteVisitorBadge(id: number, actor: Actor) {
  return db
    .transaction(async (tx) => {
      const [badge] = await tx
        .select()
        .from(visitorBadges)
        .where(eq(visitorBadges.id, id))
        .for('update')
        .limit(1);
      if (!badge) throw new Error(VISITOR_BADGE_NOT_FOUND);

      const [used] = await tx
        .select({ value: count() })
        .from(checkins)
        .where(eq(checkins.visitorBadgeId, id));
      if (Number(used?.value ?? 0) > 0) throw new Error(VISITOR_BADGE_HAS_CHECKINS);

      const [deleted] = await tx.delete(visitorBadges).where(eq(visitorBadges.id, id)).returning();
      await writeLog(tx, actor, {
        type: 'visitor_badge.deleted',
        entity: 'visitor_badges',
        entityId: deleted.id,
        entityLabel: deleted.label,
        changes: snapshot(deleted),
      });
      return deleted;
    })
    .catch((error: unknown) => {
      // The foreign key of a check-in: the same answer as the test above.
      if (pgErrorCode(error) === '23503') throw new Error(VISITOR_BADGE_HAS_CHECKINS);
      throw error;
    });
}
