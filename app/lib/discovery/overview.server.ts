/** Figures for the team's status page. Everything is returned as plain JSON (no BigInt, no Date). */
import type { PrismaClient } from "@prisma/client";

const DAY_MS = 86_400_000;

export type RecentEvent = {
  id: string;
  name: string;
  receivedAt: string;
  visitor: string; // first 8 characters of the visitor id
  path: string;
  detail: string;
};

export type Overview = {
  visitors: number;
  botVisitors: number;
  loggedInVisitors: number;
  sessions7d: number;
  events24h: number;
  events7d: number;
  byName7d: { name: string; count: number }[];
  recent: RecentEvent[];
};

export async function overview(db: PrismaClient, shop: string, now: Date = new Date()): Promise<Overview> {
  const dayAgo = new Date(now.getTime() - DAY_MS);
  const weekAgo = new Date(now.getTime() - 7 * DAY_MS);

  const [visitors, botVisitors, loggedInVisitors, sessions7d, events24h, events7d, byName, recent] = await Promise.all([
    db.visitor.count({ where: { shop } }),
    db.visitor.count({ where: { shop, isBot: true } }),
    db.visitor.count({ where: { shop, customerId: { not: null } } }),
    db.visitorSession.count({ where: { shop, startedAt: { gte: weekAgo } } }),
    db.visitorEvent.count({ where: { shop, receivedAt: { gte: dayAgo } } }),
    db.visitorEvent.count({ where: { shop, receivedAt: { gte: weekAgo } } }),
    db.visitorEvent.groupBy({ by: ["name"], where: { shop, receivedAt: { gte: weekAgo } }, _count: { _all: true } }),
    db.visitorEvent.findMany({ where: { shop }, orderBy: { receivedAt: "desc" }, take: 40 }),
  ]);

  return {
    visitors,
    botVisitors,
    loggedInVisitors,
    sessions7d,
    events24h,
    events7d,
    byName7d: byName.map((row) => ({ name: row.name, count: row._count._all })).sort((a, b) => b.count - a.count),
    recent: recent.map((e) => ({
      id: e.id,
      name: e.name,
      receivedAt: e.receivedAt.toISOString(),
      visitor: e.visitorId.slice(0, 8),
      path: e.path,
      detail: [
        e.query ? `search "${e.query}"` : null,
        e.productId ? `product ${e.productId}` : null,
        e.collectionId ? `collection ${e.collectionId}` : null,
        e.seller ? `seller ${e.seller}` : null,
      ]
        .filter(Boolean)
        .join(" · "),
    })),
  };
}
