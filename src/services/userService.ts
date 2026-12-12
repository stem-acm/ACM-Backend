import bcrypt from 'bcrypt';
import { and, eq, ne } from 'drizzle-orm';
import { db } from '@/db/drizzle';
import { members, users } from '@/db/schema';
import type { LoginInput, RegisterInput, UpdateProfileInput } from '@/schemas/userSchema';
import { getRolePolicy, type Role } from '@/services/accessService';
import { type Actor, diffRows, snapshot, writeLog } from '@/services/auditService';
import { photoUrl } from '@/services/checkinService';
import { getQRCodeData } from '@/services/memberService';
import { generateToken } from '@/utils/jwtUtils';
import { isSessionCurrent, sessionResetAt } from '@/utils/sessionUtils';

function publicUser(user: typeof users.$inferSelect, permissions: Record<string, boolean>) {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    role: user.role,
    active: user.active,
    /** The registration number of the member linked to the account, or `null`. */
    memberId: user.memberId,
    permissions,
    /** When the session ends at the latest (the daily reset of its role), or `null`. */
    sessionExpiresAt: sessionResetAt(user.role)?.toISOString() ?? null,
  };
}

export async function loginUser(input: LoginInput) {
  const [user] = await db.select().from(users).where(eq(users.username, input.username)).limit(1);

  if (!user) {
    throw new Error('User not found');
  }

  const isPasswordValid = await bcrypt.compare(input.password, user.password);

  if (!isPasswordValid) {
    throw new Error('Invalid password');
  }

  const policy = await getRolePolicy(user.role as Role);
  if (!user.active || !policy.active) throw new Error('Account or role is inactive');

  const token = generateToken(
    { id: user.id, username: user.username, email: user.email },
    { expiresAt: sessionResetAt(user.role) }
  );

  return {
    token,
    user: publicUser(user, policy.permissions),
  };
}

export async function registerUser(input: RegisterInput, actor: Actor) {
  // Check if username already exists
  const [existingUserByUsername] = await db
    .select()
    .from(users)
    .where(eq(users.username, input.username))
    .limit(1);

  if (existingUserByUsername) {
    throw new Error('Username already exists');
  }

  // Check if email already exists
  const [existingUserByEmail] = await db
    .select()
    .from(users)
    .where(eq(users.email, input.email))
    .limit(1);

  if (existingUserByEmail) {
    throw new Error('Email already exists');
  }

  // Hash password
  const hashedPassword = await bcrypt.hash(input.password, 10);

  // Create user and its log in one transaction
  const newUser = await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(users)
      .values({
        username: input.username,
        email: input.email,
        password: hashedPassword,
        role: input.role,
      })
      .returning();
    await writeLog(tx, actor, {
      type: 'user.created',
      entity: 'users',
      entityId: created.id,
      entityLabel: created.username,
      changes: snapshot(created),
    });
    return created;
  });

  return {
    id: newUser.id,
    username: newUser.username,
    email: newUser.email,
    role: newUser.role,
    active: newUser.active,
  };
}

/**
 * The user of a verified token. `issuedAt` (the `iat` claim, in seconds) ends the session of a
 * role with a daily reset once that reset has passed.
 */
export async function verifyUserToken(userId: number, issuedAt?: number) {
  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);

  if (!user) {
    throw new Error('User not found');
  }

  const policy = await getRolePolicy(user.role as Role);
  if (!user.active || !policy.active) throw new Error('Account or role is inactive');
  if (!isSessionCurrent(user.role, issuedAt)) throw new Error('Session expired');
  return publicUser(user, policy.permissions);
}

export async function updateOwnProfile(userId: number, input: UpdateProfileInput, actor: Actor) {
  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user) throw new Error('User not found');
  if (!(await bcrypt.compare(input.currentPassword, user.password))) {
    throw new Error('Incorrect current password');
  }
  if (input.username && input.username !== user.username) {
    const [taken] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.username, input.username))
      .limit(1);
    if (taken) throw new Error('Username already exists');
  }
  if (input.email && input.email !== user.email) {
    const [taken] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, input.email))
      .limit(1);
    if (taken) throw new Error('Email already exists');
  }
  const newPassword =
    input.newPassword !== undefined ? await bcrypt.hash(input.newPassword, 10) : undefined;
  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(users)
      .set({
        ...(input.username !== undefined && { username: input.username }),
        ...(input.email !== undefined && { email: input.email }),
        ...(newPassword !== undefined && { password: newPassword }),
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId))
      .returning();
    const changes = diffRows(user, row);
    if (Object.keys(changes).length > 0) {
      await writeLog(tx, actor, {
        type: 'user.profile_updated',
        entity: 'users',
        entityId: row.id,
        entityLabel: row.username,
        changes,
      });
    }
    // The current password was checked above: a new password equal to it changes nothing.
    if (input.newPassword !== undefined && input.newPassword !== input.currentPassword) {
      await writeLog(tx, actor, {
        type: 'user.password_changed',
        entity: 'users',
        entityId: row.id,
        entityLabel: row.username,
        changes: {},
      });
    }
    return row;
  });
  const policy = await getRolePolicy(updated.role as Role);
  return publicUser(updated, policy.permissions);
}

export interface UserAccessInput {
  role: Role;
  active: boolean;
  /** A registration number sets the link, `null` removes it, `undefined` leaves it. */
  memberId?: number | null;
}

/** The linked member of a row of the users table of the Settings page, or `null`. */
function linkedMember(member: typeof members.$inferSelect | null) {
  return member
    ? {
        registrationNumber: member.registrationNumber,
        firstName: member.firstName,
        lastName: member.lastName,
        photoUrl: photoUrl(member.profileImage),
      }
    : null;
}

/** The accounts with their linked member (`GET /api/settings/users`). */
export async function listUsers() {
  const rows = await db
    .select({ user: users, member: members })
    .from(users)
    .leftJoin(members, eq(users.memberId, members.registrationNumber))
    .orderBy(users.username);
  return rows.map(({ user, member }) => ({
    id: user.id,
    username: user.username,
    email: user.email,
    role: user.role,
    active: user.active,
    member: linkedMember(member),
  }));
}

/**
 * Changes the role, the status and the linked member of an account
 * (`PUT /api/settings/users/:id`).
 */
export async function updateUserAccess(id: number, input: UserAccessInput, actor: Actor) {
  return db.transaction(async (tx) => {
    const [target] = await tx.select().from(users).where(eq(users.id, id)).limit(1);
    if (!target) throw new Error('User not found');
    if (id === actor.id && (input.role !== 'admin' || !input.active)) {
      throw new Error('You cannot remove your own admin access');
    }
    if (target.role === 'admin' && target.active && (input.role !== 'admin' || !input.active)) {
      const otherAdmins = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.role, 'admin'), eq(users.active, true), ne(users.id, id)))
        .limit(1);
      if (!otherAdmins.length) throw new Error('At least one active admin is required');
    }
    let member: typeof members.$inferSelect | null = null;
    const memberId = input.memberId === undefined ? target.memberId : input.memberId;
    if (memberId !== null) {
      const [found] = await tx
        .select()
        .from(members)
        .where(eq(members.registrationNumber, memberId))
        .limit(1);
      if (!found) throw new Error('Member not found');
      const [linked] = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.memberId, memberId), ne(users.id, id)))
        .limit(1);
      if (linked) throw new Error('Member already linked to another account');
      member = found;
    }
    const [updated] = await tx
      .update(users)
      .set({ role: input.role, active: input.active, memberId, updatedAt: new Date() })
      .where(eq(users.id, id))
      .returning();
    const changes = diffRows(target, updated);
    if (changes.role) {
      await writeLog(tx, actor, {
        type: 'user.role_changed',
        entity: 'users',
        entityId: updated.id,
        entityLabel: updated.username,
        changes: { role: changes.role },
      });
    }
    if (changes.active) {
      await writeLog(tx, actor, {
        type: 'user.activation_changed',
        entity: 'users',
        entityId: updated.id,
        entityLabel: updated.username,
        changes: { active: changes.active },
      });
    }
    if (changes.memberId) {
      await writeLog(tx, actor, {
        type: 'user.member_link_changed',
        entity: 'users',
        entityId: updated.id,
        entityLabel: updated.username,
        changes: { memberId: changes.memberId },
      });
    }
    return {
      id: updated.id,
      username: updated.username,
      email: updated.email,
      role: updated.role,
      active: updated.active,
      member: linkedMember(member),
    };
  });
}

/**
 * The member card of an account (`GET /api/auth/card`): the member linked to the account and
 * the content of the QR code of its printed card. `null` when the account has no linked member.
 */
export async function getOwnMemberCard(userId: number) {
  const [row] = await db
    .select({ member: members })
    .from(users)
    .innerJoin(members, eq(users.memberId, members.registrationNumber))
    .where(eq(users.id, userId))
    .limit(1);
  if (!row) return null;
  const { member } = row;
  return {
    member: {
      registrationNumber: member.registrationNumber,
      firstName: member.firstName,
      lastName: member.lastName,
      joinDate: member.joinDate,
      photoUrl: photoUrl(member.profileImage),
    },
    qr: getQRCodeData(member.registrationNumber),
  };
}
