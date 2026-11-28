import express, { NextFunction, Request, Response } from "express";
import fs from "node:fs/promises";
import path from "node:path";
import * as cron from "node-cron";
import { parse } from "yaml";
import { AuthSettings, attachUser, authRouter, blockBanned, gate, initAuth, requireXhr, securityHeaders } from "./auth";

const CONFIG_DIR = path.resolve(process.env.FILER_CONFIG_DIR ?? "/config");
const SETTINGS_FILE = "settings.yml";
const SETTINGS_PATH = path.join(CONFIG_DIR, SETTINGS_FILE);
const DEFAULTS_PATH = path.join(__dirname, "..", "settings.default.yml");
// Virtual volume used by the Settings page to reach the settings file (admins only)
const CONFIG_VOLUME = "filer-config";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const cronParser = require("cron-parser");
const PUBLIC_DIR = path.join(__dirname, "..", "public");

type Counts = { total: number; yml: number; env: number; other: number };
type TreeNode = {
  name: string;
  path: string;
  type: "dir" | "file";
  children?: TreeNode[];
};
type VolumeData = { name: string; tree: TreeNode[]; counts: Counts; error?: string };
type Cache = { scannedAt: string; volumes: VolumeData[] };
type Settings = {
  server: { port: number; max_upload_size: string };
  volumes: { name: string; path: string }[];
  files: { patterns: string[]; skip_dirs: string[] };
  backup: { enabled: boolean; extension: string };
  scan: { cron: string; timezone: string };
  cache: { file: string };
  api: { enabled: boolean; path: string };
  auth: AuthSettings;
};

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

let settings: Settings = null as unknown as Settings;
let cronTask: { stop(): unknown } | null = null;

// ---------- Settings ----------

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function merge(base: Record<string, unknown>, extra: Record<string, unknown>): Record<string, unknown> {
  const out = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    const current = out[key];
    out[key] = isObject(current) && isObject(value) ? merge(current, value) : value;
  }
  return out;
}

async function readDefaults(): Promise<Settings> {
  return parse(await fs.readFile(DEFAULTS_PATH, "utf8")) as Settings;
}

async function readSettings(): Promise<Settings> {
  const defaults = (await readDefaults()) as unknown as Record<string, unknown>;
  const user: unknown = parse(await fs.readFile(SETTINGS_PATH, "utf8"));
  return (isObject(user) ? merge(defaults, user) : defaults) as unknown as Settings;
}

async function reloadSettings(): Promise<boolean> {
  try {
    settings = await readSettings();
    return true;
  } catch (err) {
    console.warn("Could not read the settings file, keeping previous settings:", (err as Error).message);
    if (!settings) settings = await readDefaults();
    return false;
  }
}

async function ensureSettingsFile(): Promise<void> {
  try {
    await fs.access(SETTINGS_PATH);
  } catch {
    try {
      await fs.mkdir(CONFIG_DIR, { recursive: true });
      await fs.copyFile(DEFAULTS_PATH, SETTINGS_PATH);
    } catch (err) {
      console.warn("Could not create the settings file:", (err as Error).message);
    }
  }
}

// ---------- Files and volumes ----------

type Matcher = (name: string) => boolean;

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

function makeMatcher(): Matcher {
  const regexes = (settings.files.patterns ?? []).map((p) => globToRegExp(String(p)));
  const ext = settings.backup.extension;
  return (name) => !(ext && name.endsWith(ext)) && regexes.some((r) => r.test(name));
}

function getVolumes(): { name: string; root: string }[] {
  const list: { name: string; root: string }[] = [];
  for (const v of settings.volumes ?? []) {
    if (v?.name && v?.path && !list.some((x) => x.name === String(v.name))) {
      list.push({ name: String(v.name), root: path.resolve(String(v.path)) });
    }
  }
  return list;
}

const isEnv = (name: string) => /^\.env(\.|$)/i.test(name) || /\.env$/i.test(name);
const isYml = (name: string) => /\.ya?ml$/i.test(name);

function countFiles(nodes: TreeNode[], counts: Counts = { total: 0, yml: 0, env: 0, other: 0 }): Counts {
  for (const node of nodes) {
    if (node.type === "dir") {
      countFiles(node.children ?? [], counts);
    } else {
      counts.total++;
      if (isEnv(node.name)) counts.env++;
      else if (isYml(node.name)) counts.yml++;
      else counts.other++;
    }
  }
  return counts;
}

async function scanDir(root: string, dir: string, match: Matcher, skip: Set<string>): Promise<TreeNode[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const nodes: TreeNode[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full).split(path.sep).join("/");
    if (entry.isDirectory()) {
      if (skip.has(entry.name)) continue;
      const children = await scanDir(root, full, match, skip).catch(() => [] as TreeNode[]);
      if (children.length > 0) nodes.push({ name: entry.name, path: rel, type: "dir", children });
    } else if (entry.isFile() && match(entry.name)) {
      nodes.push({ name: entry.name, path: rel, type: "file" });
    }
  }
  return nodes;
}

const cacheFilePath = () => path.resolve(CONFIG_DIR, settings.cache.file);

async function scanAndCache(): Promise<Cache> {
  const match = makeMatcher();
  const skip = new Set((settings.files.skip_dirs ?? []).map(String));
  const volumes: VolumeData[] = [];
  for (const volume of getVolumes()) {
    try {
      const tree = await scanDir(volume.root, volume.root, match, skip);
      volumes.push({ name: volume.name, tree, counts: countFiles(tree) });
    } catch (err) {
      volumes.push({
        name: volume.name,
        tree: [],
        counts: { total: 0, yml: 0, env: 0, other: 0 },
        error: (err as Error).message,
      });
    }
  }
  const cache: Cache = { scannedAt: new Date().toISOString(), volumes };
  try {
    await fs.mkdir(path.dirname(cacheFilePath()), { recursive: true });
    await fs.writeFile(cacheFilePath(), JSON.stringify(cache), "utf8");
  } catch (err) {
    console.warn("Could not write the cache file:", (err as Error).message);
  }
  return cache;
}

async function loadCache(): Promise<Cache> {
  try {
    const parsed = JSON.parse(await fs.readFile(cacheFilePath(), "utf8"));
    if (parsed && Array.isArray(parsed.volumes) && typeof parsed.scannedAt === "string") {
      const cached = (parsed as Cache).volumes.map((v) => v.name).join("\n");
      const current = getVolumes().map((v) => v.name).join("\n");
      if (cached === current) return parsed as Cache;
    }
  } catch {
    // no usable cache, scan below
  }
  return scanAndCache();
}

function resolveFile(volumeName: unknown, rel: unknown, res: Response): { volume: string; full: string } {
  if (volumeName === CONFIG_VOLUME) {
    if (settings.auth.enabled && !res.locals.user?.is_admin) throw new HttpError(403, "Admin only.");
    if (rel !== SETTINGS_FILE) throw new HttpError(400, "Only the settings file is available here.");
    return { volume: CONFIG_VOLUME, full: SETTINGS_PATH };
  }
  const volume = getVolumes().find((v) => v.name === volumeName);
  if (!volume) throw new HttpError(404, "Unknown volume.");
  if (typeof rel !== "string" || rel === "" || !makeMatcher()(path.basename(rel))) {
    throw new HttpError(400, "Invalid path: this file type is not enabled in the settings.");
  }
  const full = path.resolve(volume.root, rel);
  if (!full.startsWith(volume.root + path.sep)) {
    throw new HttpError(400, "Path is outside the volume.");
  }
  return { volume: volume.name, full };
}

// ---------- Scheduled scan ----------

function applyCron(): void {
  cronTask?.stop();
  cronTask = null;
  const expression = String(settings.scan.cron ?? "").trim();
  if (!expression) return;
  if (!cron.validate(expression)) {
    console.warn(`Invalid cron expression in settings: "${expression}"`);
    return;
  }
  const timezone = String(settings.scan.timezone ?? "").trim();
  cronTask = cron.schedule(
    expression,
    () => {
      scanAndCache()
        .then(() => console.log("Scheduled scan done"))
        .catch((err) => console.warn("Scheduled scan failed:", (err as Error).message));
    },
    timezone ? { timezone } : undefined
  );
}

// ---------- Stats (for dashboards) ----------

async function readVersion(): Promise<string> {
  const raw = await fs.readFile(path.join(__dirname, "..", "package.json"), "utf8");
  return String(JSON.parse(raw).version).split(".").slice(0, 2).join(".");
}
const versionPromise = readVersion().catch(() => "?");

function nextScanIn(): string | null {
  const expression = String(settings.scan.cron ?? "").trim();
  if (!expression || !cron.validate(expression)) return null;
  try {
    const parse = cronParser.parseExpression ?? cronParser.default?.parseExpression;
    const timezone = String(settings.scan.timezone ?? "").trim();
    const next: Date = parse(expression, timezone ? { tz: timezone } : {}).next().toDate();
    const minutes = Math.max(0, Math.round((next.getTime() - Date.now()) / 60000));
    return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  } catch {
    return null;
  }
}

async function buildStats() {
  const cache = await loadCache();
  const volumes = cache.volumes;
  const files: Counts = { total: 0, yml: 0, env: 0, other: 0 };
  const byVolume: Record<string, Counts & { error?: string }> = {};
  for (const volume of volumes) {
    byVolume[volume.name] = { ...volume.counts, ...(volume.error ? { error: volume.error } : {}) };
    files.total += volume.counts.total;
    files.yml += volume.counts.yml;
    files.env += volume.counts.env;
    files.other += volume.counts.other;
  }
  return {
    version: await versionPromise,
    last_scan: cache.scannedAt,
    next_scan: nextScanIn(),
    volumes: volumes.length,
    files,
    by_volume: byVolume,
  };
}

// ---------- HTTP ----------

type Handler = (req: Request, res: Response) => Promise<void>;
const wrap =
  (handler: Handler) => (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch(next);
  };

async function main(): Promise<void> {
  await ensureSettingsFile();
  await reloadSettings();
  await initAuth(CONFIG_DIR, () => settings.auth);
  applyCron();

  const app = express();
  app.use(blockBanned);
  app.use(securityHeaders);
  app.use(attachUser);
  app.use(express.json({ limit: settings.server.max_upload_size }));

  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method === "GET" && settings.api.enabled && req.path === settings.api.path) {
      buildStats()
        .then((stats) => res.json(stats))
        .catch(next);
      return;
    }
    next();
  });

  app.use(gate);
  app.use(requireXhr);
  app.use(authRouter(PUBLIC_DIR));
  app.use(express.static(PUBLIC_DIR));

  app.get(
    "/api/info",
    wrap(async (_req, res) => {
      res.json({ version: await versionPromise });
    })
  );

  app.get(
    "/api/tree",
    wrap(async (_req, res) => {
      res.json(await loadCache());
    })
  );

  app.post(
    "/api/refresh",
    wrap(async (_req, res) => {
      res.json(await scanAndCache());
    })
  );

  app.get(
    "/api/file",
    wrap(async (req, res) => {
      const { full } = resolveFile(req.query.volume, req.query.path, res);
      res.json({ content: await fs.readFile(full, "utf8") });
    })
  );

  app.post(
    "/api/edit",
    wrap(async (req, res) => {
      const { full } = resolveFile(req.query.volume, req.query.path, res);
      let backup: string | null = null;
      if (settings.backup.enabled && settings.backup.extension) {
        const target = full + settings.backup.extension;
        await fs.copyFile(full, target);
        backup = path.basename(target);
      }
      res.json({ ok: true, backup });
    })
  );

  app.put(
    "/api/file",
    wrap(async (req, res) => {
      const { volume, full } = resolveFile(req.query.volume, req.query.path, res);
      const content = req.body?.content;
      if (typeof content !== "string") {
        throw new HttpError(400, 'The "content" field (string) is required.');
      }
      await fs.writeFile(full, content, "utf8");
      const isSettings = volume === CONFIG_VOLUME && full === SETTINGS_PATH;
      if (isSettings) {
        await reloadSettings();
        applyCron();
        await scanAndCache();
      }
      res.json({ ok: true, settingsReloaded: isSettings });
    })
  );

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const code = (err as NodeJS.ErrnoException)?.code;
    const status =
      err instanceof HttpError ? err.status : code === "ENOENT" ? 404 : code === "EACCES" ? 403 : 500;
    const message = err instanceof Error ? err.message : "Internal error.";
    res.status(status).json({ error: message });
  });

  app.listen(settings.server.port, () => {
    console.log(`filer listening on port ${settings.server.port}`);
  });

  void loadCache().catch((err) => console.warn("Initial scan failed:", (err as Error).message));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
