import type { ChatThread, Project, UserPreferences } from "../types";
import { currentEmployeeNo } from "./session";

// 대화와 프로젝트는 직원마다 따로 저장한다
const threadsKey = () => `prism.client.threads.v1.${currentEmployeeNo()}`;
const projectsKey = () => `prism.client.projects.v1.${currentEmployeeNo()}`;
const PREFS_KEY = "prism.client.prefs.v1";

export const DEFAULT_PREFS: UserPreferences = {
  theme: "dark",
};

export function loadPrefs(): UserPreferences {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<UserPreferences>;
    return {
      ...DEFAULT_PREFS,
      ...parsed,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function savePrefs(prefs: UserPreferences): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota failures
  }
}

export function loadThreads(): ChatThread[] {
  try {
    const raw = localStorage.getItem(threadsKey());
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return (parsed as ChatThread[]).map((thread) => ({
      ...thread,
      messages: thread.messages.map((m) =>
        m.status === "streaming" ? { ...m, status: "stopped" } : m,
      ),
    }));
  } catch {
    return [];
  }
}

export function saveThreads(threads: ChatThread[]): void {
  try {
    localStorage.setItem(threadsKey(), JSON.stringify(threads));
  } catch {
    // ignore storage quota failures
  }
}

export function loadProjects(): Project[] {
  try {
    const raw = localStorage.getItem(projectsKey());
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return (parsed as Partial<Project>[]).map((p) => ({
      id: p.id || "",
      persona: p.persona || "developer",
      name: p.name || "프로젝트",
      instructions: p.instructions || "",
      references: Array.isArray(p.references) ? p.references : [],
      githubRepo: p.githubRepo,
      localFolderName: p.localFolderName,
      localBranch: p.localBranch,
      createdAt: p.createdAt || Date.now(),
      updatedAt: p.updatedAt || Date.now(),
    }));
  } catch {
    return [];
  }
}

export function saveProjects(projects: Project[]): void {
  try {
    localStorage.setItem(projectsKey(), JSON.stringify(projects));
  } catch {
    // ignore storage quota failures
  }
}
