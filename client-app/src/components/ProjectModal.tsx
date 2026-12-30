import {
  ChevronDown,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Github,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { canUseNativeDirectoryPicker, pickLocalWorkspace } from "../lib/workspace";
import type {
  GitHubConnection,
  LocalWorkspaceState,
  PersonaMode,
  PrismReference,
  Project,
} from "../types";

interface ProjectModalProps {
  open: boolean;
  persona: PersonaMode;
  project: Project | null; // null = create mode
  localWorkspace: LocalWorkspaceState | null;
  githubConn: GitHubConnection | null;
  onSave: (data: {
    id?: string;
    name: string;
    instructions: string;
    references: PrismReference[];
    pickedWorkspace?: LocalWorkspaceState | null;
    clearLocalFolder?: boolean;
  }) => void;
  onDelete?: (projectId: string) => void;
  onPickFallbackFolder?: () => void;
  onOpenGitHubForProject?: () => void;
  onClose: () => void;
}

export function ProjectModal({
  open,
  persona,
  project,
  localWorkspace,
  githubConn,
  onSave,
  onDelete,
  onPickFallbackFolder,
  onOpenGitHubForProject,
  onClose,
}: ProjectModalProps) {
  const [name, setName] = useState(project?.name || localWorkspace?.name || "");
  const [instructions, setInstructions] = useState(project?.instructions || "");
  const [showInstructions, setShowInstructions] = useState(Boolean(project?.instructions));
  const [pickedWorkspace, setPickedWorkspace] = useState<LocalWorkspaceState | null>(
    localWorkspace,
  );
  const [clearedLocal, setClearedLocal] = useState(false);
  const [sourceKind, setSourceKind] = useState<"local" | "github">("local");
  const [sourceMenuOpen, setSourceMenuOpen] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);
  const sourceMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!sourceMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (sourceMenuRef.current && !sourceMenuRef.current.contains(e.target as Node)) {
        setSourceMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [sourceMenuOpen]);

  if (!open) return null;

  const isEdit = Boolean(project);

  const handleChooseLocalFolder = async () => {
    setFolderError(null);
    if (!canUseNativeDirectoryPicker()) {
      onPickFallbackFolder?.();
      onClose();
      return;
    }
    try {
      const ws = await pickLocalWorkspace();
      if (!ws) return;
      setPickedWorkspace(ws);
      setClearedLocal(false);
      if (!name.trim()) {
        setName(ws.name);
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      setFolderError(err instanceof Error ? err.message : "폴더를 열지 못했습니다.");
    }
  };

  const handleAddSourceClick = () => {
    if (sourceKind === "github" && onOpenGitHubForProject) {
      onOpenGitHubForProject();
      return;
    }
    void handleChooseLocalFolder();
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const finalName = name.trim() || pickedWorkspace?.name || "";
    if (!finalName) return;
    onSave({
      id: project?.id,
      name: finalName,
      instructions: instructions.trim(),
      references: project?.references || [],
      pickedWorkspace: clearedLocal ? null : pickedWorkspace,
      clearLocalFolder: clearedLocal,
    });
    onClose();
  };

  const hasLocalFolder = Boolean(pickedWorkspace || (!clearedLocal && project?.localFolderName));
  const hasGitHub = Boolean(githubConn || project?.githubRepo);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-panel project-create-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="project-modal-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header project-clean-header">
          <h2 id="project-modal-title">{isEdit ? "프로젝트 설정" : "프로젝트 만들기"}</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="닫기">
            <X size={18} />
          </button>
        </div>

        <form className="modal-form" onSubmit={handleSubmit}>
          <div className="field-group">
            <span className="field-label">프로젝트 이름</span>
            <div className="project-name-input-box">
              <span className="project-name-icon" aria-hidden="true">
                <Folder size={16} />
              </span>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={persona === "developer" ? "my-service" : "새 프로젝트 이름"}
                autoFocus
                required={!pickedWorkspace}
              />
            </div>
          </div>

          <div className="field-group">
            <span className="field-label">소스 폴더</span>
            <div className="source-folder-dropzone">
              {(hasLocalFolder || hasGitHub) && (
                <div className="source-folder-attached-list">
                  {hasLocalFolder && (
                    <div className="source-folder-row">
                      <FolderOpen size={15} />
                      <div className="source-folder-row-info">
                        <strong>{pickedWorkspace?.name || project?.localFolderName}</strong>
                        <span>
                          {pickedWorkspace
                            ? `${pickedWorkspace.branch ? `${pickedWorkspace.branch} · ` : ""}${pickedWorkspace.files.length}개 파일`
                            : "이 컴퓨터 폴더"}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="icon-btn"
                        onClick={() => {
                          setPickedWorkspace(null);
                          setClearedLocal(true);
                        }}
                        title="폴더 제거"
                        aria-label="폴더 제거"
                      >
                        <X size={14} />
                      </button>
                    </div>
                  )}

                  {hasGitHub && (
                    <div className="source-folder-row">
                      <Github size={15} />
                      <div className="source-folder-row-info">
                        <strong>
                          {githubConn
                            ? `${githubConn.owner}/${githubConn.repo}`
                            : `${project?.githubRepo?.owner}/${project?.githubRepo?.repo}`}
                        </strong>
                        <span>
                          <GitBranch size={11} />{" "}
                          {githubConn?.branch || project?.githubRepo?.branch}
                          {githubConn ? ` · ${githubConn.files.length}개 파일` : ""}
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div className="source-folder-picker-center">
                <div className="source-origin-wrap" ref={sourceMenuRef}>
                  <button
                    type="button"
                    className="source-origin-trigger"
                    onClick={() => setSourceMenuOpen((v) => !v)}
                  >
                    <strong>{sourceKind === "local" ? "이 컴퓨터" : "GitHub"}</strong>
                    <span>에 폴더 추가</span>
                    <ChevronDown size={14} />
                  </button>

                  {sourceMenuOpen && (
                    <div className="source-origin-menu" role="menu">
                      <button
                        type="button"
                        role="menuitem"
                        className={sourceKind === "local" ? "active" : ""}
                        onClick={() => {
                          setSourceKind("local");
                          setSourceMenuOpen(false);
                        }}
                      >
                        <FolderOpen size={14} />
                        <span>이 컴퓨터에서 폴더 선택</span>
                      </button>
                      {persona === "developer" && onOpenGitHubForProject && (
                        <button
                          type="button"
                          role="menuitem"
                          className={sourceKind === "github" ? "active" : ""}
                          onClick={() => {
                            setSourceKind("github");
                            setSourceMenuOpen(false);
                          }}
                        >
                          <Github size={14} />
                          <span>GitHub 저장소에서 추가</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  className="source-add-pill"
                  onClick={handleAddSourceClick}
                >
                  {sourceKind === "github" ? <Github size={14} /> : <FolderPlus size={14} />}
                  <span>추가</span>
                </button>
              </div>
            </div>
            {folderError && <small className="ref-error">{folderError}</small>}
          </div>

          {showInstructions ? (
            <label className="field-group">
              <span className="field-label">프로젝트 지침 (선택)</span>
              <textarea
                className="modal-textarea"
                rows={3}
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
                placeholder="이 프로젝트의 모든 대화에 공통으로 적용할 규칙이나 지침을 적어 주세요."
              />
            </label>
          ) : (
            isEdit && (
              <div>
                <button
                  type="button"
                  className="text-link-btn"
                  onClick={() => setShowInstructions(true)}
                >
                  + 프로젝트 지침 추가 (선택)
                </button>
              </div>
            )
          )}

          <div className="modal-actions project-modal-footer project-clean-footer">
            {isEdit && project && onDelete ? (
              <button
                type="button"
                className="btn-ghost danger-text"
                onClick={() => {
                  onDelete(project.id);
                  onClose();
                }}
              >
                <Trash2 size={14} />
                프로젝트 삭제
              </button>
            ) : (
              <span />
            )}
            <button
              type="submit"
              className="project-submit-pill"
              disabled={!name.trim() && !pickedWorkspace}
            >
              {isEdit ? "저장하기" : "프로젝트 만들기"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
