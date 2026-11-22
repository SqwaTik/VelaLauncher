import { defineStore } from "pinia";
import { ref } from "vue";
import type {
  ModProject,
  InstalledMod,
  ModpackProgress,
} from "@shared/types";
import { useInstancesStore } from "./instances";
import { bundledMod } from "@shared/constants";

function cleanError(error: unknown): string {
  const value = (error instanceof Error ? error.message : String(error))
    .replace(/^Error invoking remote method '[^']+':\s*/i, "")
    .replace(/^Error:\s*/i, "")
    .trim();
  if (!value || /^aggregate\s*error$/i.test(value))
    return "Не удалось подключиться к Modrinth. Проверьте интернет и повторите попытку.";
  return value.length > 260 ? `${value.slice(0, 257)}…` : value;
}

/** Modrinth browse + install state, all backed by the main-process service. */
export const useModsStore = defineStore("mods", () => {
  const results = ref<ModProject[]>([]);
  const totalHits = ref(0);
  const offset = ref(0);
  const loading = ref(false);
  const error = ref("");
  const notice = ref("");
  const packBusy = ref(false);
  const packProgress = ref<ModpackProgress | null>(null);

  const installed = ref<InstalledMod[]>([]);
  const detailsCache = ref<Record<string, ModProject>>({});
  /** filename -> 0..1 download progress while installing */
  const installProgress = ref<Record<string, number>>({});
  /** set of projectIds currently being installed */
  const busy = ref<Set<string>>(new Set());

  let unsub: (() => void) | null = null;
  function subscribe(): void {
    unsub?.();
    unsub = window.royale.mods.onProgress((p) => {
      if (p.done) {
        delete installProgress.value[p.filename];
        installProgress.value = { ...installProgress.value };
      } else {
        installProgress.value = {
          ...installProgress.value,
          [p.filename]: p.progress,
        };
      }
    });
    window.royale.modpacks.onProgress((progress) => {
      packProgress.value = progress;
      if (progress.phase === "done") packBusy.value = false;
    });
  }

  async function search(
    query: string,
    category: string,
    sort: string,
    append = false,
  ): Promise<void> {
    loading.value = true;
    error.value = "";
    try {
      const next = append ? offset.value + 30 : 0;
      const res = await window.royale.mods.search(query, category, sort, next);
      results.value = append ? [...results.value, ...res.hits] : res.hits;
      totalHits.value = res.total_hits;
      offset.value = res.offset;
    } catch (e) {
      error.value = cleanError(e);
    } finally {
      loading.value = false;
    }
  }

  let installedToken = 0;
  /**
   * The folder listing comes first and shows at once; icons and descriptions from Modrinth follow in the background.
   * Waiting for the lookups kept the Mods tab blank for up to 100 s on a slow or blocked connection.
   */
  async function loadInstalled(): Promise<void> {
    const token = ++installedToken;
    installed.value = await window.royale.mods.installedList(false);
    void window.royale.mods
      .installedList(true)
      .then((list) => {
        if (token === installedToken) installed.value = list;
      })
      .catch(() => {});
  }

  async function loadProject(projectId: string): Promise<ModProject> {
    const cached = detailsCache.value[projectId];
    if (cached) return cached;
    const project = await window.royale.mods.project(projectId);
    detailsCache.value = { ...detailsCache.value, [projectId]: project };
    return project;
  }

  function normalized(value: string): string {
    return value.toLocaleLowerCase().replace(/[^a-z0-9а-яё]+/g, "");
  }

  function isInstalled(project: ModProject): boolean {
    const slug = normalized(project.slug);
    const title = normalized(project.title);
    return installed.value.some((mod) => {
      if (mod.projectId === project.project_id) return true;
      if (mod.projectId) return false;
      const filename = normalized(mod.filename);
      return (
        (slug.length >= 4 && filename.includes(slug)) ||
        (title.length >= 4 && filename.includes(title))
      );
    });
  }

  /** Mods nested in the Vela client; the catalogue shows them as built in instead of offering an install. */
  function isBundled(project: ModProject): boolean {
    return Boolean(bundledMod(project.slug));
  }

  async function installLatest(project: ModProject): Promise<void> {
    if (busy.value.has(project.project_id) || isInstalled(project) || isBundled(project)) return;
    busy.value = new Set(busy.value).add(project.project_id);
    error.value = "";
    notice.value = "";
    try {
      await window.royale.mods.installProject(
        project.project_id,
        project.title,
      );
      await loadInstalled();
      // The card state updates immediately after refresh; a second success
      // banner only repeats the same information and shifts the catalogue.
      notice.value = "";
    } catch (e) {
      error.value = cleanError(e);
    } finally {
      const s = new Set(busy.value);
      s.delete(project.project_id);
      busy.value = s;
    }
  }

  /**
   * Switching is a file rename, so the UI flips at once and only reverts if the
   * rename fails. Reloading the whole list here used to re-identify every
   * unknown jar on Modrinth, which made each switch take seconds.
   */
  function setEnabled(filenames: Set<string>, enabled: boolean): void {
    installed.value = installed.value.map((mod) =>
      filenames.has(mod.filename) ? { ...mod, enabled } : mod,
    );
  }

  async function toggle(mod: InstalledMod): Promise<void> {
    const enabled = !mod.enabled;
    const names = new Set([mod.filename]);
    setEnabled(names, enabled);
    try {
      await window.royale.mods.toggle(mod.filename, enabled);
    } catch (e) {
      setEnabled(names, !enabled);
      error.value = cleanError(e);
    }
  }

  async function toggleMany(
    items: InstalledMod[],
    enabled: boolean,
  ): Promise<void> {
    setEnabled(new Set(items.map((item) => item.filename)), enabled);
    const results = await Promise.allSettled(
      items.map((item) => window.royale.mods.toggle(item.filename, enabled)),
    );
    const failed = items.filter((_, i) => results[i].status === "rejected");
    if (failed.length) {
      setEnabled(new Set(failed.map((item) => item.filename)), !enabled);
      const reason = results.find((r) => r.status === "rejected") as
        | PromiseRejectedResult
        | undefined;
      error.value = cleanError(reason?.reason);
    }
  }

  async function remove(mod: InstalledMod): Promise<void> {
    await window.royale.mods.remove(mod.filename);
    await loadInstalled();
  }

  async function removeMany(items: InstalledMod[]): Promise<void> {
    await Promise.all(
      items.map((item) => window.royale.mods.remove(item.filename)),
    );
    await loadInstalled();
  }

  async function importPack(path?: string): Promise<void> {
    if (packBusy.value) return;
    packBusy.value = true;
    packProgress.value = {
      phase: "reading",
      progress: 0,
      message: "Читаем сборку",
    };
    error.value = "";
    notice.value = "";
    try {
      const result = await window.royale.modpacks.import(path);
      if (!result) return;
      await useInstancesStore().hydrate();
      window.dispatchEvent(new CustomEvent("royale:instance-changed"));
      await loadInstalled();
      notice.value = `Сборка «${result.name}» импортирована`;
    } catch (reason) {
      error.value = cleanError(reason);
    } finally {
      packBusy.value = false;
    }
  }

  async function exportPack(): Promise<void> {
    if (packBusy.value) return;
    packBusy.value = true;
    packProgress.value = {
      phase: "packing",
      progress: 0,
      message: "Собираем архив",
    };
    error.value = "";
    notice.value = "";
    try {
      const result = await window.royale.modpacks.export();
      if (!result) return;
      notice.value = `Сборка сохранена: ${result.path}`;
    } catch (reason) {
      error.value = cleanError(reason);
    } finally {
      packBusy.value = false;
    }
  }

  return {
    results,
    totalHits,
    offset,
    loading,
    error,
    notice,
    packBusy,
    packProgress,
    installed,
    detailsCache,
    installProgress,
    busy,
    subscribe,
    search,
    loadInstalled,
    loadProject,
    isInstalled,
    isBundled,
    installLatest,
    toggle,
    toggleMany,
    remove,
    removeMany,
    importPack,
    exportPack,
  };
});
