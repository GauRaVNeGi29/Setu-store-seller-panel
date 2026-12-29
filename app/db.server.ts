import { PrismaClient } from "@prisma/client";

declare global {
  // eslint-disable-next-line no-var
  var prismaGlobal: PrismaClient;
  // eslint-disable-next-line no-var
  var prismaJobs: PrismaClient | undefined;
}

/**
 * Neon (and other serverless Postgres) closes idle connections when the
 * database sleeps. The next query on such a connection fails once with
 * "Server has closed the connection" and Prisma drops that connection. Each
 * pooled connection can be stale, so retry until a fresh one is used (at most
 * MAX_ATTEMPTS, above the pool size) so customers never see an error after a
 * quiet period.
 */
const MAX_ATTEMPTS = 12;
const RETRYABLE = /server has closed the connection|connection (?:terminated|closed|reset)|ECONNRESET|P1017/i;

export function isConnectionClosed(e: unknown): boolean {
  const err = e as { code?: string; message?: string } | null;
  return !!err && (err.code === "P1017" || RETRYABLE.test(String(err.message ?? "")));
}

/** The database address with a limit on how many connections are opened to it. A limit already in the address stays unless `replace`. */
export function withConnections(url: string | undefined, limit: number, replace = true): string | undefined {
  if (!url) return url;
  try {
    const u = new URL(url);
    if (replace || !u.searchParams.has("connection_limit")) u.searchParams.set("connection_limit", String(limit));
    return u.toString();
  } catch {
    return url; // not a web-style address: used as it is
  }
}

/**
 * Connections of the web server. Prisma's own default goes by the number of
 * processors, which on a small server is three: a page that asks for several
 * things at once would hold up everybody else.
 */
const WEB_CONNECTIONS = 10;
/** Background work (imports) has its own few, so it can never take the ones a page is waiting for. */
const JOB_CONNECTIONS = 3;

function createClient(url: string | undefined): PrismaClient {
  const base = new PrismaClient(url ? { datasourceUrl: url } : undefined);
  return base.$extends({
    name: "retry-closed-connection",
    query: {
      async $allOperations({ args, query }) {
        for (let attempt = 1; ; attempt++) {
          try {
            return await query(args);
          } catch (e) {
            if (!isConnectionClosed(e) || attempt >= MAX_ATTEMPTS) throw e;
            await new Promise((r) => setTimeout(r, 50));
          }
        }
      },
    },
  }) as unknown as PrismaClient; // same model API; typed as PrismaClient for the rest of the app
}

const webClient = () => createClient(withConnections(process.env.DATABASE_URL, WEB_CONNECTIONS, false));

if (process.env.NODE_ENV !== "production") {
  if (!global.prismaGlobal) {
    global.prismaGlobal = webClient();
  }
}

const prisma = global.prismaGlobal ?? webClient();

/** The client for background work, made when it is first needed. */
export const jobsDb = (): PrismaClient => (global.prismaJobs ??= createClient(withConnections(process.env.DATABASE_URL, JOB_CONNECTIONS)));

export default prisma;
