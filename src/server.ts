import express, { NextFunction, Request, Response } from "express";
import fs from "node:fs/promises";
import path from "node:path";

const ROOT = path.resolve(process.env.YAML_ROOT ?? "/data");
const PORT = Number(process.env.PORT ?? 8080);
const SKIP_DIRS = new Set([".git", "node_modules"]);

const isYaml = (name: string) => /\.ya?ml$/i.test(name);

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

type TreeNode = {
  name: string;
  path: string;
  type: "dir" | "file";
  children?: TreeNode[];
};

async function scan(dir: string): Promise<TreeNode[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const nodes: TreeNode[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(ROOT, full).split(path.sep).join("/");
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const children = await scan(full).catch(() => [] as TreeNode[]);
      if (children.length > 0) {
        nodes.push({ name: entry.name, path: rel, type: "dir", children });
      }
    } else if (entry.isFile() && isYaml(entry.name)) {
      nodes.push({ name: entry.name, path: rel, type: "file" });
    }
  }
  return nodes;
}

function resolveSafe(rel: unknown): string {
  if (typeof rel !== "string" || rel === "" || !isYaml(rel)) {
    throw new HttpError(400, "Chemin invalide : un fichier .yml ou .yaml est attendu.");
  }
  const full = path.resolve(ROOT, rel);
  if (!full.startsWith(ROOT + path.sep)) {
    throw new HttpError(400, "Chemin en dehors du dossier racine.");
  }
  return full;
}

type Handler = (req: Request, res: Response) => Promise<void>;
const wrap =
  (handler: Handler) => (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch(next);
  };

const app = express();
app.use(express.json({ limit: "5mb" }));
app.use(express.static(path.join(__dirname, "..", "public")));

app.get(
  "/api/tree",
  wrap(async (_req, res) => {
    res.json(await scan(ROOT));
  })
);

app.get(
  "/api/file",
  wrap(async (req, res) => {
    const full = resolveSafe(req.query.path);
    const content = await fs.readFile(full, "utf8");
    res.json({ content });
  })
);

app.put(
  "/api/file",
  wrap(async (req, res) => {
    const full = resolveSafe(req.query.path);
    const content = req.body?.content;
    if (typeof content !== "string") {
      throw new HttpError(400, "Le champ « content » (texte) est requis.");
    }
    await fs.writeFile(full, content, "utf8");
    res.json({ ok: true });
  })
);

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const code = (err as NodeJS.ErrnoException)?.code;
  const status =
    err instanceof HttpError ? err.status : code === "ENOENT" ? 404 : code === "EACCES" ? 403 : 500;
  const message = err instanceof Error ? err.message : "Erreur interne.";
  res.status(status).json({ error: message });
});

app.listen(PORT, () => {
  console.log(`yamler écoute sur le port ${PORT}, racine : ${ROOT}`);
});
