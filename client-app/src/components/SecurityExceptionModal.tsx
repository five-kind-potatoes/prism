import { X } from "lucide-react";
import { useEffect, useState } from "react";
import { cancelSecurityException, loadSecurityExceptions, sendSecurityException } from "../lib/securityExceptions";
import type { MySecurityException, MySecurityExceptions } from "../types";

/** 고를 수 있는 기간. 승인한 날도 하루로 센다. 서버는 30일까지 받는다 */
const DAYS: [number, string][] = [
  [1, "승인 당일"],
  [3, "3일"],
  [7, "7일"],
  [30, "30일"],
];

/** "2027-01-03" → "1월 3일" */
const dayLabel = (day: string) => `${Number(day.slice(5, 7))}월 ${Number(day.slice(8))}일`;

function titleOf(r: MySecurityException): string {
  if (r.state === "pending") return `${r.item} · 승인 대기`;
  if (r.state === "active") return `${r.item} · ${dayLabel(r.through!)}까지 허용`;
  if (r.state === "rejected") return `${r.item} · 반려`;
  return `${r.item} · 종료`;
}

/** 막히거나 가려지는 정보를 며칠만 쓰게 해 달라고 보안 관리자에게 신청하는 창 */
export function SecurityExceptionModal({ onClose }: { onClose: () => void }) {
  const [data, setData] = useState<MySecurityExceptions | null>(null);
  const [item, setItem] = useState("");
  const [days, setDays] = useState(DAYS[0][0]);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [isSending, setIsSending] = useState(false);

  /** 하던 일을 마치고 목록을 다시 읽는다. 실패하면 까닭을 보여 준다 */
  async function run(work?: () => Promise<void>) {
    setIsSending(true);
    setError("");
    try {
      await work?.();
    } catch (err) {
      setError((err as Error).message);
    }
    try {
      setData(await loadSecurityExceptions());
    } catch (err) {
      setError((before) => before || (err as Error).message);
    }
    setIsSending(false);
  }
  useEffect(() => void run(), []);

  const isOpen = (r: MySecurityException) => r.state === "pending" || r.state === "active";
  const open = data?.requests.filter(isOpen) ?? [];
  const last = data?.requests.find((r) => !isOpen(r) && r.state !== "canceled");
  const shown = last ? [...open, last] : open;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await sendSecurityException(Number(item), days, reason.trim());
      setItem("");
      setReason("");
    });
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="security-exception-title"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.key === "Escape" && onClose()}
      >
        <div className="modal-header">
          <div>
            <h2 id="security-exception-title">보안 예외 신청</h2>
            <p>승인 시 본인 질문에만 기간 동안 허용</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="닫기" autoFocus>
            <X size={18} />
          </button>
        </div>

        <form className="modal-form" onSubmit={submit}>
          {shown.map((r) => (
            <div key={r.id} className="exception-card">
              <div>
                <strong>{titleOf(r)}</strong>
                <p>{r.state === "rejected" ? r.comment : r.reason}</p>
              </div>
              {r.state === "pending" && (
                <button type="button" className="text-link-btn" disabled={isSending} onClick={() => void run(() => cancelSecurityException(r.id))}>
                  신청 취소
                </button>
              )}
            </div>
          ))}
          {data && (
            <>
              <label className="field-group">
                <span className="field-label">검사 대상</span>
                <select className="modal-select" value={item} onChange={(e) => setItem(e.target.value)} required>
                  <option value="">선택</option>
                  {data.items.map(({ id, name }) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field-group">
                <span className="field-label">기간</span>
                <select className="modal-select" value={days} onChange={(e) => setDays(Number(e.target.value))}>
                  {DAYS.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field-group">
                <span className="field-label">사유</span>
                <textarea
                  className="modal-textarea"
                  rows={3}
                  maxLength={500}
                  placeholder="예: 직원 주소록 정리"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  required
                />
              </label>
              <p className="exception-note">목록에 없는 대상은 신청 불가 (주민등록번호, 카드번호, 비밀번호 등)</p>
            </>
          )}
          {!data && !error && <p className="exception-note">불러오는 중</p>}
          {error && (
            <p className="ref-error" role="alert">
              {error}
            </p>
          )}
          <div className="modal-actions">
            <button type="submit" className="btn-primary" disabled={isSending || !item || !reason.trim()}>
              신청
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
