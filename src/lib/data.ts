// Tenant-scoped data layer. UI and API code call these, never prisma directly for tenant data.
import { randomBytes } from "node:crypto";
import { newWebhookToken } from "@/lib/crypto";
import { Prisma, type LpStatus, type Role } from "@prisma/client";
import { prisma } from "@/lib/db";
import { adjustDailyCounts } from "@/lib/dailyCounts";
import { leadFieldDefs, matchingLeadIds, queryLeads, type LeadQuery } from "@/lib/leadQuery";
import { hashPassword } from "@/lib/password";
import { can, canSeeClient, clientWhere, ForbiddenError, leadWhere, lpWhere, NotFoundError, type Ctx } from "@/lib/tenant";

export const DEFAULT_STAGES = [
  { name: "New", position: 0 },
  { name: "Contacted", position: 1 },
  { name: "Qualified", position: 2 },
  { name: "Won", position: 3, isWon: true },
  { name: "Lost", position: 4, isLost: true },
];

export function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

export async function audit(ctx: Ctx | null, action: string, target?: string, clientId?: string | null) {
  await prisma.auditLog.create({ data: { actorId: ctx?.userId, clientId: clientId ?? null, action, target } });
}

// ---------- Clients ----------

export function listClients(ctx: Ctx) {
  return prisma.client.findMany({
    where: clientWhere(ctx),
    orderBy: { name: "asc" },
    omit: { logo: true },
    include: { _count: { select: { landingPages: true, leads: { where: { deletedAt: null } }, users: true } } },
  });
}

/** Id + name only, for dropdowns. Avoids counting every client's leads on each page view. */
export function listClientOptions(ctx: Ctx) {
  return prisma.client.findMany({ where: clientWhere(ctx), orderBy: { name: "asc" }, select: { id: true, name: true } });
}

export async function getClient(ctx: Ctx, id: string) {
  const client = await prisma.client.findFirst({ where: { AND: [clientWhere(ctx), { id }] }, omit: { logo: true } });
  if (!client) throw new NotFoundError("Client not found");
  return client;
}

export async function createClient(ctx: Ctx, input: { name: string; slug?: string }) {
  if (!can.manageClients(ctx)) throw new ForbiddenError();
  const slug = slugify(input.slug || input.name);
  if (!slug) throw new Error("Slug is required");
  const client = await prisma.client.create({
    data: { name: input.name.trim(), slug, webhookToken: newWebhookToken(), pipelineStages: { create: DEFAULT_STAGES } },
  });
  await audit(ctx, "client.create", client.id, client.id);
  return client;
}

const DELETE_BATCH = 5000;

/**
 * Permanently deletes a client and everything under it (landing pages, leads, users, webhooks, totals).
 * Super admin only; the caller must type the client's name. The client is disabled first so no new
 * leads arrive, then leads go in batches (a single huge delete could hit the statement timeout).
 */
export async function deleteClient(ctx: Ctx, id: string, typedName: string) {
  if (!can.manageClients(ctx)) throw new ForbiddenError();
  const client = await getClient(ctx, id);
  if (typedName.trim().toLowerCase() !== client.name.trim().toLowerCase()) {
    throw new Error(`Type the client's name exactly (“${client.name}”) to confirm.`);
  }
  const leadCount = await prisma.lead.count({ where: { clientId: id } });
  await prisma.client.update({ where: { id }, data: { status: "disabled" } });
  for (;;) {
    const n = await prisma.$executeRaw`DELETE FROM leads WHERE id IN (SELECT id FROM leads WHERE client_id = ${id} LIMIT ${DELETE_BATCH})`;
    if (n < DELETE_BATCH) break;
  }
  await prisma.client.delete({ where: { id } }); // cascades to LPs, users, stages, webhooks, daily totals
  await audit(ctx, "client.delete", `${client.name} (${client.slug}) · ${leadCount} leads`, id);
  return { name: client.name, leadCount };
}

/** Issues a new webhook URL; the old one stops working immediately. */
export async function rotateWebhookToken(ctx: Ctx, clientId: string) {
  await getClient(ctx, clientId);
  if (!can.manageLps(ctx, clientId)) throw new ForbiddenError();
  await prisma.client.update({ where: { id: clientId }, data: { webhookToken: newWebhookToken() } });
  await audit(ctx, "client.webhook_rotated", clientId, clientId);
}

// ---------- Landing pages ----------

export function listLps(ctx: Ctx, clientId?: string) {
  return prisma.landingPage.findMany({
    where: { AND: [lpWhere(ctx), clientId ? { clientId } : {}] },
    orderBy: { createdAt: "desc" },
    include: { client: { select: { name: true, slug: true } }, _count: { select: { leads: { where: { deletedAt: null } }, fields: true } } },
  });
}

export async function getLp(ctx: Ctx, id: string) {
  const lp = await prisma.landingPage.findFirst({
    where: { AND: [lpWhere(ctx), { id }] },
    include: { client: { select: { id: true, name: true, slug: true } } },
  });
  if (!lp) throw new NotFoundError("Landing page not found");
  return lp;
}

export function parseDomains(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[\s,]+/)
        .map((d) => d.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, ""))
        .filter(Boolean),
    ),
  ];
}

export async function createLp(ctx: Ctx, input: { clientId: string; name: string; lpKey?: string; allowedDomains: string[] }) {
  await getClient(ctx, input.clientId);
  if (!can.manageLps(ctx, input.clientId)) throw new ForbiddenError();
  const lpKey = slugify(input.lpKey || `${input.name}-${randomBytes(3).toString("hex")}`);
  const lp = await prisma.landingPage.create({
    data: { clientId: input.clientId, name: input.name.trim(), lpKey, allowedDomains: input.allowedDomains },
  });
  await audit(ctx, "lp.create", lp.id, lp.clientId);
  return lp;
}

export async function updateLp(ctx: Ctx, id: string, input: { name?: string; allowedDomains?: string[]; status?: LpStatus }) {
  const lp = await getLp(ctx, id);
  if (!can.manageLps(ctx, lp.clientId)) throw new ForbiddenError();
  const updated = await prisma.landingPage.update({ where: { id }, data: input });
  await audit(ctx, input.status ? `lp.${input.status}` : "lp.update", id, lp.clientId);
  return updated;
}

// ---------- Users ----------

export function listUsers(ctx: Ctx, clientId: string | null) {
  if (clientId === null ? ctx.role !== "SUPER_ADMIN" : !canSeeClient(ctx, clientId)) throw new ForbiddenError();
  return prisma.user.findMany({
    where: { clientId },
    orderBy: { name: "asc" },
    select: {
      id: true, name: true, email: true, role: true, status: true, lastLoginAt: true,
      managedClients: { select: { clientId: true } },
      lpAccess: { select: { lpId: true } },
    },
  });
}

const CLIENT_ROLES: Role[] = ["CLIENT_ADMIN", "CLIENT_MEMBER"];
const STAFF_ROLES: Role[] = ["SUPER_ADMIN", "ACCOUNT_MANAGER"];

export async function createUser(
  ctx: Ctx,
  input: { clientId: string | null; name: string; email: string; role: Role; password: string },
) {
  if (!can.manageUsers(ctx, input.clientId)) throw new ForbiddenError();
  const allowedRoles = input.clientId ? CLIENT_ROLES : STAFF_ROLES;
  if (!allowedRoles.includes(input.role)) throw new Error("Role not allowed for this user type");
  if (ctx.role === "CLIENT_ADMIN" && input.role !== "CLIENT_MEMBER") throw new Error("Client admins can only add members. Ask a Sabhi super admin to add an admin.");
  if (input.password.length < 10) throw new Error("Password must be at least 10 characters");
  const user = await prisma.user.create({
    data: {
      clientId: input.clientId,
      name: input.name.trim(),
      email: input.email.trim().toLowerCase(),
      role: input.role,
      passwordHash: await hashPassword(input.password),
    },
    select: { id: true, email: true },
  });
  await audit(ctx, "user.create", user.id, input.clientId);
  return user;
}

export type UserUpdate = {
  name: string;
  email: string;
  role: Role;
  status: "active" | "disabled";
  /** Blank keeps the current password. */
  password?: string;
  /** Account managers: the clients they look after. */
  managedClientIds?: string[];
  /** Client members: the landing pages they see (empty = only leads assigned to them). */
  lpIds?: string[];
};

/** Edit a login: details, role, access, active/disabled, optional new password. */
export async function updateUser(ctx: Ctx, id: string, input: UserUpdate) {
  const user = await prisma.user.findUnique({ where: { id }, select: { id: true, clientId: true, role: true, status: true } });
  if (!user || (user.clientId ? !canSeeClient(ctx, user.clientId) : ctx.role !== "SUPER_ADMIN")) throw new NotFoundError("User not found");
  if (!can.manageUsers(ctx, user.clientId)) throw new ForbiddenError();
  const allowedRoles = user.clientId ? CLIENT_ROLES : STAFF_ROLES;
  if (!allowedRoles.includes(input.role)) throw new Error("Role not allowed for this user type");
  // A client admin looks after members only; admins (other than themselves) are for a super admin to change.
  if (ctx.role === "CLIENT_ADMIN" && id !== ctx.userId && (user.role !== "CLIENT_MEMBER" || input.role !== "CLIENT_MEMBER")) {
    throw new Error("Client admins can only manage members. Ask a Sabhi super admin to change an admin.");
  }
  if (input.password && input.password.length < 10) throw new Error("New password must be at least 10 characters");

  // Nobody locks themselves out, and there is always an active super admin left.
  if (id === ctx.userId && (input.role !== user.role || input.status !== "active")) {
    throw new Error("You can't change your own role or disable your own login. Ask another super admin.");
  }
  const losesSuperAdmin = user.role === "SUPER_ADMIN" && user.status === "active" && (input.role !== "SUPER_ADMIN" || input.status !== "active");
  if (losesSuperAdmin && (await prisma.user.count({ where: { role: "SUPER_ADMIN", status: "active", id: { not: id } } })) === 0) {
    throw new Error("This is the only active super admin. Make someone else a super admin first.");
  }

  const managed = !user.clientId && input.role === "ACCOUNT_MANAGER" ? [...new Set(input.managedClientIds ?? [])] : [];
  const lpIds =
    user.clientId && input.role === "CLIENT_MEMBER"
      ? (await prisma.landingPage.findMany({ where: { id: { in: input.lpIds ?? [] }, clientId: user.clientId }, select: { id: true } })).map((lp) => lp.id)
      : [];
  const passwordHash = input.password ? await hashPassword(input.password) : undefined;

  try {
    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id },
        data: {
          name: input.name.trim(),
          email: input.email.trim().toLowerCase(),
          role: input.role,
          status: input.status,
          ...(passwordHash ? { passwordHash, passwordChangedAt: new Date() } : {}), // a new password signs them out
        },
      });
      if (!user.clientId) {
        await tx.clientManager.deleteMany({ where: { userId: id } });
        if (managed.length) {
          const clients = await tx.client.findMany({ where: { id: { in: managed } }, select: { id: true } });
          await tx.clientManager.createMany({ data: clients.map((c) => ({ userId: id, clientId: c.id })) });
        }
      } else {
        await tx.userLpAccess.deleteMany({ where: { userId: id } });
        if (lpIds.length) await tx.userLpAccess.createMany({ data: lpIds.map((lpId) => ({ userId: id, lpId })) });
      }
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new Error("Another login already uses that email.");
    throw err;
  }
  await audit(ctx, input.password ? "user.update+password" : "user.update", id, user.clientId);
  return { clientId: user.clientId };
}

// ---------- Fields and leads ----------

export async function listFields(ctx: Ctx, lpId: string) {
  const lp = await getLp(ctx, lpId);
  const [fields, currentVersion] = await Promise.all([
    prisma.formField.findMany({ where: { lpId }, orderBy: [{ position: "asc" }, { firstSeenAt: "asc" }] }),
    lp.currentFormVersion ? prisma.formVersion.findUnique({ where: { id: lp.currentFormVersion } }) : null,
  ]);
  const current = new Set(currentVersion?.fieldKeys ?? []);
  const newSince = Date.now() - 7 * 86_400_000;
  return fields.map((f) => ({
    ...f,
    displayName: f.displayLabel || f.label,
    inCurrentForm: current.has(f.fieldKey),
    isNew: f.firstSeenAt.getTime() > newSince,
  }));
}

export type LeadFilters = { lpId?: string; clientId?: string; take?: number };

/** Newest leads in scope. The leads screen uses queryLeads (lib/leadQuery) for search, filters and sorting. */
export async function listLeads(ctx: Ctx, filters: LeadFilters = {}) {
  const { rows } = await queryLeads(ctx, {
    clientId: filters.clientId,
    lpId: filters.lpId,
    conditions: [],
    dir: "desc",
    page: 1,
    pageSize: Math.min(filters.take ?? 200, 5000),
  });
  return rows;
}

export async function getLead(ctx: Ctx, id: string) {
  const lead = await prisma.lead.findFirst({
    where: { AND: [leadWhere(ctx), { id }] },
    include: {
      lp: { select: { id: true, name: true } },
      status: true,
      owner: { select: { id: true, name: true } },
      events: { orderBy: { createdAt: "desc" }, include: { actor: { select: { name: true } } } },
      client: { select: { id: true, name: true } },
    },
  });
  if (!lead) throw new NotFoundError("Lead not found");
  return lead;
}

type LeadRef = { id: string; clientId: string; lpId: string | null; createdAt: Date; isDuplicate: boolean };

/** Leads (by id) in this user's scope that `allowed` lets them act on. Throws when none are. */
async function scopedLeads(ctx: Ctx, ids: string[], extra: Prisma.LeadWhereInput, allowed: (clientId: string) => boolean) {
  const unique = [...new Set(ids)].slice(0, 1000);
  if (!unique.length) return [];
  const leads = await prisma.lead.findMany({
    where: { AND: [leadWhere(ctx), { id: { in: unique } }, extra] },
    select: { id: true, clientId: true, lpId: true, createdAt: true, isDuplicate: true },
  });
  const ok = leads.filter((l) => allowed(l.clientId));
  if (!ok.length) {
    if (leads.length) throw new ForbiddenError();
    throw new NotFoundError("Lead not found");
  }
  return ok;
}

/**
 * "Delete": moves leads to Trash. They leave the lists, dashboards and duplicate checks but can be
 * restored until someone deletes them for good. Leads outside the user's scope or permission are skipped.
 */
export async function deleteLeads(ctx: Ctx, ids: string[]) {
  const leads = await scopedLeads(ctx, ids, { deletedAt: null }, (c) => can.deleteLeads(ctx, c));
  if (!leads.length) return { deleted: 0, clientIds: [] as string[] };
  const removedCount = await prisma.$transaction(async (tx) => {
    // RETURNING gives exactly the rows this transaction moved, so a concurrent delete of the same lead
    // can't make the daily counts drop twice or log it twice.
    const moved = await tx.$queryRaw<LeadRef[]>`
      UPDATE leads SET deleted_at = now() WHERE id IN (${Prisma.join(leads.map((l) => l.id))}) AND deleted_at IS NULL
      RETURNING id, client_id AS "clientId", lp_id AS "lpId", created_at AS "createdAt", is_duplicate AS "isDuplicate"`;
    await adjustDailyCounts(tx, moved, -1);
    await tx.auditLog.createMany({ data: moved.map((l) => ({ actorId: ctx.userId, clientId: l.clientId, action: "lead.trash", target: l.id })) });
    return moved.length;
  });
  return { deleted: removedCount, clientIds: [...new Set(leads.map((l) => l.clientId))] };
}

/** Takes leads out of Trash. */
export async function restoreLeads(ctx: Ctx, ids: string[]) {
  const leads = await scopedLeads(ctx, ids, { deletedAt: { not: null } }, (c) => can.deleteLeads(ctx, c));
  return prisma.$transaction(async (tx) => {
    const back = await tx.$queryRaw<LeadRef[]>`
      UPDATE leads SET deleted_at = NULL WHERE id IN (${Prisma.join(leads.map((l) => l.id))}) AND deleted_at IS NOT NULL
      RETURNING id, client_id AS "clientId", lp_id AS "lpId", created_at AS "createdAt", is_duplicate AS "isDuplicate"`;
    await adjustDailyCounts(tx, back, 1);
    await tx.auditLog.createMany({ data: back.map((l) => ({ actorId: ctx.userId, clientId: l.clientId, action: "lead.restore", target: l.id })) });
    return back.length;
  });
}

/** Deletes leads for good. Only leads already in Trash (so nothing goes in one click). */
export async function purgeLeads(ctx: Ctx, ids: string[]) {
  const leads = await scopedLeads(ctx, ids, { deletedAt: { not: null } }, (c) => can.deleteLeads(ctx, c));
  const allowedIds = leads.map((l) => l.id);
  return prisma.$transaction(async (tx) => {
    // Leads flagged as duplicates of a deleted lead no longer point at it.
    await tx.lead.updateMany({ where: { duplicateOfId: { in: allowedIds } }, data: { duplicateOfId: null } });
    const removed = await tx.$queryRaw<{ id: string; clientId: string }[]>`
      DELETE FROM leads WHERE id IN (${Prisma.join(allowedIds)}) AND deleted_at IS NOT NULL
      RETURNING id, client_id AS "clientId"`;
    await tx.auditLog.createMany({ data: removed.map((l) => ({ actorId: ctx.userId, clientId: l.clientId, action: "lead.delete", target: l.id })) });
    return removed.length;
  });
}

/** Deletes everything in Trash that this user may delete (one client, or all they can see). */
export async function emptyTrash(ctx: Ctx, clientId?: string) {
  let total = 0;
  for (;;) {
    const batch = await prisma.lead.findMany({
      where: { AND: [leadWhere(ctx), { deletedAt: { not: null } }, clientId ? { clientId } : {}] },
      select: { id: true, clientId: true },
      take: 1000,
    });
    const ids = batch.filter((l) => can.deleteLeads(ctx, l.clientId)).map((l) => l.id);
    if (!ids.length) break;
    total += await purgeLeads(ctx, ids);
    if (batch.length < 1000) break;
  }
  return total;
}

/** Archive (or bring back) leads: hidden from the main list, still counted and searchable under Archived. */
export async function archiveLeads(ctx: Ctx, ids: string[], archive: boolean) {
  if (ctx.role === "CLIENT_MEMBER") throw new ForbiddenError();
  const leads = await scopedLeads(ctx, ids, { deletedAt: null, archivedAt: archive ? null : { not: null } }, () => true);
  const res = await prisma.lead.updateMany({ where: { id: { in: leads.map((l) => l.id) } }, data: { archivedAt: archive ? new Date() : null } });
  await prisma.auditLog.createMany({ data: leads.map((l) => ({ actorId: ctx.userId, clientId: l.clientId, action: archive ? "lead.archive" : "lead.unarchive", target: l.id })) });
  return res.count;
}

/** Leads in Trash and in Archive, for the tab counts. */
export async function leadBinCounts(ctx: Ctx, clientId?: string) {
  const scope: Prisma.LeadWhereInput = { AND: [leadWhere(ctx), clientId ? { clientId } : {}] };
  const [trash, archived] = await Promise.all([
    prisma.lead.count({ where: { AND: [scope, { deletedAt: { not: null } }] } }),
    prisma.lead.count({ where: { AND: [scope, { deletedAt: null, archivedAt: { not: null } }] } }),
  ]);
  return { trash, archived };
}

const DELETE_ALL_MAX = 100_000;

/**
 * "Select all leads" then delete: every lead matching the leads-screen filters (all pages) that the user
 * may delete, created by `upto`. Runs in batches of 1000 through deleteLeads (same checks and audit).
 */
export async function deleteMatchingLeads(ctx: Ctx, query: LeadQuery, upto: Date) {
  const defs = query.conditions.length ? await leadFieldDefs(ctx, query) : [];
  let afterId: string | undefined;
  let seen = 0;
  let deleted = 0;
  while (seen < DELETE_ALL_MAX) {
    const ids = await matchingLeadIds(ctx, query, defs, { upto, afterId, limit: 1000 });
    if (!ids.length) break;
    seen += ids.length;
    afterId = ids[ids.length - 1];
    try {
      deleted += (await deleteLeads(ctx, ids)).deleted;
    } catch (err) {
      // A batch of leads this user can't delete (or already gone) is skipped, not fatal.
      if (!(err instanceof ForbiddenError || err instanceof NotFoundError)) throw err;
    }
  }
  if (seen && !deleted) throw new ForbiddenError();
  return { deleted };
}

export function listStages(ctx: Ctx, clientId: string) {
  if (!canSeeClient(ctx, clientId)) throw new NotFoundError();
  return prisma.pipelineStage.findMany({ where: { clientId }, orderBy: { position: "asc" } });
}
