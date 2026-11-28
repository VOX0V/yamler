import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import express, { NextFunction, Request, Response } from "express";

export type AuthSettings = {
  enabled: boolean;
  secure_cookie: boolean;
  session_days: number;
  client_ip_header: string;
  ban: { threshold: number; duration_minutes: number };
  history_limit: number;
};

type User = {
  id: number;
  username: string;
  password_hash: string;
  is_admin: boolean;
  active: boolean;
  created_at: string;
  last_login_at: string | null;
  session_version: number;
};
type Ban = { ip: string; fail_count: number; banned_until: string | null; last_attempt_at: string };
type HistoryEntry = { timestamp: string; username: string; ip: string; success: boolean };
type AuthData = { next_id: number; users: User[]; bans: Ban[]; history: HistoryEntry[] };

const COOKIE = "filer_session";
const PUBLIC_PATHS = new Set(["/login", "/style.css", "/favicon.svg", "/api/auth/login"]);
const ASSET_PATHS = new Set(["/style.css", "/favicon.svg"]);

let cfg: () => AuthSettings;
let data: AuthData = { next_id: 1, users: [], bans: [], history: [] };
let dataFile = "";
let secret: Buffer = Buffer.alloc(0);
let dummyHash = "";
let saveChain: Promise<void> = Promise.resolve();

// ---------- Storage ----------

function persist(): Promise<void> {
  const snapshot = JSON.stringify(data);
  saveChain = saveChain
    .then(async () => {
      const tmp = dataFile + ".tmp";
      await fs.writeFile(tmp, snapshot, { mode: 0o600 });
      await fs.rename(tmp, dataFile);
    })
    .catch((err) => console.warn("Could not save auth data:", (err as Error).message));
  return saveChain;
}

async function loadSecret(file: string): Promise<Buffer> {
  try {
    const hex = (await fs.readFile(file, "utf8")).trim();
    if (hex.length >= 64) return Buffer.from(hex, "hex");
  } catch {
    // generate below
  }
  const key = crypto.randomBytes(32);
  try {
    await fs.writeFile(file, key.toString("hex"), { mode: 0o600 });
  } catch (err) {
    console.warn("Could not save the secret key, sessions will end on restart:", (err as Error).message);
  }
  return key;
}

// ---------- Passwords ----------

function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (err, key) =>
      err ? reject(err) : resolve(`scrypt$${salt.toString("hex")}$${key.toString("hex")}`)
    );
  });
}

function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, saltHex, keyHex] = stored.split("$");
  if (alg !== "scrypt" || !saltHex || !keyHex) return Promise.resolve(false);
  const expected = Buffer.from(keyHex, "hex");
  return new Promise((resolve) => {
    crypto.scrypt(password, Buffer.from(saltHex, "hex"), expected.length, (err, key) =>
      resolve(!err && crypto.timingSafeEqual(key, expected))
    );
  });
}

// ---------- Sessions ----------

const sign = (payload: string) => crypto.createHmac("sha256", secret).update(payload).digest("hex");

function makeToken(user: User): string {
  const expires = Date.now() + cfg().session_days * 86400000;
  const payload = `${user.id}.${user.session_version}.${expires}`;
  return `${payload}.${sign(payload)}`;
}

function readToken(token: string): User | null {
  const parts = token.split(".");
  if (parts.length !== 4) return null;
  const payload = parts.slice(0, 3).join(".");
  const given = Buffer.from(parts[3], "hex");
  const expected = Buffer.from(sign(payload), "hex");
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  const [id, version, expires] = parts.slice(0, 3).map(Number);
  if (!(expires > Date.now())) return null;
  const user = data.users.find((u) => u.id === id);
  return user && user.active && user.session_version === version ? user : null;
}

function getCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function setSession(res: Response, token: string): void {
  const c = cfg();
  const attrs = [`${COOKIE}=${token}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${Math.round(c.session_days * 86400)}`];
  if (c.secure_cookie) attrs.push("Secure");
  res.setHeader("Set-Cookie", attrs.join("; "));
}

const clearSession = (res: Response) =>
  res.setHeader("Set-Cookie", `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);

// ---------- IP bans and history ----------

function clientIp(req: Request): string {
  const header = String(cfg().client_ip_header ?? "").trim().toLowerCase();
  if (header) {
    const value = req.headers[header];
    const first = (Array.isArray(value) ? value[0] : value)?.split(",")[0].trim();
    if (first) return first;
  }
  return req.socket.remoteAddress ?? "unknown";
}

function activeBan(ip: string): Ban | undefined {
  const ban = data.bans.find((b) => b.ip === ip);
  return ban && ban.banned_until && new Date(ban.banned_until).getTime() > Date.now() ? ban : undefined;
}

function registerFailure(ip: string): void {
  const now = new Date();
  let ban = data.bans.find((b) => b.ip === ip);
  if (!ban) {
    ban = { ip, fail_count: 0, banned_until: null, last_attempt_at: now.toISOString() };
    data.bans.push(ban);
  }
  // A new failure after an expired ban starts a fresh count
  if (ban.banned_until && new Date(ban.banned_until).getTime() <= now.getTime()) {
    ban.fail_count = 0;
    ban.banned_until = null;
  }
  ban.fail_count++;
  ban.last_attempt_at = now.toISOString();
  const { threshold, duration_minutes } = cfg().ban;
  if (ban.fail_count >= threshold) {
    ban.banned_until = new Date(now.getTime() + duration_minutes * 60000).toISOString();
  }
}

function clearBan(ip: string): void {
  data.bans = data.bans.filter((b) => b.ip !== ip);
}

function addHistory(username: string, ip: string, success: boolean): void {
  data.history.push({ timestamp: new Date().toISOString(), username: username.slice(0, 80), ip, success });
  const limit = cfg().history_limit;
  if (data.history.length > limit) data.history = data.history.slice(-limit);
}

// ---------- Middleware ----------

export function blockBanned(req: Request, res: Response, next: NextFunction): void {
  if (cfg().enabled && !ASSET_PATHS.has(req.path) && activeBan(clientIp(req))) {
    const message = "Access temporarily blocked (too many failed attempts).";
    if (req.path.startsWith("/api/")) res.status(403).json({ error: message });
    else res.status(403).type("text").send(message);
    return;
  }
  next();
}

export function securityHeaders(req: Request, res: Response, next: NextFunction): void {
  if (req.path === "/login" || req.path === "/settings" || req.path.startsWith("/api/auth") || req.path.startsWith("/api/admin")) {
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Cache-Control", "no-store");
  }
  next();
}

export function attachUser(req: Request, res: Response, next: NextFunction): void {
  const token = getCookie(req, COOKIE);
  res.locals.user = cfg().enabled && token ? readToken(token) : null;
  next();
}

export function gate(req: Request, res: Response, next: NextFunction): void {
  if (!cfg().enabled || res.locals.user || PUBLIC_PATHS.has(req.path)) {
    next();
    return;
  }
  if (req.path.startsWith("/api/")) {
    res.status(401).json({ error: "Authentication required." });
    return;
  }
  res.redirect("/login");
}

export function requireXhr(req: Request, res: Response, next: NextFunction): void {
  const safe = ["GET", "HEAD", "OPTIONS"].includes(req.method);
  if (cfg().enabled && req.path.startsWith("/api/") && !safe && req.get("X-Requested-With") !== "filer") {
    res.status(403).json({ error: "Missing X-Requested-With header." });
    return;
  }
  next();
}

// ---------- Routes ----------

type AsyncHandler = (req: Request, res: Response) => Promise<void>;
const wrap = (handler: AsyncHandler) => (req: Request, res: Response, next: NextFunction) => {
  handler(req, res).catch(next);
};

const fail = (res: Response, status: number, error: string) => {
  res.status(status).json({ error });
};

export function authRouter(publicDir: string): express.Router {
  const router = express.Router();

  const adminOnly = (_req: Request, res: Response, next: NextFunction) => {
    if (!cfg().enabled) {
      res.status(404).end();
      return;
    }
    if (!res.locals.user?.is_admin) {
      res.status(403).type("text").send("Admin only.");
      return;
    }
    next();
  };

  router.get("/login", (_req, res) => {
    if (!cfg().enabled || res.locals.user) {
      res.redirect("/");
      return;
    }
    res.sendFile(path.join(publicDir, "login.html"));
  });

  router.get("/settings", adminOnly, (_req, res) => {
    res.sendFile(path.join(publicDir, "settings.html"));
  });

  router.post(
    "/api/auth/login",
    wrap(async (req, res) => {
      if (!cfg().enabled) return fail(res, 404, "Authentication is disabled.");
      const ip = clientIp(req);
      const username = String(req.body?.username ?? "").trim();
      const password = String(req.body?.password ?? "");
      const tooLong = username.length > 80 || password.length > 1024;
      const user = tooLong ? undefined : data.users.find((u) => u.username === username);
      const valid = tooLong ? false : await verifyPassword(password, user ? user.password_hash : dummyHash);
      const success = !!(user && user.active && valid);
      addHistory(username, ip, success);
      if (success && user) {
        clearBan(ip);
        user.last_login_at = new Date().toISOString();
        await persist();
        setSession(res, makeToken(user));
        res.json({ ok: true });
        return;
      }
      registerFailure(ip);
      await persist();
      fail(res, 401, "Invalid credentials.");
    })
  );

  router.post("/api/auth/logout", (_req, res) => {
    clearSession(res);
    res.json({ ok: true });
  });

  router.get("/api/auth/me", (_req, res) => {
    if (!cfg().enabled) {
      res.json({ auth_enabled: false });
      return;
    }
    const user: User = res.locals.user;
    res.json({ auth_enabled: true, username: user.username, is_admin: user.is_admin });
  });

  router.use("/api/admin", adminOnly);

  router.get("/api/admin/overview", (_req, res) => {
    const me: User = res.locals.user;
    res.json({
      current_user_id: me.id,
      users: data.users.map((u) => ({
        id: u.id,
        username: u.username,
        is_admin: u.is_admin,
        active: u.active,
        created_at: u.created_at,
        last_login_at: u.last_login_at,
      })),
      bans: data.bans.filter((b) => activeBan(b.ip)),
      history: [...data.history].reverse(),
    });
  });

  router.post(
    "/api/admin/users",
    wrap(async (req, res) => {
      const username = String(req.body?.username ?? "").trim();
      const password = String(req.body?.password ?? "");
      if (!username || username.length > 80) return fail(res, 400, "Username is required (80 characters max).");
      if (!password || password.length > 1024) return fail(res, 400, "Password is required (1024 characters max).");
      if (data.users.some((u) => u.username === username)) return fail(res, 400, "This username already exists.");
      data.users.push({
        id: data.next_id++,
        username,
        password_hash: await hashPassword(password),
        is_admin: req.body?.is_admin === true,
        active: true,
        created_at: new Date().toISOString(),
        last_login_at: null,
        session_version: 1,
      });
      await persist();
      res.json({ ok: true });
    })
  );

  router.post(
    "/api/admin/users/:id/toggle",
    wrap(async (req, res) => {
      const me: User = res.locals.user;
      const user = data.users.find((u) => u.id === Number(req.params.id));
      if (!user) return fail(res, 404, "User not found.");
      if (user.id === me.id) return fail(res, 400, "You cannot disable your own account.");
      user.active = !user.active;
      user.session_version++;
      await persist();
      res.json({ ok: true });
    })
  );

  router.delete(
    "/api/admin/users/:id",
    wrap(async (req, res) => {
      const me: User = res.locals.user;
      const id = Number(req.params.id);
      if (!data.users.some((u) => u.id === id)) return fail(res, 404, "User not found.");
      if (id === me.id) return fail(res, 400, "You cannot delete your own account.");
      data.users = data.users.filter((u) => u.id !== id);
      await persist();
      res.json({ ok: true });
    })
  );

  router.post(
    "/api/admin/bans/clear",
    wrap(async (req, res) => {
      clearBan(String(req.body?.ip ?? ""));
      await persist();
      res.json({ ok: true });
    })
  );

  return router;
}

// ---------- Init ----------

export async function initAuth(configDir: string, getSettings: () => AuthSettings): Promise<void> {
  cfg = getSettings;
  dataFile = path.join(configDir, "auth.json");
  try {
    data = JSON.parse(await fs.readFile(dataFile, "utf8")) as AuthData;
  } catch {
    // first start
  }
  secret = await loadSecret(path.join(configDir, "secret_key"));
  dummyHash = await hashPassword("dummy-password-never-used");

  const username = process.env.ADMIN_USERNAME?.trim();
  const password = process.env.ADMIN_PASSWORD;
  if (data.users.length === 0 && username && password) {
    data.users.push({
      id: data.next_id++,
      username,
      password_hash: await hashPassword(password),
      is_admin: true,
      active: true,
      created_at: new Date().toISOString(),
      last_login_at: null,
      session_version: 1,
    });
    await persist();
    console.log(`Admin account "${username}" created`);
  }
  if (cfg().enabled && data.users.length === 0) {
    console.error("No user exists: set ADMIN_USERNAME and ADMIN_PASSWORD, or set auth.enabled to false in settings.yml.");
  }
}
