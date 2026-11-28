import { api } from "./api";
import { FileEditor } from "./file-editor";

type AdminUser = {
  id: number;
  username: string;
  is_admin: boolean;
  active: boolean;
  created_at: string;
  last_login_at: string | null;
};
type AdminBan = { ip: string; fail_count: number; banned_until: string | null };
type HistoryEntry = { timestamp: string; username: string; ip: string; success: boolean };
type Overview = {
  current_user_id: number;
  users: AdminUser[];
  bans: AdminBan[];
  history: HistoryEntry[];
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const messageEl = $("message");
const usersBody = $("users");
const bansBody = $("bans");
const historyBody = $("history");
const form = $<HTMLFormElement>("add-user");

// The settings file is exposed through a virtual volume, reserved to admins
new FileEditor(
  {
    host: $("editor"),
    label: $("file-name"),
    status: $("status"),
    edit: $<HTMLButtonElement>("edit"),
    check: $<HTMLButtonElement>("check"),
    checkSave: $<HTMLButtonElement>("check-save"),
    save: $<HTMLButtonElement>("save"),
    close: $<HTMLButtonElement>("close"),
    exportBtn: $<HTMLButtonElement>("export"),
  },
  (_volume, path) => path
).open("filer-config", "settings.yml");

const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "-");

function setMessage(text: string, isError = false) {
  messageEl.textContent = text;
  messageEl.classList.toggle("error", isError);
}

function cell(row: HTMLTableRowElement, text: string): HTMLTableCellElement {
  const td = document.createElement("td");
  td.textContent = text;
  row.appendChild(td);
  return td;
}

function badge(row: HTMLTableRowElement, text: string, kind: "ok" | "off" | ""): void {
  const td = document.createElement("td");
  const span = document.createElement("span");
  span.className = `badge ${kind}`.trim();
  span.textContent = text;
  td.appendChild(span);
  row.appendChild(td);
}

function button(label: string, className: string, onClick: () => void): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.textContent = label;
  btn.className = className;
  btn.addEventListener("click", onClick);
  return btn;
}

async function act(request: () => Promise<unknown>, success: string) {
  try {
    await request();
    setMessage(success);
    await load();
  } catch (e) {
    setMessage((e as Error).message, true);
  }
}

function render(o: Overview) {
  usersBody.textContent = "";
  for (const u of o.users) {
    const row = document.createElement("tr");
    cell(row, u.username);
    badge(row, u.is_admin ? "Admin" : "User", "");
    badge(row, u.active ? "Active" : "Disabled", u.active ? "ok" : "off");
    cell(row, fmt(u.created_at));
    cell(row, fmt(u.last_login_at));
    const actions = document.createElement("td");
    if (u.id !== o.current_user_id) {
      actions.appendChild(
        button(u.active ? "Disable" : "Enable", "secondary small", () =>
          void act(() => api(`/api/admin/users/${u.id}/toggle`, { method: "POST" }), "User updated")
        )
      );
      actions.appendChild(
        button("Delete", "secondary danger small", () => {
          if (!confirm(`Delete user "${u.username}"?`)) return;
          void act(() => api(`/api/admin/users/${u.id}`, { method: "DELETE" }), "User deleted");
        })
      );
    }
    row.appendChild(actions);
    usersBody.appendChild(row);
  }

  bansBody.textContent = "";
  if (o.bans.length === 0) {
    const row = document.createElement("tr");
    cell(row, "No active ban").colSpan = 4;
    bansBody.appendChild(row);
  }
  for (const b of o.bans) {
    const row = document.createElement("tr");
    cell(row, b.ip);
    cell(row, String(b.fail_count));
    cell(row, fmt(b.banned_until));
    const actions = document.createElement("td");
    actions.appendChild(
      button("Unban", "secondary small", () =>
        void act(
          () =>
            api("/api/admin/bans/clear", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ ip: b.ip }),
            }),
          "IP unbanned"
        )
      )
    );
    row.appendChild(actions);
    bansBody.appendChild(row);
  }

  historyBody.textContent = "";
  for (const h of o.history) {
    const row = document.createElement("tr");
    cell(row, fmt(h.timestamp));
    cell(row, h.username);
    cell(row, h.ip);
    badge(row, h.success ? "Success" : "Failed", h.success ? "ok" : "off");
    historyBody.appendChild(row);
  }
}

async function load() {
  try {
    render(await api<Overview>("/api/admin/overview"));
  } catch (e) {
    setMessage((e as Error).message, true);
  }
}

form.addEventListener("submit", (e) => {
  e.preventDefault();
  const body = {
    username: (form.elements.namedItem("username") as HTMLInputElement).value,
    password: (form.elements.namedItem("password") as HTMLInputElement).value,
    is_admin: (form.elements.namedItem("is_admin") as HTMLInputElement).checked,
  };
  void act(
    () =>
      api("/api/admin/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }).then(() => form.reset()),
    "User created"
  );
});

void load();
