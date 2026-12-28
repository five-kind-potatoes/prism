import {
  FileText,
  FileUp,
  FolderGit2,
  FolderOpen,
  GitBranch,
  Github,
  Trash2,
  X,
} from "lucide-react";
import { useRef, useState } from "react";
import { readUploadedFileAsReference } from "../lib/workspace";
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
  }) => void;
  onDelete?: (projectId: string) => void;
  onPickFolderForProject?: () => void;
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
  onPickFolderForProject,
  onOpenGitHubForProject,
  onClose,
}: ProjectModalProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(project?.name || "");
  const [instructions, setInstructions] = useState(project?.instructions || "");
  const [references, setReferences] = useState<PrismReference[]>(project?.references || []);

  if (!open) return null;

  const isEdit = Boolean(project);

  const handleUpload = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    for (const file of Array.from(files)) {
      try {
        const ref = await readUploadedFileAsReference(file);
        setReferences((prev) => [...prev.filter((r) => r.id !== ref.id), ref]);
      } catch {
        // ignore unreadable
      }
    }
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    onSave({
      id: project?.id,
      name: name.trim(),
      instructions: instructions.trim(),
      references,
    });
    onClose();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="project-modal-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div>
            <h2 id="project-modal-title" className="modal-title-with-icon">
              <FolderGit2 size={18} />
              <span>{isEdit ? "프로젝트 설정" : "새 프로젝트 만들기"}</span>
            </h2>
            <p>
              이 프로젝트의 모든 대화에서 공통 지침, 참고 문서{persona === "developer" ? ", 코드 저장소" : ""}를 함께 공유합니다.
            </p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="닫기">
            <X size={18} />
          </button>
        </div>

        <form className="modal-form" onSubmit={handleSubmit}>
          <label className="field-group">
            <span className="field-label">프로젝트 이름</span>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={persona === "developer" ? "예: prism, ai-board-assistant" : "예: 나만무, 사내 HR 규정"}
              autoFocus
              required
            />
          </label>

          <label className="field-group">
            <span className="field-label">프로젝트 지침 (선택)</span>
            <textarea
              className="modal-textarea"
              rows={3}
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder={
                persona === "developer"
                  ? "예: Go 백엔드와 React 프론트엔드 컨벤션을 따르고, 변경 시 테스트 코드를 함께 제안해 줘."
                  : "예: 답변은 항상 핵심 요약 3줄로 시작하고, 사내 공지 톤앤매너를 유지해 줘."
              }
            />
          </label>

          {persona === "developer" && isEdit && (
            <div className="field-group">
              <span className="field-label">코드 저장소 연결</span>
              <div className="project-repo-links">
                <button
                  type="button"
                  className={`btn-secondary ${localWorkspace || project?.localFolderName ? "connected-btn" : ""}`}
                  onClick={onPickFolderForProject}
                >
                  <FolderOpen size={14} />
                  <span>
                    {localWorkspace
                      ? `${localWorkspace.name}${localWorkspace.branch ? ` (${localWorkspace.branch})` : ""}`
                      : project?.localFolderName
                        ? `${project.localFolderName} (다시 열기)`
                        : "로컬 폴더 연결"}
                  </span>
                </button>
                <button
                  type="button"
                  className={`btn-secondary ${githubConn || project?.githubRepo ? "connected-btn" : ""}`}
                  onClick={onOpenGitHubForProject}
                >
                  <Github size={14} />
                  <span>
                    {githubConn
                      ? `${githubConn.owner}/${githubConn.repo}`
                      : project?.githubRepo
                        ? `${project.githubRepo.owner}/${project.githubRepo.repo}`
                        : "GitHub 저장소 연결"}
                  </span>
                  {(githubConn?.branch || project?.githubRepo?.branch) && (
                    <small className="branch-inline">
                      <GitBranch size={11} />
                      {githubConn?.branch || project?.githubRepo?.branch}
                    </small>
                  )}
                </button>
              </div>
            </div>
          )}

          <div className="field-group">
            <div className="field-label-row">
              <span className="field-label">프로젝트 공통 참고 파일 ({references.length})</span>
              <button
                type="button"
                className="text-link-btn"
                onClick={() => fileInputRef.current?.click()}
              >
                <FileUp size={12} style={{ verticalAlign: "-2px", marginRight: 4 }} />
                파일 추가
              </button>
            </div>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              onChange={(e) => void handleUpload(e.target.files)}
            />
            {references.length > 0 ? (
              <div className="alias-chip-list">
                {references.map((r) => (
                  <span key={r.id} className="ref-chip">
                    <FileText size={12} />
                    <span>{r.id}</span>
                    <button
                      type="button"
                      onClick={() =>
                        setReferences((prev) => prev.filter((item) => item.id !== r.id))
                      }
                    >
                      <X size={12} />
                    </button>
                  </span>
                ))}
              </div>
            ) : (
              <small className="field-help">
                스펙 문서, 규정집, 핵심 설정 파일을 올려 두면 이 프로젝트의 모든 대화에 자동 반영됩니다.
              </small>
            )}
          </div>

          <div className="modal-actions project-modal-footer">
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
            <div className="modal-actions-right">
              <button type="button" className="btn-ghost" onClick={onClose}>
                취소
              </button>
              <button type="submit" className="btn-primary" disabled={!name.trim()}>
                {isEdit ? "저장하기" : "프로젝트 만들기"}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
