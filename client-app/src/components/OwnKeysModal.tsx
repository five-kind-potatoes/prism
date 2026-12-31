import { Check, Copy, Download, X } from "lucide-react";
import { useEffect, useState } from "react";
import {
  buildSetupCommand,
  defaultOs,
  type OsKind,
  SETUP_FILENAME,
  type ToolKind,
} from "../../../console-web/src/toolSetup";
import { issueOwnKey, loadOwnKeys, revokeOwnKey, rotateOwnKey } from "../lib/session";
import type { OwnKey, OwnKeys } from "../types";

const DAYS = [30, 90, 180, 365];
const TOOLS: [ToolKind, string][] = [
  ["claude", "Claude Code"],
  ["codex", "Codex CLI"],
];
const SYSTEMS: [OsKind, string][] = [
  ["windows", "Windows"],
  ["unix", "macOS · Linux"],
];
const ALIAS = "prism-auto"; // 도구가 부를 모델 별칭. 콘솔에서 발급할 때와 같다
const day = (time: string) => new Date(time).toLocaleDateString("ko-KR");

/** 교체한 키도 만료 전까지는 동작한다 */
const isWorking = ({ status }: OwnKey) => status === "사용 중" || status === "교체됨";

function stateOf(key: OwnKey): string {
  if (key.status === "교체됨") {
    return `교체됨 · ${new Date(key.expires_at!).toLocaleString("ko-KR", { dateStyle: "short", timeStyle: "short" })}까지 동작`;
  }
  if (key.status === "만료됨") return `${day(key.expires_at!)} 만료됨`;
  return key.expires_at ? `${day(key.expires_at)}까지` : "만료 없음";
}

interface OwnKeysModalProps {
  /** 도구가 접속할 Gateway의 주소 */
  gatewayUrl: string;
  onClose: () => void;
}

/** Claude Code처럼 내 PC에서 쓰는 도구에 넣을 본인 키를 발급, 교체, 폐기하는 창 */
export function OwnKeysModal({ gatewayUrl, onClose }: OwnKeysModalProps) {
  const [found, setFound] = useState<OwnKeys | null>(null);
  const [secret, setSecret] = useState("");
  const [name, setName] = useState("");
  const [days, setDays] = useState(90);
  const [asking, setAsking] = useState<{ id: number; isRotation: boolean } | null>(null);
  const [error, setError] = useState("");
  const [isSending, setIsSending] = useState(false);
  // 키를 만드는 중이나 원문이 보이는 동안 실수로 닫으면 다시 볼 수 없다
  const isLocked = (isSending && found !== null) || secret !== "";

  /** 하던 일을 마치고 목록을 다시 읽는다. 실패하면 까닭을 보여 준다 */
  async function run(work?: () => Promise<void>) {
    setIsSending(true);
    setError("");
    try {
      await work?.();
    } catch (err) {
      setError((err as Error).message);
    }
    setAsking(null);
    try {
      setFound(await loadOwnKeys());
    } catch (err) {
      setError((before) => before || (err as Error).message);
    }
    setIsSending(false);
  }
  useEffect(() => void run(), []);
  // 누른 단추가 사라지면 초점이 창 밖으로 나가므로 문서 전체에서 듣는다
  useEffect(() => {
    const close = (e: KeyboardEvent) => e.key === "Escape" && !isLocked && onClose();
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, [isLocked, onClose]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      setSecret(await issueOwnKey(name.trim(), days));
      setName("");
    });
  };
  const confirm = ({ id, isRotation }: { id: number; isRotation: boolean }) =>
    void run(async () => {
      if (isRotation) setSecret(await rotateOwnKey(id));
      else await revokeOwnKey(id);
    });

  return (
    <div className="modal-backdrop" onClick={() => !isLocked && onClose()}>
      <div
        className="modal-panel modal-panel-wide"
        role="dialog"
        aria-modal="true"
        aria-labelledby="own-keys-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div>
            <h2 id="own-keys-title">개발 도구 연결</h2>
            <p>Claude Code나 Codex처럼 내 PC에서 쓰는 도구에 넣는 개인 키입니다.</p>
          </div>
          {!secret && (
            <button type="button" className="icon-btn" onClick={onClose} disabled={isLocked} aria-label="닫기" autoFocus>
              <X size={18} />
            </button>
          )}
        </div>

        <div className="modal-form">
          {secret ? (
            <Issued secret={secret} gatewayUrl={gatewayUrl} onDone={() => setSecret("")} />
          ) : (
            <>
              {found && found.keys.length > 0 && (
                <ul className="own-keys">
                  {found.keys.map((key) => (
                    <li key={key.id} className="budget-request">
                      <div className="own-key-row">
                        <div>
                          <strong>{key.name}</strong>
                          <span>
                            <code>{key.key_prefix}…</code> {stateOf(key)}
                          </span>
                        </div>
                        {asking?.id !== key.id && (
                          <div className="own-key-buttons">
                            {found.can_issue && key.status !== "교체됨" && (
                              <button
                                type="button"
                                className="btn-secondary"
                                disabled={isSending}
                                aria-label={`${key.name} 교체`}
                                onClick={() => setAsking({ id: key.id, isRotation: true })}
                              >
                                교체
                              </button>
                            )}
                            {isWorking(key) && (
                              <button
                                type="button"
                                className="btn-secondary"
                                disabled={isSending}
                                aria-label={`${key.name} 폐기`}
                                onClick={() => setAsking({ id: key.id, isRotation: false })}
                              >
                                폐기
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                      {asking?.id === key.id && (
                        <div className="own-key-row">
                          <p>
                            {!asking.isRotation
                              ? "이 키를 쓰는 도구가 바로 멈추고, 되돌릴 수 없습니다."
                              : isWorking(key)
                                ? "새 키를 90일 동안 쓰도록 만듭니다. 이전 키는 24시간 뒤에 멈춥니다."
                                : "새 키를 90일 동안 쓰도록 만듭니다."}
                          </p>
                          <div className="own-key-buttons">
                            <button type="button" className="btn-ghost" disabled={isSending} onClick={() => setAsking(null)}>
                              취소
                            </button>
                            <button
                              type="button"
                              className="btn-primary"
                              disabled={isSending}
                              autoFocus
                              onClick={() => confirm(asking)}
                            >
                              {asking.isRotation ? "교체하기" : "폐기하기"}
                            </button>
                          </div>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {found?.can_issue && (
                <form className="own-key-form" onSubmit={submit}>
                  <label className="field-group">
                    <span className="field-label">새 키 이름</span>
                    <input
                      type="text"
                      maxLength={100}
                      placeholder="예: 노트북 Claude Code"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      required
                    />
                  </label>
                  <label className="field-group">
                    <span className="field-label">사용 기간</span>
                    <select className="modal-select" value={days} onChange={(e) => setDays(Number(e.target.value))}>
                      {DAYS.map((value) => (
                        <option key={value} value={value}>
                          {value}일
                        </option>
                      ))}
                    </select>
                  </label>
                  <button type="submit" className="btn-primary" disabled={isSending || !name.trim()}>
                    발급하기
                  </button>
                </form>
              )}
              {found && (
                <p className="budget-request-note">
                  {found.can_issue
                    ? "이 키로 쓴 금액은 팀 예산과 내 한도에서 나갑니다. 다른 사람에게 알려 주지 마세요."
                    : "우리 팀은 아직 키를 직접 발급할 수 없습니다. 필요하면 팀장이나 관리자에게 요청해 주세요."}
                </p>
              )}
              {!found && !error && <p className="budget-request-note">불러오는 중</p>}
            </>
          )}
          {error && (
            <p className="ref-error" role="alert">
              {error}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

/** 발급한 키의 원문과 도구에 넣는 방법. 닫으면 다시 볼 수 없다 */
function Issued({ secret, gatewayUrl, onDone }: { secret: string; gatewayUrl: string; onDone: () => void }) {
  const [tool, setTool] = useState<ToolKind>("claude");
  const [os, setOs] = useState<OsKind>(defaultOs);
  const command = buildSetupCommand(tool, os, {
    gatewayUrl,
    apiKey: secret,
    claudeAlias: ALIAS,
    codexAlias: ALIAS,
    chatAlias: ALIAS,
  });
  return (
    <>
      <p className="own-key-warning">이 화면을 닫으면 키를 다시 볼 수 없습니다. 지금 도구에 넣어 주세요.</p>
      <CopyBox text={secret} label="키 복사" />
      {/* 데스크톱 앱은 파일을 내려받을 서버가 없어 명령어만 보여 준다 */}
      {os === "windows" && !window.prismDesktop && (
        <div className="budget-request own-key-row">
          <div>
            <strong>연결 프로그램 (추천)</strong>
            <span>실행해서 위의 키를 붙여넣으면 Claude Code와 Codex CLI에 연결됩니다.</span>
          </div>
          <a className="btn-secondary" href="/api/client/setup" download={SETUP_FILENAME}>
            <Download size={14} aria-hidden /> 내려받기
          </a>
        </div>
      )}
      <div className="own-key-row">
        <Tabs label="도구" options={TOOLS} value={tool} onPick={setTool} />
        <Tabs label="운영체제" options={SYSTEMS} value={os} onPick={setOs} />
      </div>
      <p className="budget-request-note">
        {os === "windows" ? "PowerShell에" : "터미널에"} 아래 명령어를 붙여넣으면 연결됩니다.
        {tool === "codex" && " Codex에 로그인되어 있으면 codex logout을 먼저 실행해 주세요."}
      </p>
      <CopyBox text={command} label="명령어 복사" />
      <div className="modal-actions">
        <button type="button" className="btn-primary" onClick={onDone}>
          키를 넣었습니다
        </button>
      </div>
    </>
  );
}

function Tabs<T extends string>({
  label,
  options,
  value,
  onPick,
}: {
  label: string;
  options: [T, string][];
  value: T;
  onPick: (value: T) => void;
}) {
  return (
    <div className="own-key-buttons" role="group" aria-label={label}>
      {options.map(([id, name]) => (
        <button key={id} type="button" className="btn-secondary" aria-pressed={id === value} onClick={() => onPick(id)}>
          {name}
        </button>
      ))}
    </div>
  );
}

function CopyBox({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState("");
  const [isFailed, setIsFailed] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(text);
      setIsFailed(false);
    } catch {
      setIsFailed(true);
    }
  }
  const isCopied = copied === text;
  return (
    <div className="own-key-copy">
      <pre tabIndex={0}>{text}</pre>
      <button type="button" className="btn-secondary" onClick={() => void copy()}>
        {isCopied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />} {isCopied ? "복사했습니다" : label}
      </button>
      {isFailed && (
        <p className="ref-error" role="alert">
          복사하지 못했습니다. 글자를 직접 선택해서 복사해 주세요.
        </p>
      )}
    </div>
  );
}
