import {
  ArrowUp,
  Check,
  ChevronDown,
  FileCode2,
  FileText,
  FileUp,
  FolderOpen,
  GitBranch,
  Github,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Square,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { readUploadedFileAsReference, sanitizeRefLabel } from "../lib/workspace";
import type {
  AliasLoadStatus,
  GitHubAuthStatus,
  GitHubConnection,
  LocalWorkspaceState,
  PersonaMode,
  PrismReference,
  WorkspaceFileEntry,
} from "../types";
import { aliasLabel } from "../lib/brand";

interface ComposerProps {
  value: string;
  persona: PersonaMode;
  selectedAlias: string;
  aliases: string[];
  aliasStatus: AliasLoadStatus;
  references: PrismReference[];
  projectRefCount: number;
  localWorkspace: LocalWorkspaceState | null;
  githubAuth: GitHubAuthStatus;
  githubConn: GitHubConnection | null;
  loadingFilePath: string | null;
  streaming: boolean;
  mcpEnabled: boolean;
  mcpToolCount: number;
  onToggleMcp: () => void;
  onChange: (value: string) => void;
  onSelectAlias: (alias: string) => void;
  onRefreshAliases: () => void;
  onAddReference: (ref: PrismReference) => void;
  onRemoveReference: (id: string) => void;
  onToggleWorkspaceFile: (entry: WorkspaceFileEntry) => void;
  onPickFolder: () => void;
  onOpenGitHub: () => void;
  onSubmit: () => void;
  onStop: () => void;
}

export function Composer({
  value,
  persona,
  selectedAlias,
  aliases,
  aliasStatus,
  references,
  projectRefCount,
  localWorkspace,
  githubAuth,
  githubConn,
  loadingFilePath,
  streaming,
  mcpEnabled,
  mcpToolCount,
  onToggleMcp,
  onChange,
  onSelectAlias,
  onRefreshAliases,
  onAddReference,
  onRemoveReference,
  onToggleWorkspaceFile,
  onPickFolder,
  onOpenGitHub,
  onSubmit,
  onStop,
}: ComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const aliasMenuRef = useRef<HTMLDivElement>(null);

  const [popoverMode, setPopoverMode] = useState<"closed" | "files" | "manual">("closed");
  const [aliasMenuOpen, setAliasMenuOpen] = useState(false);
  const [fileSourceTab, setFileSourceTab] = useState<"local" | "github">("local");
  const [fileFilter, setFileFilter] = useState("");
  const [refId, setRefId] = useState("spec-doc");
  const [refVersion, setRefVersion] = useState("v1");
  const [refText, setRefText] = useState("");
  const [uploadError, setUploadError] = useState<string | null>(null);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [value]);

  useEffect(() => {
    if (!aliasMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (aliasMenuRef.current && !aliasMenuRef.current.contains(e.target as Node)) {
        setAliasMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, [aliasMenuOpen]);

  const hasProjectFiles = Boolean(localWorkspace || githubConn);
  const activeSource: "local" | "github" =
    fileSourceTab === "github" && githubConn
      ? "github"
      : fileSourceTab === "local" && localWorkspace
        ? "local"
        : localWorkspace
          ? "local"
          : "github";

  const attachedKeySet = useMemo(() => {
    const set = new Set<string>();
    for (const ref of references) {
      if (ref.source && ref.path) set.add(`${ref.source}:${ref.path}`);
    }
    return set;
  }, [references]);

  const filteredProjectFiles = useMemo(() => {
    const list =
      activeSource === "local" ? localWorkspace?.files ?? [] : githubConn?.files ?? [];
    const q = fileFilter.trim().toLowerCase();
    const matched = q ? list.filter((f) => f.path.toLowerCase().includes(q)) : list;
    return matched.slice(0, 80);
  }, [activeSource, localWorkspace, githubConn, fileFilter]);

  const hasModels = aliases.length > 0 && Boolean(selectedAlias);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (!streaming && hasModels && value.trim()) {
        onSubmit();
      }
    }
  };

  const handleUploadFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploadError(null);
    for (const file of Array.from(files)) {
      try {
        const ref = await readUploadedFileAsReference(file);
        onAddReference(ref);
      } catch (err) {
        setUploadError(err instanceof Error ? err.message : `파일을 읽지 못했습니다: ${file.name}`);
      }
    }
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleAddManualRef = (e: React.FormEvent) => {
    e.preventDefault();
    if (!refId.trim() || !refText.trim()) return;
    onAddReference({
      id: sanitizeRefLabel(refId, "reference"),
      version: sanitizeRefLabel(refVersion, "v1"),
      text: refText.trim(),
      source: "manual",
      lines: refText.trim().split(/\r?\n/).length,
    });
    setPopoverMode("closed");
    setRefId(`doc-${references.length + 2}`);
    setRefText("");
  };

  const openRefPopover = () => {
    if (popoverMode !== "closed") {
      setPopoverMode("closed");
      return;
    }
    setPopoverMode(persona === "developer" && hasProjectFiles ? "files" : "manual");
  };

  return (
    <div className="composer-dock">
      <div className="composer-container">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          accept=".txt,.md,.markdown,.json,.yaml,.yml,.toml,.xml,.csv,.sql,.go,.py,.ts,.tsx,.js,.jsx,.java,.kt,.rs,.c,.cpp,.h,.cs,.rb,.php,.html,.css,.scss,.sh,.bash,.env.example,.dockerfile,Dockerfile,Makefile"
          onChange={(e) => void handleUploadFiles(e.target.files)}
        />

        {popoverMode !== "closed" && (
          <div className="ref-popover ref-popover-wide">
            <div className="ref-popover-header">
              <strong>참고 자료 선택 및 첨부</strong>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setPopoverMode("closed")}
                aria-label="닫기"
              >
                <X size={15} />
              </button>
            </div>

            {persona === "developer" && hasProjectFiles && (
              <div className="popover-tabs">
                <button
                  type="button"
                  className={popoverMode === "files" ? "active" : ""}
                  onClick={() => setPopoverMode("files")}
                >
                  프로젝트 파일 선택
                </button>
                <button
                  type="button"
                  className={popoverMode === "manual" ? "active" : ""}
                  onClick={() => setPopoverMode("manual")}
                >
                  파일 업로드 · 직접 입력
                </button>
              </div>
            )}

            {popoverMode === "files" && hasProjectFiles ? (
              <div className="inline-file-picker">
                <div className="inline-file-controls">
                  {localWorkspace && githubConn && (
                    <div className="ws-source-switch compact">
                      <button
                        type="button"
                        className={activeSource === "local" ? "active" : ""}
                        onClick={() => setFileSourceTab("local")}
                      >
                        로컬 ({localWorkspace.name})
                      </button>
                      <button
                        type="button"
                        className={activeSource === "github" ? "active" : ""}
                        onClick={() => setFileSourceTab("github")}
                      >
                        GitHub ({githubConn.repo})
                      </button>
                    </div>
                  )}

                  <div className="inline-file-search-row">
                    <div className="sidebar-search flex-1">
                      <Search size={13} />
                      <input
                        type="text"
                        value={fileFilter}
                        onChange={(e) => setFileFilter(e.target.value)}
                        placeholder="파일 경로 검색..."
                        autoFocus
                      />
                    </div>
                    {activeSource === "local" ? (
                      <button type="button" className="btn-secondary compact-btn" onClick={onPickFolder}>
                        폴더 변경
                      </button>
                    ) : (
                      <button type="button" className="btn-secondary compact-btn" onClick={onOpenGitHub}>
                        저장소 변경
                      </button>
                    )}
                  </div>
                </div>

                <ul className="inline-file-list">
                  {filteredProjectFiles.length === 0 ? (
                    <li className="inline-file-empty">일치하는 파일이 없습니다.</li>
                  ) : (
                    filteredProjectFiles.map((file) => {
                      const key = `${file.source}:${file.path}`;
                      const attached = attachedKeySet.has(key);
                      const loading = loadingFilePath === key;
                      return (
                        <li key={file.path}>
                          <button
                            type="button"
                            className={`ws-file-btn ${attached ? "attached" : ""}`}
                            onClick={() => onToggleWorkspaceFile(file)}
                          >
                            {loading ? (
                              <Loader2 size={13} className="spin" />
                            ) : attached ? (
                              <Check size={13} />
                            ) : (
                              <FileCode2 size={13} />
                            )}
                            <span className="ws-file-path">{file.path}</span>
                          </button>
                        </li>
                      );
                    })
                  )}
                </ul>
              </div>
            ) : (
              <>
                <button
                  type="button"
                  className="ref-source-btn"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <FileUp size={14} />
                  <span>PC에서 파일 직접 선택 (코드·문서)</span>
                </button>

                {uploadError && <p className="ref-error">{uploadError}</p>}

                <form className="ref-manual-form" onSubmit={handleAddManualRef}>
                  <div className="ref-divider">또는 텍스트 참고 자료 직접 입력</div>
                  <div className="ref-grid">
                    <label>
                      <span>자료 ID</span>
                      <input
                        type="text"
                        value={refId}
                        onChange={(e) => setRefId(e.target.value)}
                        placeholder="예: api-spec, leave-policy"
                        required
                      />
                    </label>
                    <label>
                      <span>버전</span>
                      <input
                        type="text"
                        value={refVersion}
                        onChange={(e) => setRefVersion(e.target.value)}
                        placeholder="예: 2026-01"
                      />
                    </label>
                  </div>
                  <label className="ref-text-field">
                    <span>본문 내용</span>
                    <textarea
                      rows={3}
                      value={refText}
                      onChange={(e) => setRefText(e.target.value)}
                      placeholder="스펙 문서, 에러 로그, 사내 규정 등 답변의 근거로 쓸 내용을 붙여넣으세요."
                      required
                    />
                  </label>
                  <div className="ref-popover-actions">
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => setPopoverMode("closed")}
                    >
                      닫기
                    </button>
                    <button type="submit" className="btn-primary">
                      <Plus size={14} />
                      참고 자료 추가
                    </button>
                  </div>
                </form>
              </>
            )}
          </div>
        )}

        <div className="composer-box">
          {references.length > 0 && (
            <div className="attached-refs">
              {references.map((r) => (
                <span key={r.id} className={`ref-chip source-${r.source || "manual"}`}>
                  {r.source === "github" ? (
                    <Github size={12} />
                  ) : r.source === "local" ? (
                    <FileCode2 size={12} />
                  ) : (
                    <FileText size={12} />
                  )}
                  <span className="ref-chip-name" title={r.path || r.id}>
                    {r.id}
                    {r.lines ? <small> · {r.lines}L</small> : r.version ? <small> · {r.version}</small> : null}
                  </span>
                  <button
                    type="button"
                    onClick={() => onRemoveReference(r.id)}
                    aria-label={`${r.id} 제거`}
                  >
                    <X size={12} />
                  </button>
                </span>
              ))}
            </div>
          )}

          <textarea
            ref={textareaRef}
            rows={1}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={
              persona === "developer"
                ? "코드 리뷰, 버그 수정, 기능 구현을 요청하세요..."
                : "업무에 대해 물어보세요... (Shift+Enter 줄바꿈)"
            }
          />

          <div className="composer-toolbar">
            <div className="composer-left-tools">
              {persona === "developer" && (
                <>
                  <button
                    type="button"
                    className={`tool-pill ${localWorkspace ? "connected" : ""}`}
                    onClick={() => {
                      if (localWorkspace) {
                        setFileSourceTab("local");
                        setPopoverMode((m) => (m === "files" && activeSource === "local" ? "closed" : "files"));
                      } else {
                        onPickFolder();
                      }
                    }}
                    title={
                      localWorkspace
                        ? `선택된 폴더: ${localWorkspace.name} · 클릭하여 파일 선택`
                        : "로컬 프로젝트 폴더 선택"
                    }
                  >
                    <FolderOpen size={13} />
                    <span>{localWorkspace ? localWorkspace.name : "폴더 선택"}</span>
                  </button>

                  <button
                    type="button"
                    className={`tool-pill ${githubConn || githubAuth.connected ? "connected" : ""}`}
                    onClick={onOpenGitHub}
                    title={
                      githubConn
                        ? `연결된 저장소: ${githubConn.owner}/${githubConn.repo} (${githubConn.branch})`
                        : githubAuth.connected && githubAuth.user
                          ? `GitHub 계정 자동 연동됨 (@${githubAuth.user.login}) · 클릭하여 저장소 선택`
                          : "GitHub 저장소 연결"
                    }
                  >
                    <Github size={13} />
                    <span>
                      {githubConn
                        ? githubConn.repo
                        : githubAuth.connected && githubAuth.user
                          ? `@${githubAuth.user.login}`
                          : "GitHub"}
                    </span>
                    {(githubConn?.branch || localWorkspace?.branch) && (
                      <em className="tool-pill-meta">
                        <GitBranch size={10} />
                        {githubConn?.branch || localWorkspace?.branch}
                      </em>
                    )}
                  </button>
                </>
              )}

              <button
                type="button"
                className={`tool-pill ${popoverMode !== "closed" || references.length > 0 ? "active" : ""}`}
                onClick={openRefPopover}
                title="코드·문서 참고 자료 선택 및 첨부"
              >
                <FileText size={13} />
                <span>
                  참고 자료
                  {references.length + projectRefCount > 0
                    ? ` (${references.length + projectRefCount})`
                    : ""}
                </span>
              </button>

              <button
                type="button"
                className={`tool-pill ${mcpEnabled ? "active" : ""}`}
                onClick={onToggleMcp}
                title={
                  mcpEnabled
                    ? `Prism MCP 도구 사용 켜짐 (허용 도구 ${mcpToolCount}개 · 클릭하여 끄기)`
                    : "Prism MCP 도구 사용 꺼짐 (클릭하여 켜기)"
                }
              >
                <Wrench size={13} />
                <span>MCP 도구{mcpToolCount > 0 ? ` (${mcpToolCount})` : ""}</span>
              </button>
            </div>

            <div className="composer-right-tools">
              <div className="composer-alias-wrap" ref={aliasMenuRef}>
                {aliasMenuOpen && (
                  <div className="alias-menu" role="listbox" aria-label="모델 별칭 선택">
                    <div className="alias-menu-header">모델 선택</div>
                    {aliasStatus === "loading" ? (
                      <div className="alias-menu-empty">
                        <span>모델 목록을 확인하고 있습니다...</span>
                      </div>
                    ) : aliases.length === 0 ? (
                      <div className="alias-menu-empty">
                        <strong>제공되는 모델이 없습니다</strong>
                        <span>
                          {aliasStatus === "unreachable"
                            ? "사내 AI 서버에 연결되지 않았거나 모델 목록을 불러오지 못했습니다."
                            : "관리자가 사용 가능한 모델 별칭을 등록하면 이곳에 표시됩니다."}
                        </span>
                        <button
                          type="button"
                          className="alias-refresh-btn"
                          onClick={onRefreshAliases}
                        >
                          <RefreshCw size={12} />
                          <span>다시 확인</span>
                        </button>
                      </div>
                    ) : (
                      aliases.map((item) => (
                        <button
                          key={item}
                          type="button"
                          role="option"
                          aria-selected={item === selectedAlias}
                          className={`alias-menu-item ${item === selectedAlias ? "active" : ""}`}
                          onClick={() => {
                            onSelectAlias(item);
                            setAliasMenuOpen(false);
                          }}
                        >
                          <span>{aliasLabel(item)}</span>
                          {item === selectedAlias && <Check size={14} />}
                        </button>
                      ))
                    )}
                  </div>
                )}
                <button
                  type="button"
                  className={`alias-trigger ${aliasMenuOpen ? "open" : ""} ${!hasModels && aliasStatus !== "loading" ? "empty" : ""}`}
                  onClick={() => {
                    const next = !aliasMenuOpen;
                    setAliasMenuOpen(next);
                    if (next) onRefreshAliases();
                  }}
                  title={hasModels ? "사용할 모델 별칭 선택" : "제공되는 모델이 없습니다"}
                >
                  <span>
                    {aliasStatus === "loading"
                      ? "모델 확인 중..."
                      : hasModels
                        ? aliasLabel(selectedAlias)
                        : "제공되는 모델이 없습니다"}
                  </span>
                  <ChevronDown size={13} />
                </button>
              </div>

              {streaming ? (
                <button
                  type="button"
                  className="stop-btn"
                  onClick={onStop}
                  aria-label="답변 중지"
                >
                  <Square size={12} fill="currentColor" />
                  <span>중지</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="send-btn"
                  disabled={!value.trim() || !hasModels}
                  onClick={onSubmit}
                  title={hasModels ? "메시지 보내기" : "제공되는 모델이 없어 메시지를 보낼 수 없습니다"}
                  aria-label="메시지 보내기"
                >
                  <ArrowUp size={16} />
                </button>
              )}
            </div>
          </div>
        </div>

        <p className="composer-disclaimer">
          AI의 답변은 틀릴 수 있습니다. 개인정보와 기밀 문서는 입력하기 전에 확인해 주세요.
        </p>
      </div>
    </div>
  );
}
