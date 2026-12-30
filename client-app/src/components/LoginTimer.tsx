import { RotateCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { secondsLeft } from "../lib/session";

const WARN_SECONDS = 10 * 60;

const clock = (seconds: number) =>
  [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((part, i) => (i === 0 ? String(part) : String(part).padStart(2, "0")))
    .join(":");

/** 남은 로그인 시간과 새로고침 단추. 10분 남으면 붉게 바뀐다. 쓰던 글은 그대로 둔다 */
export function LoginTimer({ seconds }: { seconds: number }) {
  const [endsAt, setEndsAt] = useState(() => Date.now() + seconds * 1000);
  const [now, setNow] = useState(Date.now);
  const [isSending, setIsSending] = useState(false);
  const [error, setError] = useState("");
  const left = Math.max(0, Math.ceil((endsAt - now) / 1000));
  const stage = left === 0 ? "ended" : left <= WARN_SECONDS ? "soon" : "";
  const checked = useRef("");

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const update = async (isRefresh: boolean) => {
    const found = await secondsLeft(isRefresh);
    setNow(Date.now());
    setEndsAt(Date.now() + found * 1000);
  };

  // 다른 탭에서 시간을 늘렸을 수 있어, 붉게 바뀌거나 끝날 때 서버에 한 번 묻는다
  useEffect(() => {
    if (stage === checked.current) return;
    checked.current = stage;
    if (stage) update(false).catch(() => {});
  }, [stage]);

  if (stage === "ended") {
    return (
      <div className="login-timer soon" role="alert">
        로그인 만료
        <button type="button" onClick={() => location.reload()}>
          재로그인
        </button>
      </div>
    );
  }
  const refresh = async () => {
    setIsSending(true);
    setError("");
    await update(true).catch(() => setError("로그인 연장 실패. 재시도 필요."));
    setIsSending(false);
  };
  return (
    <div className={`login-timer ${stage}`} title={error || "남은 로그인 시간"}>
      <span role="timer" aria-label="남은 로그인 시간">
        {clock(left)}
      </span>
      <button
        type="button"
        disabled={isSending}
        onClick={() => void refresh()}
        title="로그인 3시간 연장"
        aria-label="로그인 연장"
      >
        <RotateCw size={14} />
      </button>
      <span className="sr-only" role="status">
        {error || (stage === "soon" && "10분 내 로그인 만료")}
      </span>
    </div>
  );
}
