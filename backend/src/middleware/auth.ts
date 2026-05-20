import { Request, Response, NextFunction } from "express";
import { auth as oauthJwt } from "express-oauth2-jwt-bearer";
import { sql } from "drizzle-orm";
import { getDb } from "../db/client";
import { users } from "../db/schema";

const audience = process.env.AUTH0_AUDIENCE;
const domain = process.env.AUTH0_DOMAIN;

const jwtCheck = audience && domain
  ? oauthJwt({
      audience,
      issuerBaseURL: `https://${domain}/`,
      tokenSigningAlg: "RS256",
    })
  : null;

export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  if (!jwtCheck) {
    res.status(500).json({ detail: "Server auth is not configured" });
    return;
  }
  try {
    await new Promise<void>((resolve, reject) => {
      jwtCheck(req, res, (err) => (err ? reject(err) : resolve()));
    });
  } catch {
    res.status(401).json({ detail: "Invalid or expired token" });
    return;
  }

  const payload = req.auth?.payload;
  const sub = typeof payload?.sub === "string" ? payload.sub : "";
  if (!sub) {
    res.status(401).json({ detail: "Token missing sub claim" });
    return;
  }
  const email = typeof payload?.email === "string"
    ? (payload.email as string).toLowerCase()
    : "";

  const internal = await upsertUser(sub, email);
  res.locals.userId = internal.id;
  res.locals.userEmail = internal.email ?? email;
  res.locals.auth0Sub = sub;
  next();
}

async function upsertUser(
  auth0Sub: string,
  email: string,
): Promise<{ id: string; email: string | null }> {
  const db = getDb();
  const result = await db
    .insert(users)
    .values({ auth0Sub, email: email || null })
    .onConflictDoUpdate({
      target: users.auth0Sub,
      set: {
        email: sql`coalesce(excluded.email, ${users.email})`,
        updatedAt: sql`now()`,
      },
    })
    .returning({ id: users.id, email: users.email });
  return result[0]!;
}
