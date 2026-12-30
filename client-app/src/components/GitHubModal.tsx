import {
  CheckCircle2,
  GitBranch,
  Github,
  Loader2,
  Lock,
  LogIn,
  LogOut,
  RefreshCw,
  Search,
  Unplug,
  X,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  connectGitHubRepo,
  getGitHubAuthStatus,
  listGitHubRepos,
  logoutGitHubOAuth,
  openGitHubOAuthPopup,
} from "../lib/github";
import { parseGitHubRemote } from "../lib/workspace";
import type {
  GitHubAuthStatus,
  GitHubConnection,
  GitHubRepoSummary,
  LocalWorkspaceState,
} from "../types";

interface GitHubModalProps {
  open: boolean;
  authStatus: GitHubAuthStatus;
  connection: GitHubConnection | null;
  localWorkspace: LocalWorkspaceState | null;
  onAuthChanged: (status: GitHubAuthStatus) => void;
  onConnected: (conn: GitHubConnection) => void;
  onDisconnect: () => void;
  onClose: () => void;
}

export function GitHubModal({
  open,
  authStatus,
  connection,
  localWorkspace,
  onAuthChanged,
  onConnected,
  onDisconnect,
  onClose,
}: GitHubModalProps) {
  const detectedFromLocal = localWorkspace?.remoteUrl
    ? parseGitHubRemote(localWorkspace.remoteUrl)
    : null;

  const [status, setStatus] = useState<GitHubAuthStatus>(authStatus);
  const [repos, setRepos] = useState<GitHubRepoSummary[]>([]);
  const [loadingRepos, setLoadingRepos] = useState(false);
  const [repoFilter, setRepoFilter] = useState("");
  const [connectingSlug, setConnectingSlug] = useState<string | null>(null);

  const [showManual, setShowManual] = useState(!authStatus.connected);
  const [repoInput, setRepoInput] = useState(
    connection
      ? `${connection.owner}/${connection.repo}`
      : detectedFromLocal
        ? `${detectedFromLocal.owner}/${detectedFromLocal.repo}`
        : "",
  );
  const [branch, setBranch] = useState(
    connection?.branch || localWorkspace?.branch || "",
  );
  const [token, setToken] = useState(connection?.token || "");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshAuthAndRepos = useCallback(async () => {
    setLoadingRepos(true);
    setError(null);
    try {
      const nextStatus = await getGitHubAuthStatus();
      setStatus(nextStatus);
      onAuthChanged(nextStatus);
      if (nextStatus.connected) {
        const list = await listGitHubRepos();
        setRepos(list);
      } else {
        setRepos([]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "GitHub 정보를 불러오지 못했습니다.");
    } finally {
      setLoadingRepos(false);
    }
  }, [onAuthChanged]);

  useEffect(() => {
    if (!open) return;
    void refreshAuthAndRepos();
  }, [open, refreshAuthAndRepos]);

  const filteredRepos = useMemo(() => {
    const q = repoFilter.trim().toLowerCase();
    if (!q) return repos;
    return repos.filter(
      (r) =>
        r.fullName.toLowerCase().includes(q) ||
        r.description.toLowerCase().includes(q),
    );
  }, [repos, repoFilter]);

  if (!open) return null;

  const handleOAuthLogin = async () => {
    setError(null);
    const ok = await openGitHubOAuthPopup();
    if (ok) {
      await refreshAuthAndRepos();
      setShowManual(false);
    }
  };

  const handleOAuthLogout = async () => {
    await logoutGitHubOAuth();
    await refreshAuthAndRepos();
  };

  const handleQuickConnect = async (slug: string, defaultBranch?: string) => {
    setConnectingSlug(slug);
    setError(null);
    try {
      const conn = await connectGitHubRepo({
        repoInput: slug,
        branch: defaultBranch,
        authSource: status.source === "none" ? "public" : status.source,
      });
      onConnected(conn);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "GitHub 저장소 연결에 실패했습니다.");
    } finally {
      setConnectingSlug(null);
    }
  };

  const handleManualSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!repoInput.trim()) return;
    setLoading(true);
    setError(null);
    try {
      const conn = await connectGitHubRepo({
        repoInput,
        branch: branch.trim() || undefined,
        token: token.trim() || undefined,
        authSource: token.trim() ? "pat" : status.source === "none" ? "public" : status.source,
      });
      onConnected(conn);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "GitHub 저장소 연결에 실패했습니다.");
    } finally {
      setLoading(false);
    }
  };

  const sourceLabel =
    status.source === "oauth"
      ? "GitHub OAuth 로그인됨"
      : status.source === "gh"
        ? "로컬 gh CLI 자동 연동됨"
        : "계정 미연결";

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-panel modal-panel-wide"
        role="dialog"
        aria-modal="true"
        aria-labelledby="github-modal-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div>
            <h2 id="github-modal-title" className="modal-title-with-icon">
              <Github size={18} />
              <span>GitHub 저장소 연결</span>
            </h2>
            <p>
              GitHub 계정(OAuth 또는 로컬 gh CLI)으로 비공개·조직 저장소 파일까지 바로 불러옵니다.
            </p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="닫기">
            <X size={18} />
          </button>
        </div>

        <div className="modal-form">
          {/* Account Auth Card */}
          <div className={`gh-auth-card ${status.connected ? "connected" : ""}`}>
            {status.connected && status.user ? (
              <>
                {status.user.avatarUrl ? (
                  <img
                    src={status.user.avatarUrl}
                    alt={status.user.login}
                    className="gh-avatar"
                  />
                ) : (
                  <div className="gh-avatar-fallback">
                    <Github size={16} />
                  </div>
                )}
                <div className="gh-auth-info">
                  <strong>
                    {status.user.name} <small>@{status.user.login}</small>
                  </strong>
                  <span className="gh-source-tag">{sourceLabel}</span>
                </div>
                <div className="gh-auth-actions">
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => void refreshAuthAndRepos()}
                    disabled={loadingRepos}
                    title="저장소 목록 새로고침"
                  >
                    <RefreshCw size={14} className={loadingRepos ? "spin" : ""} />
                  </button>
                  {status.source === "oauth" && (
                    <button
                      type="button"
                      className="btn-ghost danger-text"
                      onClick={() => void handleOAuthLogout()}
                    >
                      <LogOut size={13} />
                      로그아웃
                    </button>
                  )}
                </div>
              </>
            ) : (
              <div className="gh-unauth-row">
                <div className="gh-auth-info">
                  <strong>GitHub 계정 자동 연동</strong>
                  <span>
                    {status.oauthConfigured
                      ? "GitHub OAuth로 로그인하면 내 저장소 목록에서 클릭 한 번으로 연결됩니다."
                      : "로컬 PC에서 `gh auth login`으로 로그인하거나 .env에 GITHUB_CLIENT_ID/SECRET을 넣으면 자동 연동됩니다."}
                  </span>
                </div>
                <div className="gh-auth-actions">
                  {status.oauthConfigured && (
                    <button
                      type="button"
                      className="btn-primary"
                      onClick={() => void handleOAuthLogin()}
                    >
                      <LogIn size={14} />
                      GitHub으로 로그인
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => void refreshAuthAndRepos()}
                    disabled={loadingRepos}
                  >
                    <RefreshCw size={13} className={loadingRepos ? "spin" : ""} />
                    다시 감지
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Active connected repo banner */}
          {connection && (
            <div className="gh-connected-banner">
              <CheckCircle2 size={15} />
              <div className="gh-connected-info">
                <strong>
                  {connection.owner}/{connection.repo}
                </strong>
                <span>
                  <GitBranch size={11} /> {connection.branch} · {connection.files.length}개 파일
                </span>
              </div>
              <button
                type="button"
                className="btn-ghost danger-text"
                onClick={() => {
                  onDisconnect();
                  onClose();
                }}
              >
                <Unplug size={13} />
                연결 해제
              </button>
            </div>
          )}

          {/* Detected local git remote shortcut */}
          {detectedFromLocal &&
            (!connection ||
              `${connection.owner}/${connection.repo}` !==
                `${detectedFromLocal.owner}/${detectedFromLocal.repo}`) && (
              <div className="gh-detected-banner">
                <div>
                  <strong>로컬 폴더에서 GitHub 저장소 감지됨</strong>
                  <span>
                    {detectedFromLocal.owner}/{detectedFromLocal.repo}
                    {localWorkspace?.branch ? ` (${localWorkspace.branch})` : ""}
                  </span>
                </div>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={connectingSlug !== null}
                  onClick={() =>
                    void handleQuickConnect(
                      `${detectedFromLocal.owner}/${detectedFromLocal.repo}`,
                      localWorkspace?.branch,
                    )
                  }
                >
                  {connectingSlug === `${detectedFromLocal.owner}/${detectedFromLocal.repo}` ? (
                    <Loader2 size={13} className="spin" />
                  ) : (
                    <Github size={13} />
                  )}
                  바로 연결
                </button>
              </div>
            )}

          {/* Auto-loaded Repositories Picker */}
          {status.connected && (
            <div className="gh-repo-picker">
              <div className="gh-repo-picker-header">
                <span className="field-label">내 GitHub 저장소 ({repos.length})</span>
                <div className="gh-repo-search">
                  <Search size={13} />
                  <input
                    type="text"
                    value={repoFilter}
                    onChange={(e) => setRepoFilter(e.target.value)}
                    placeholder="저장소 검색..."
                  />
                </div>
              </div>

              {loadingRepos && repos.length === 0 ? (
                <div className="gh-repo-loading">
                  <Loader2 size={15} className="spin" />
                  <span>저장소 목록을 불러오는 중...</span>
                </div>
              ) : filteredRepos.length === 0 ? (
                <div className="gh-repo-empty">일치하는 저장소가 없습니다.</div>
              ) : (
                <ul className="gh-repo-list">
                  {filteredRepos.map((r) => {
                    const isCurrent =
                      connection?.owner === r.owner && connection?.repo === r.name;
                    const isConnecting = connectingSlug === r.fullName;
                    return (
                      <li key={r.fullName}>
                        <button
                          type="button"
                          className={`gh-repo-item ${isCurrent ? "current" : ""}`}
                          disabled={connectingSlug !== null}
                          onClick={() => void handleQuickConnect(r.fullName, r.defaultBranch)}
                        >
                          <div className="gh-repo-item-main">
                            <div className="gh-repo-name-row">
                              <strong>{r.fullName}</strong>
                              {r.isPrivate && (
                                <span className="gh-private-pill">
                                  <Lock size={10} /> Private
                                </span>
                              )}
                              <span className="gh-branch-mini">
                                <GitBranch size={10} /> {r.defaultBranch}
                              </span>
                            </div>
                            {r.description && <p>{r.description}</p>}
                          </div>
                          <span className="gh-repo-connect-label">
                            {isConnecting ? (
                              <Loader2 size={14} className="spin" />
                            ) : isCurrent ? (
                              "연결됨"
                            ) : (
                              "연결"
                            )}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}

          {/* Manual Repo / Branch / PAT fallback */}
          <div className="gh-manual-section">
            <button
              type="button"
              className="text-link-btn"
              onClick={() => setShowManual((v) => !v)}
            >
              {showManual
                ? "직접 입력(특정 브랜치 · 외부 저장소 · PAT) 접기"
                : "특정 브랜치 지정 또는 외부 저장소·PAT로 직접 연결하기"}
            </button>

            {showManual && (
              <form className="gh-manual-form" onSubmit={handleManualSubmit}>
                <label className="field-group">
                  <span className="field-label">저장소 (owner/repo 또는 URL)</span>
                  <input
                    type="text"
                    value={repoInput}
                    onChange={(e) => setRepoInput(e.target.value)}
                    placeholder="예: five-kind-potatoes/prism"
                    required
                  />
                </label>

                <div className="ref-grid">
                  <label className="field-group">
                    <span className="field-label">브랜치 (선택)</span>
                    <input
                      type="text"
                      value={branch}
                      onChange={(e) => setBranch(e.target.value)}
                      placeholder="기본 브랜치 자동 사용"
                    />
                  </label>

                  <label className="field-group">
                    <span className="field-label">수동 PAT (선택)</span>
                    <input
                      type="password"
                      value={token}
                      onChange={(e) => setToken(e.target.value)}
                      placeholder={status.connected ? "자동 인증 사용 중" : "ghp_..."}
                    />
                  </label>
                </div>

                <div className="modal-actions">
                  <button type="button" className="btn-ghost" onClick={onClose}>
                    닫기
                  </button>
                  <button
                    type="submit"
                    className="btn-primary"
                    disabled={loading || !repoInput.trim()}
                  >
                    {loading ? <Loader2 size={14} className="spin" /> : <Github size={14} />}
                    <span>{loading ? "불러오는 중..." : "저장소 연결"}</span>
                  </button>
                </div>
              </form>
            )}
          </div>

          {error && (
            <div className="test-badge err">
              <XCircle size={14} />
              <span>{error}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
