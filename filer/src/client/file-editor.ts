import { EditorView, basicSetup } from "codemirror";
import { keymap } from "@codemirror/view";
import { Compartment, EditorState } from "@codemirror/state";
import { yaml } from "@codemirror/lang-yaml";
import { oneDark } from "@codemirror/theme-one-dark";
import { parseAllDocuments } from "yaml";
import { api } from "./api";

export type EditorElements = {
  host: HTMLElement;
  label: HTMLElement;
  status: HTMLElement;
  edit: HTMLButtonElement;
  check: HTMLButtonElement;
  checkSave: HTMLButtonElement;
  save: HTMLButtonElement;
  close: HTMLButtonElement;
  exportBtn: HTMLButtonElement;
};

type YamlProblem = { message: string; pos: number };

function validate(text: string): YamlProblem[] {
  const problems: YamlProblem[] = [];
  for (const doc of parseAllDocuments(text)) {
    for (const err of doc.errors) {
      problems.push({ message: err.message.split("\n")[0], pos: err.pos[0] });
    }
  }
  return problems;
}

/** CodeMirror editor with a read-only view and a GitHub-like Edit mode. */
export class FileEditor {
  private readonly view: EditorView;
  private readonly language = new Compartment();
  private readonly readOnly = new Compartment();
  private volume: string | null = null;
  private path: string | null = null;
  private editing = false;
  private dirty = false;
  private loading = false;

  constructor(
    private readonly els: EditorElements,
    private readonly formatLabel: (volume: string, path: string) => string = (v, p) => `${v}: ${p}`
  ) {
    this.view = new EditorView({
      parent: els.host,
      extensions: [
        basicSetup,
        oneDark,
        this.language.of([]),
        this.readOnly.of(EditorState.readOnly.of(true)),
        keymap.of([
          {
            key: "Mod-s",
            run: () => {
              void this.save(false);
              return true;
            },
          },
        ]),
        EditorView.updateListener.of((u) => {
          if (u.docChanged && !this.loading && this.editing) {
            this.dirty = true;
            this.refreshButtons();
          }
        }),
      ],
    });
    els.edit.addEventListener("click", () => void this.startEdit());
    els.check.addEventListener("click", () => this.check());
    els.checkSave.addEventListener("click", () => void this.save(true));
    els.save.addEventListener("click", () => void this.save(false));
    els.close.addEventListener("click", () => void this.closeEdit());
    els.exportBtn.addEventListener("click", () => this.exportFile());
    window.addEventListener("beforeunload", (e) => {
      if (this.editing && this.dirty) e.preventDefault();
    });
    this.applyMode();
  }

  get current(): { volume: string; path: string } | null {
    return this.volume !== null && this.path !== null ? { volume: this.volume, path: this.path } : null;
  }

  private get isYamlFile(): boolean {
    return !!this.path && /\.ya?ml$/i.test(this.path);
  }

  private query(): string {
    return `volume=${encodeURIComponent(this.volume ?? "")}&path=${encodeURIComponent(this.path ?? "")}`;
  }

  private setStatus(text: string, isError = false): void {
    this.els.status.textContent = text;
    this.els.status.classList.toggle("error", isError);
  }

  private refreshButtons(): void {
    const { els } = this;
    const has = this.current !== null;
    els.label.textContent = has
      ? this.formatLabel(this.volume as string, this.path as string) + (this.dirty ? " *" : "")
      : "No file open";
    els.edit.hidden = !has || this.editing;
    els.check.hidden = !this.editing;
    els.checkSave.hidden = !this.editing;
    els.save.hidden = !this.editing;
    els.close.hidden = !this.editing;
    els.exportBtn.hidden = !has;
    els.save.disabled = !this.dirty;
    els.checkSave.disabled = !this.dirty;
  }

  private applyMode(): void {
    this.view.dispatch({ effects: this.readOnly.reconfigure(EditorState.readOnly.of(!this.editing)) });
    this.refreshButtons();
  }

  private setDoc(text: string): void {
    this.loading = true;
    this.view.dispatch({
      changes: { from: 0, to: this.view.state.doc.length, insert: text },
      effects: this.language.reconfigure(this.isYamlFile ? yaml() : []),
    });
    this.loading = false;
  }

  private async load(volume: string, path: string): Promise<void> {
    const { content } = await api<{ content: string }>(
      `/api/file?volume=${encodeURIComponent(volume)}&path=${encodeURIComponent(path)}`
    );
    this.volume = volume;
    this.path = path;
    this.editing = false;
    this.dirty = false;
    this.setDoc(content);
    this.applyMode();
  }

  /** Opens a file in read-only mode. Returns false if it was not opened. */
  async open(volume: string, path: string): Promise<boolean> {
    if (this.editing && this.dirty && !confirm("Unsaved changes will be lost. Continue?")) return false;
    try {
      await this.load(volume, path);
      this.setStatus("");
      return true;
    } catch (e) {
      this.setStatus((e as Error).message, true);
      return false;
    }
  }

  private async startEdit(): Promise<void> {
    if (!this.current) return;
    try {
      const result = await api<{ backup: string | null }>(`/api/edit?${this.query()}`, { method: "POST" });
      await this.load(this.volume as string, this.path as string);
      this.editing = true;
      this.applyMode();
      this.setStatus(result.backup ? `Backup saved as ${result.backup}` : "Editing");
      this.view.focus();
    } catch (e) {
      this.setStatus((e as Error).message, true);
    }
  }

  private async closeEdit(): Promise<void> {
    if (!this.current) return;
    if (this.dirty && !confirm("Discard your changes?")) return;
    try {
      await this.load(this.volume as string, this.path as string);
      this.setStatus("");
    } catch (e) {
      this.setStatus((e as Error).message, true);
    }
  }

  private check(): boolean {
    if (!this.isYamlFile) {
      this.setStatus("No syntax check for this file type");
      return true;
    }
    const problems = validate(this.view.state.doc.toString());
    if (problems.length === 0) {
      this.setStatus("YAML is valid");
      return true;
    }
    const extra = problems.length > 1 ? ` (+${problems.length - 1} more)` : "";
    this.setStatus(problems[0].message + extra, true);
    this.view.dispatch({
      selection: { anchor: Math.min(problems[0].pos, this.view.state.doc.length) },
      scrollIntoView: true,
    });
    this.view.focus();
    return false;
  }

  private async save(withCheck: boolean): Promise<void> {
    if (!this.editing || !this.current || !this.dirty) return;
    if (withCheck && !this.check()) return;
    try {
      const result = await api<{ settingsReloaded: boolean }>(`/api/file?${this.query()}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: this.view.state.doc.toString() }),
      });
      this.dirty = false;
      this.refreshButtons();
      this.setStatus(
        (withCheck ? "Checked and saved" : "Saved") + (result.settingsReloaded ? ", settings reloaded" : "")
      );
    } catch (e) {
      this.setStatus((e as Error).message, true);
    }
  }

  private exportFile(): void {
    if (!this.current) return;
    const blob = new Blob([this.view.state.doc.toString()], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = (this.path as string).split("/").pop() ?? "file";
    link.click();
    URL.revokeObjectURL(url);
  }
}
