import { api } from "./api";
import { FileEditor } from "./file-editor";

type TreeNode = {
  name: string;
  path: string;
  type: "dir" | "file";
  children?: TreeNode[];
};
type VolumeData = {
  name: string;
  tree: TreeNode[];
  counts: { total: number };
  error?: string;
};
type TreeResponse = { scannedAt: string; volumes: VolumeData[] };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const treeEl = $("tree");
const versionEl = $("version");
const lastScanEl = $("last-scan");
const statusEl = $("status");
const refreshBtn = $<HTMLButtonElement>("refresh");
const logoutBtn = $<HTMLButtonElement>("logout");
const accountEl = $("account");
const usernameEl = $("username");
const settingsLink = $("settings-link");

const editor = new FileEditor({
  host: $("editor"),
  label: $("file-name"),
  status: statusEl,
  edit: $<HTMLButtonElement>("edit"),
  check: $<HTMLButtonElement>("check"),
  checkSave: $<HTMLButtonElement>("check-save"),
  save: $<HTMLButtonElement>("save"),
  close: $<HTMLButtonElement>("close"),
  exportBtn: $<HTMLButtonElement>("export"),
});

let activeBtn: HTMLButtonElement | null = null;

function setStatus(text: string, isError = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle("error", isError);
}

async function openFile(volume: string, path: string, btn: HTMLButtonElement) {
  if (await editor.open(volume, path)) {
    activeBtn?.classList.remove("active");
    btn.classList.add("active");
    activeBtn = btn;
  }
}

function renderNodes(volume: string, nodes: TreeNode[], parent: HTMLElement) {
  const current = editor.current;
  for (const node of nodes) {
    if (node.type === "dir") {
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      summary.textContent = node.name;
      details.appendChild(summary);
      const inner = document.createElement("div");
      inner.className = "children";
      renderNodes(volume, node.children ?? [], inner);
      details.appendChild(inner);
      parent.appendChild(details);
    } else {
      const btn = document.createElement("button");
      btn.className = "file";
      btn.textContent = node.name;
      if (current && current.volume === volume && current.path === node.path) {
        btn.classList.add("active");
        activeBtn = btn;
      }
      btn.addEventListener("click", () => void openFile(volume, node.path, btn));
      parent.appendChild(btn);
    }
  }
}

function renderVolume(volume: VolumeData) {
  const details = document.createElement("details");
  details.className = "volume";
  details.open = true;
  const summary = document.createElement("summary");
  summary.textContent = `${volume.name} (${volume.counts.total})`;
  details.appendChild(summary);
  const inner = document.createElement("div");
  inner.className = "children";
  if (volume.error || volume.tree.length === 0) {
    const note = document.createElement("p");
    note.className = volume.error ? "volume-note error" : "volume-note";
    note.textContent = volume.error ?? "No matching file.";
    inner.appendChild(note);
  } else {
    renderNodes(volume.name, volume.tree, inner);
  }
  details.appendChild(inner);
  treeEl.appendChild(details);
}

async function loadTree(refresh = false) {
  try {
    const data = refresh
      ? await api<TreeResponse>("/api/refresh", { method: "POST" })
      : await api<TreeResponse>("/api/tree");
    lastScanEl.textContent = `Last scan: ${new Date(data.scannedAt).toLocaleString()}`;
    treeEl.textContent = "";
    activeBtn = null;
    for (const volume of data.volumes) renderVolume(volume);
    if (refresh) setStatus("File list refreshed");
  } catch (e) {
    treeEl.textContent = "";
    setStatus((e as Error).message, true);
  }
}

refreshBtn.addEventListener("click", () => void loadTree(true));
logoutBtn.addEventListener("click", () => {
  void api("/api/auth/logout", { method: "POST" })
    .catch(() => {})
    .then(() => {
      location.href = "/login";
    });
});

api<{ version: string }>("/api/info")
  .then((info) => {
    versionEl.textContent = info.version;
  })
  .catch(() => {});

api<{ auth_enabled: boolean; username?: string; is_admin?: boolean }>("/api/auth/me")
  .then((me) => {
    if (!me.auth_enabled) return;
    accountEl.hidden = false;
    logoutBtn.hidden = false;
    usernameEl.textContent = me.username ?? "";
    settingsLink.hidden = !me.is_admin;
  })
  .catch(() => {});

void loadTree();
