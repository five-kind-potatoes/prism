import { FolderGit2, FolderOpen, GitBranch, Github, SlidersHorizontal } from "lucide-react";
import { DEPARTMENT_CHATBOTS, type DepartmentChatbot } from "../lib/chatbots";
import type { GitHubConnection, LocalWorkspaceState, PersonaMode, Project } from "../types";
import { renderBotIcon } from "./ChatbotWidget";

interface WelcomeScreenProps {
  persona: PersonaMode;
  employeeName: string;
  /** 챗봇 창이 열려 있으면 자리가 좁아 카드를 보이지 않는다 */
  onSelectBot?: (bot: DepartmentChatbot) => void;
  activeProject: Project | null;
  localWorkspace: LocalWorkspaceState | null;
  githubConn: GitHubConnection | null;
  onEditProject: (project: Project) => void;
  onPickFolder: () => void;
}

export function WelcomeScreen({
  persona,
  employeeName,
  onSelectBot,
  activeProject,
  localWorkspace,
  githubConn,
  onEditProject,
  onPickFolder,
}: WelcomeScreenProps) {
  if (activeProject) {
    return (
      <section className="welcome-wrap" aria-labelledby="welcome-heading">
        <div className="welcome-hero">
          <div className="welcome-badge">
            <FolderGit2 size={15} />
            <span>{persona === "developer" ? "작업 폴더" : "프로젝트"}</span>
          </div>
          <h1 id="welcome-heading">{activeProject.name}</h1>
          <p className="welcome-sub">
            {activeProject.instructions
              ? activeProject.instructions
              : localWorkspace || githubConn
                ? "연결된 폴더의 파일 구조와 질문에 언급된 파일을 자동으로 참조하며 이 폴더 안에서 작업합니다."
                : "작업 폴더를 연결하면 폴더 안의 파일들을 자동으로 참조하며 대화할 수 있습니다."}
          </p>
          <div className="project-home-meta">
            {localWorkspace ? (
              <span className="project-meta-chip connected">
                <FolderOpen size={12} />
                {localWorkspace.name}
                {localWorkspace.branch ? ` (${localWorkspace.branch})` : ""} ·{" "}
                {localWorkspace.files.length}개 파일
              </span>
            ) : activeProject.localFolderName ? (
              <button
                type="button"
                className="project-settings-pill"
                onClick={onPickFolder}
              >
                <FolderOpen size={13} />
                <span>'{activeProject.localFolderName}' 폴더 다시 연결</span>
              </button>
            ) : null}

            {githubConn && (
              <span className="project-meta-chip connected">
                <Github size={12} />
                {githubConn.owner}/{githubConn.repo}
                <GitBranch size={11} />
                {githubConn.branch} · {githubConn.files.length}개 파일
              </span>
            )}

            <button
              type="button"
              className="project-settings-pill"
              onClick={() => onEditProject(activeProject)}
            >
              <SlidersHorizontal size={13} />
              <span>프로젝트 설정</span>
            </button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="welcome-wrap" aria-labelledby="welcome-heading">
      <div className="welcome-hero">
        <h1 id="welcome-heading">
          {persona === "developer"
            ? "어떤 개발 작업을 도와드릴까요?"
            : `${employeeName} 님, 무엇을 도와드릴까요?`}
        </h1>
        <p className="welcome-sub">
          {persona === "developer"
            ? "작업할 폴더나 GitHub 저장소를 열어 그 폴더 안에서 리뷰, 디버깅, 기능 구현을 바로 진행해 보세요."
            : "부서 챗봇을 고르거나, 아래 입력창에서 자유롭게 질문하세요."}
        </p>
        {persona === "employee" && onSelectBot && (
          <ul className="welcome-bots" aria-label="부서 챗봇">
            {DEPARTMENT_CHATBOTS.map((bot) => (
              <li key={bot.id}>
                <button type="button" className="chatbot-card" onClick={() => onSelectBot(bot)}>
                  <span className={`chatbot-avatar accent-${bot.accent}`}>
                    {renderBotIcon(bot.icon, 20)}
                  </span>
                  <div className="chatbot-card-content">
                    <div className="chatbot-card-top">
                      <strong>{bot.name}</strong>
                      <span className={`chatbot-team-badge accent-${bot.accent}`}>{bot.team}</span>
                    </div>
                    <p>{bot.description}</p>
                  </div>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
