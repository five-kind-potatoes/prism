import { FolderGit2, SlidersHorizontal } from "lucide-react";
import type { PersonaMode, Project } from "../types";
import { PrismLogo } from "./PrismLogo";

interface WelcomeScreenProps {
  persona: PersonaMode;
  activeProject: Project | null;
  onEditProject: (project: Project) => void;
}

export function WelcomeScreen({
  persona,
  activeProject,
  onEditProject,
}: WelcomeScreenProps) {
  if (activeProject) {
    return (
      <section className="welcome-wrap" aria-labelledby="welcome-heading">
        <div className="welcome-hero">
          <div className="welcome-badge">
            <FolderGit2 size={15} />
            <span>프로젝트</span>
          </div>
          <h1 id="welcome-heading">{activeProject.name}</h1>
          <p className="welcome-sub">
            {activeProject.instructions
              ? activeProject.instructions
              : "이 프로젝트에서 시작하는 모든 대화는 프로젝트 지침과 참고 자료를 함께 공유합니다."}
          </p>
          <div className="project-home-meta">
            {activeProject.references.length > 0 && (
              <span className="project-meta-chip">
                공통 참고 파일 {activeProject.references.length}개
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
        <div className="welcome-badge">
          <PrismLogo size={16} />
          <span>Prism</span>
        </div>
        <h1 id="welcome-heading">
          {persona === "developer"
            ? "어떤 개발 작업을 도와드릴까요?"
            : "어떤 업무를 함께 시작해 볼까요?"}
        </h1>
        <p className="welcome-sub">
          {persona === "developer"
            ? "로컬 폴더·GitHub 저장소·참고 자료를 연결해 리뷰, 디버깅, 기능 구현을 진행해 보세요."
            : "사내 규정 질의, 고객 안내, 회의록 정리, 공지 초안까지 Prism 워크스페이스에서 시작해 보세요."}
        </p>
      </div>
    </section>
  );
}
