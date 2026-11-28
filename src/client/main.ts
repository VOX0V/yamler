import { EditorView, basicSetup } from "codemirror";
import { keymap } from "@codemirror/view";
import { yaml } from "@codemirror/lang-yaml";
import { oneDark } from "@codemirror/theme-one-dark";

type TreeNode = {
  name: string;
  path: string;
  type: "dir" | "file";
  children?: TreeNode[];
};

const treeEl = document.getElementById("tree") as HTMLElement;
const fileEl = document.getElementById("file-name") as HTMLElement;
const statusEl = document.getElementById("status") as HTMLElement;
const saveBtn = document.getElementById("save") as HTMLButtonElement;
const editorEl = document.getElementById("editor") as HTMLElement;

let current: string | null = null;
let dirty = false;
let loading = false;
let activeBtn: HTMLButtonElement | null = null;

function setStatus(text: string, isError = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle("error", isError);
}

function refreshHeader() {
  fileEl.textContent = current ? current + (dirty ? " •" : "") : "Aucun fichier ouvert";
  saveBtn.disabled = !current || !dirty;
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `Erreur ${res.status}`);
  return data as T;
}

const view = new EditorView({
  parent: editorEl,
  extensions: [
    basicSetup,
    yaml(),
    oneDark,
    keymap.of([
      {
        key: "Mod-s",
        run: () => {
          void save();
          return true;
        },
      },
    ]),
    EditorView.updateListener.of((u) => {
      if (u.docChanged && !loading && current) {
        dirty = true;
        refreshHeader();
      }
    }),
  ],
});

async function save() {
  if (!current || !dirty) return;
  try {
    await api(`/api/file?path=${encodeURIComponent(current)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: view.state.doc.toString() }),
    });
    dirty = false;
    refreshHeader();
    setStatus("Enregistré");
  } catch (e) {
    setStatus((e as Error).message, true);
  }
}

async function openFile(path: string, btn: HTMLButtonElement) {
  if (dirty && !confirm("Les modifications non enregistrées seront perdues. Continuer ?")) return;
  try {
    const { content } = await api<{ content: string }>(`/api/file?path=${encodeURIComponent(path)}`);
    loading = true;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: content } });
    loading = false;
    current = path;
    dirty = false;
    activeBtn?.classList.remove("active");
    btn.classList.add("active");
    activeBtn = btn;
    refreshHeader();
    setStatus("");
  } catch (e) {
    loading = false;
    setStatus((e as Error).message, true);
  }
}

function renderNodes(nodes: TreeNode[], parent: HTMLElement) {
  for (const node of nodes) {
    if (node.type === "dir") {
      const details = document.createElement("details");
      details.open = true;
      const summary = document.createElement("summary");
      summary.textContent = node.name;
      details.appendChild(summary);
      const inner = document.createElement("div");
      inner.className = "children";
      renderNodes(node.children ?? [], inner);
      details.appendChild(inner);
      parent.appendChild(details);
    } else {
      const btn = document.createElement("button");
      btn.className = "file";
      btn.textContent = node.name;
      btn.addEventListener("click", () => void openFile(node.path, btn));
      parent.appendChild(btn);
    }
  }
}

async function loadTree() {
  try {
    const nodes = await api<TreeNode[]>("/api/tree");
    treeEl.textContent = "";
    if (nodes.length === 0) {
      treeEl.textContent = "Aucun fichier .yml ou .yaml trouvé.";
      return;
    }
    renderNodes(nodes, treeEl);
  } catch (e) {
    treeEl.textContent = "";
    setStatus((e as Error).message, true);
  }
}

saveBtn.addEventListener("click", () => void save());
window.addEventListener("beforeunload", (e) => {
  if (dirty) e.preventDefault();
});

refreshHeader();
void loadTree();
