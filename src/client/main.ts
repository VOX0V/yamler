import { EditorView, basicSetup } from "codemirror";
import { keymap } from "@codemirror/view";
import { Compartment, EditorState } from "@codemirror/state";
import { yaml } from "@codemirror/lang-yaml";
import { oneDark } from "@codemirror/theme-one-dark";
import { parseAllDocuments } from "yaml";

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
type YamlProblem = { message: string; pos: number };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const treeEl = $("tree");
const versionEl = $("version");
const lastScanEl = $("last-scan");
const fileEl = $("file-name");
const statusEl = $("status");
const editorEl = $("editor");
const refreshBtn = $<HTMLButtonElement>("refresh");
const editBtn = $<HTMLButtonElement>("edit");
const checkBtn = $<HTMLButtonElement>("check");
const checkSaveBtn = $<HTMLButtonElement>("check-save");
const saveBtn = $<HTMLButtonElement>("save");
const closeBtn = $<HTMLButtonElement>("close");
const exportBtn = $<HTMLButtonElement>("export");
const accountEl = $("account");
const usernameEl = $("username");
const adminLink = $("admin-link");
const logoutBtn = $<HTMLButtonElement>("logout");

let currentVolume: string | null = null;
let currentPath: string | null = null;
let editing = false;
let dirty = false;
let loading = false;
let activeBtn: HTMLButtonElement | null = null;

const hasFile = () => currentVolume !== null && currentPath !== null;
const isYamlFile = () => !!currentPath && /\.ya?ml$/i.test(currentPath);
const fileQuery = () =>
  `volume=${encodeURIComponent(currentVolume ?? "")}&path=${encodeURIComponent(currentPath ?? "")}`;

function setStatus(text: string, isError = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle("error", isError);
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { "X-Requested-With": "yamler", ...(init?.headers as Record<string, string>) },
  });
  if (res.status === 401) {
    location.href = "/login";
    throw new Error("Authentication required.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `Error ${res.status}`);
  return data as T;
}

function refreshButtons() {
  fileEl.textContent = hasFile()
    ? `${currentVolume}: ${currentPath}${dirty ? " *" : ""}`
    : "No file open";
  editBtn.hidden = !hasFile() || editing;
  checkBtn.hidden = !editing;
  checkSaveBtn.hidden = !editing;
  saveBtn.hidden = !editing;
  closeBtn.hidden = !editing;
  exportBtn.hidden = !hasFile();
  saveBtn.disabled = !dirty;
  checkSaveBtn.disabled = !dirty;
}

const language = new Compartment();
const readOnly = new Compartment();

const view = new EditorView({
  parent: editorEl,
  extensions: [
    basicSetup,
    oneDark,
    language.of([]),
    readOnly.of(EditorState.readOnly.of(true)),
    keymap.of([
      {
        key: "Mod-s",
        run: () => {
          void save(false);
          return true;
        },
      },
    ]),
    EditorView.updateListener.of((u) => {
      if (u.docChanged && !loading && editing) {
        dirty = true;
        refreshButtons();
      }
    }),
  ],
});

function applyMode() {
  view.dispatch({ effects: readOnly.reconfigure(EditorState.readOnly.of(!editing)) });
  refreshButtons();
}

function setDoc(text: string) {
  loading = true;
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: text },
    effects: language.reconfigure(isYamlFile() ? yaml() : []),
  });
  loading = false;
}

async function load(volume: string, path: string) {
  const { content } = await api<{ content: string }>(
    `/api/file?volume=${encodeURIComponent(volume)}&path=${encodeURIComponent(path)}`
  );
  currentVolume = volume;
  currentPath = path;
  editing = false;
  dirty = false;
  setDoc(content);
  applyMode();
}

async function openFile(volume: string, path: string, btn: HTMLButtonElement) {
  if (editing && dirty && !confirm("Unsaved changes will be lost. Continue?")) return;
  try {
    await load(volume, path);
    activeBtn?.classList.remove("active");
    btn.classList.add("active");
    activeBtn = btn;
    setStatus("");
  } catch (e) {
    setStatus((e as Error).message, true);
  }
}

async function startEdit() {
  if (!hasFile()) return;
  try {
    const result = await api<{ backup: string | null }>(`/api/edit?${fileQuery()}`, {
      method: "POST",
    });
    await load(currentVolume as string, currentPath as string);
    editing = true;
    applyMode();
    setStatus(result.backup ? `Backup saved as ${result.backup}` : "Editing");
    view.focus();
  } catch (e) {
    setStatus((e as Error).message, true);
  }
}

async function closeEdit() {
  if (!hasFile()) return;
  if (dirty && !confirm("Discard your changes?")) return;
  try {
    await load(currentVolume as string, currentPath as string);
    setStatus("");
  } catch (e) {
    setStatus((e as Error).message, true);
  }
}

function validate(text: string): YamlProblem[] {
  const problems: YamlProblem[] = [];
  for (const doc of parseAllDocuments(text)) {
    for (const err of doc.errors) {
      problems.push({ message: err.message.split("\n")[0], pos: err.pos[0] });
    }
  }
  return problems;
}

function check(): boolean {
  if (!isYamlFile()) {
    setStatus("No syntax check for this file type");
    return true;
  }
  const problems = validate(view.state.doc.toString());
  if (problems.length === 0) {
    setStatus("YAML is valid");
    return true;
  }
  const extra = problems.length > 1 ? ` (+${problems.length - 1} more)` : "";
  setStatus(problems[0].message + extra, true);
  view.dispatch({
    selection: { anchor: Math.min(problems[0].pos, view.state.doc.length) },
    scrollIntoView: true,
  });
  view.focus();
  return false;
}

async function save(withCheck: boolean) {
  if (!editing || !hasFile() || !dirty) return;
  if (withCheck && !check()) return;
  try {
    const result = await api<{ settingsReloaded: boolean }>(`/api/file?${fileQuery()}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: view.state.doc.toString() }),
    });
    dirty = false;
    refreshButtons();
    setStatus(
      (withCheck ? "Checked and saved" : "Saved") + (result.settingsReloaded ? ", settings reloaded" : "")
    );
    if (result.settingsReloaded) await loadTree();
  } catch (e) {
    setStatus((e as Error).message, true);
  }
}

function exportFile() {
  if (!hasFile()) return;
  const blob = new Blob([view.state.doc.toString()], { type: "text/plain" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = (currentPath as string).split("/").pop() ?? "file";
  link.click();
  URL.revokeObjectURL(url);
}

function renderNodes(volume: string, nodes: TreeNode[], parent: HTMLElement) {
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
      if (volume === currentVolume && node.path === currentPath) {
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
editBtn.addEventListener("click", () => void startEdit());
checkBtn.addEventListener("click", () => void check());
checkSaveBtn.addEventListener("click", () => void save(true));
saveBtn.addEventListener("click", () => void save(false));
closeBtn.addEventListener("click", () => void closeEdit());
exportBtn.addEventListener("click", exportFile);
logoutBtn.addEventListener("click", () => {
  void api("/api/auth/logout", { method: "POST" })
    .catch(() => {})
    .then(() => {
      location.href = "/login";
    });
});
window.addEventListener("beforeunload", (e) => {
  if (editing && dirty) e.preventDefault();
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
    usernameEl.textContent = me.username ?? "";
    adminLink.hidden = !me.is_admin;
  })
  .catch(() => {});

applyMode();
void loadTree();
