import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderGit2,
  FolderPlus,
  History,
  LogOut,
  MessageSquare,
  Moon,
  PanelLeftClose,
  Plus,
  Search,
  SlidersHorizontal,
  SquarePen,
  Sun,
  Trash2,
} from "lucide-react";
import { useMemo, useState } from "react";
import type {
  ChatThread,
  Employee,
  MyUsage,
  PersonaMode,
  Project,
  ThemeMode,
} from "../types";
import { logout, usageLabel } from "../lib/session";
import { APP_NAME } from "../lib/brand";
import { CompanyLogo } from "./CompanyLogo";

interface SidebarProps {
  open: boolean;
  persona: PersonaMode;
  theme: ThemeMode;
  employee: Employee;
  /** 본인이 이번 달에 쓴 금액과 한도 */
  usage: MyUsage | null;
  projects: Project[];
  threads: ChatThread[];
  activeProjectId: string | null;
  activeThreadId: string | null;
  onNewChat: (projectId?: string) => void;
  onSelectProject: (projectId: string) => void;
  onCreateProject: () => void;
  onEditProject: (project: Project) => void;
  onSelectThread: (id: string) => void;
  onDeleteThread: (id: string) => void;
  onCloseMobile: () => void;
  onToggleCollapse: () => void;
  onToggleTheme: () => void;
  onRequestBudget: () => void;
  onRequestException: () => void;
}

export function Sidebar({
  open,
  persona,
  theme,
  employee,
  usage,
  projects,
  threads,
  activeProjectId,
  activeThreadId,
  onNewChat,
  onSelectProject,
  onCreateProject,
  onEditProject,
  onSelectThread,
  onDeleteThread,
  onCloseMobile,
  onToggleCollapse,
  onToggleTheme,
  onRequestBudget,
  onRequestException,
}: SidebarProps) {
  const usageText = usageLabel(usage);
  const [query, setQuery] = useState("");
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const [expandedLimits, setExpandedLimits] = useState<Record<string, boolean>>({});

  const q = query.trim().toLowerCase();

  const filteredThreads = useMemo(() => {
    if (!q) return threads;
    return threads.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        t.messages.some((m) => m.content.toLowerCase().includes(q)),
    );
  }, [threads, q]);

  const threadsByProject = useMemo(() => {
    const map = new Map<string, ChatThread[]>();
    for (const t of filteredThreads) {
      if (!t.projectId) continue;
      const list = map.get(t.projectId) || [];
      list.push(t);
      map.set(t.projectId, list);
    }
    return map;
  }, [filteredThreads]);

  const visibleProjects = useMemo(() => {
    if (!q) return projects;
    return projects.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        (threadsByProject.get(p.id)?.length ?? 0) > 0,
    );
  }, [projects, q, threadsByProject]);

  const standaloneThreads = useMemo(
    () => filteredThreads.filter((t) => !t.projectId),
    [filteredThreads],
  );

  const toggleProjectCollapse = (projectId: string) => {
    setCollapsedProjects((prev) => ({ ...prev, [projectId]: !prev[projectId] }));
  };

  return (
    <>
      {open && <div className="mobile-backdrop" onClick={onCloseMobile} />}
      <aside className={`sidebar ${open ? "open" : "collapsed"}`} aria-label="대화 및 프로젝트 탐색">
        <div className="sidebar-top">
          <div className="brand-row">
            <div className="brand">
              <span className="brand-icon">
                <CompanyLogo size={19} />
              </span>
              <div className="brand-text">
                <strong>{APP_NAME}</strong>
                <span>{persona === "developer" ? "개발자 워크스페이스" : "사내 AI 워크스페이스"}</span>
              </div>
            </div>
            <button
              type="button"
              className="icon-btn"
              onClick={onToggleCollapse}
              title="사이드바 접기"
              aria-label="사이드바 접기"
            >
              <PanelLeftClose size={17} />
            </button>
          </div>

          <button type="button" className="new-chat-btn" onClick={() => onNewChat()}>
            <SquarePen size={15} />
            <span>새 대화</span>
            <kbd>Ctrl+N</kbd>
          </button>

          <div className="sidebar-search">
            <Search size={14} />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="프로젝트·대화 검색..."
              aria-label="프로젝트 및 대화 검색"
            />
          </div>
        </div>

        <div className="sidebar-threads">
          {/* Projects Section */}
          <div className="sidebar-section">
            <div className="sidebar-section-header">
              <span>프로젝트</span>
              <button
                type="button"
                className="section-add-btn"
                onClick={onCreateProject}
                title="새 프로젝트 만들기"
                aria-label="새 프로젝트 만들기"
              >
                <Plus size={14} />
              </button>
            </div>

            {visibleProjects.length === 0 ? (
              <button
                type="button"
                className="create-project-inline"
                onClick={onCreateProject}
              >
                <FolderPlus size={15} />
                <span>새 프로젝트 만들기</span>
              </button>
            ) : (
              <ul className="project-tree">
                {visibleProjects.map((project) => {
                  const projectThreads = threadsByProject.get(project.id) || [];
                  const isCollapsed = Boolean(collapsedProjects[project.id]) && !q;
                  const isActiveProject = activeProjectId === project.id && !activeThreadId;
                  const hasCodeLink = Boolean(project.githubRepo || project.localFolderName);
                  const showAll = Boolean(expandedLimits[project.id]) || Boolean(q);
                  const displayedThreads = showAll
                    ? projectThreads
                    : projectThreads.slice(0, 4);

                  return (
                    <li key={project.id} className="project-node">
                      <div
                        className={`project-row ${isActiveProject ? "active" : ""}`}
                      >
                        <button
                          type="button"
                          className="project-chevron-btn"
                          onClick={() => toggleProjectCollapse(project.id)}
                          aria-label={isCollapsed ? "펼치기" : "접기"}
                        >
                          {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                        </button>

                        <button
                          type="button"
                          className="project-select-btn"
                          onClick={() => onSelectProject(project.id)}
                          title={project.name}
                        >
                          {hasCodeLink ? <FolderGit2 size={15} /> : <Folder size={15} />}
                          <span className="project-name">{project.name}</span>
                        </button>

                        <div className="project-row-actions">
                          <button
                            type="button"
                            className="project-action-icon"
                            onClick={(e) => {
                              e.stopPropagation();
                              onNewChat(project.id);
                            }}
                            title={`'${project.name}'에서 새 대화 시작`}
                            aria-label={`${project.name} 새 대화`}
                          >
                            <Plus size={14} />
                          </button>
                          <button
                            type="button"
                            className="project-action-icon"
                            onClick={(e) => {
                              e.stopPropagation();
                              onEditProject(project);
                            }}
                            title="프로젝트 설정"
                            aria-label={`${project.name} 설정`}
                          >
                            <SlidersHorizontal size={13} />
                          </button>
                        </div>
                      </div>

                      {!isCollapsed && displayedThreads.length > 0 && (
                        <ul className="project-thread-list">
                          {displayedThreads.map((t) => (
                            <li key={t.id}>
                              <div
                                className={`thread-row nested ${t.id === activeThreadId ? "active" : ""}`}
                              >
                                <button
                                  type="button"
                                  className="thread-select-btn"
                                  onClick={() => onSelectThread(t.id)}
                                >
                                  <span className="thread-title">{t.title}</span>
                                </button>
                                <button
                                  type="button"
                                  className="thread-delete-btn"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onDeleteThread(t.id);
                                  }}
                                  title="대화 삭제"
                                  aria-label="대화 삭제"
                                >
                                  <Trash2 size={13} />
                                </button>
                              </div>
                            </li>
                          ))}
                          {!showAll && projectThreads.length > 4 && (
                            <li>
                              <button
                                type="button"
                                className="show-more-btn"
                                onClick={() =>
                                  setExpandedLimits((prev) => ({ ...prev, [project.id]: true }))
                                }
                              >
                                더 보기 ({projectThreads.length - 4})
                              </button>
                            </li>
                          )}
                        </ul>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Standalone Recent Chats Section */}
          <div className="sidebar-section">
            <div className="sidebar-section-header">
              <span className="section-label-with-icon">
                <History size={12} />
                최근 대화
              </span>
            </div>

            {standaloneThreads.length === 0 ? (
              <div className="sidebar-empty-compact">
                {q ? "검색 결과가 없습니다." : "아직 시작한 대화가 없습니다."}
              </div>
            ) : (
              <ul className="standalone-thread-list">
                {standaloneThreads.map((t) => (
                  <li key={t.id}>
                    <div className={`thread-row ${t.id === activeThreadId ? "active" : ""}`}>
                      <button
                        type="button"
                        className="thread-select-btn"
                        onClick={() => onSelectThread(t.id)}
                      >
                        <MessageSquare size={14} />
                        <span className="thread-title">{t.title}</span>
                      </button>
                      <button
                        type="button"
                        className="thread-delete-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteThread(t.id);
                        }}
                        title="대화 삭제"
                        aria-label="대화 삭제"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        <div className="sidebar-footer">
          <div className="profile-card static">
            <div className="profile-avatar">
              {employee.name.slice(0, 2)}
            </div>
            <div className="profile-info">
              <div className="profile-name">{employee.name}</div>
              <div className="profile-sub">
                {[employee.team, employee.employee_no].filter(Boolean).join(" · ")}
              </div>
              {usageText && <div className="profile-sub" title={`이번 달 ${usageText}`}>{usageText}</div>}
              <div className="profile-links">
                {/* 한도가 없으면 신청할 것도 없다 */}
                {usage?.limit_usd != null && (
                  <button type="button" className="text-link-btn" onClick={onRequestBudget}>
                    한도 신청
                  </button>
                )}
                <button type="button" className="text-link-btn" onClick={onRequestException}>
                  보안 예외 신청
                </button>
              </div>
            </div>
          </div>

          <button
            type="button"
            className="icon-btn"
            onClick={() => void logout()}
            title="로그아웃"
            aria-label="로그아웃"
          >
            <LogOut size={16} />
          </button>

          <button
            type="button"
            className="icon-btn theme-btn"
            onClick={onToggleTheme}
            title={theme === "dark" ? "라이트 모드" : "다크 모드"}
            aria-label="테마 전환"
          >
            {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
          </button>
        </div>
      </aside>
    </>
  );
}
