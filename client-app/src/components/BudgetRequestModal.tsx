import { X } from "lucide-react";
import { useEffect, useState } from "react";
import { cancelBudgetRequest, dollars, loadBudgetRequests, sendBudgetRequest } from "../lib/session";
import type { MyBudgetRequest, MyUsage } from "../types";

interface BudgetRequestModalProps {
  usage: MyUsage;
  /** 닫을 때마다 부른다. 그사이 승인됐을 수 있어 한도를 다시 읽는다 */
  onClose: () => void;
}

/** 내 한도를 올려 달라고 팀장에게 신청하는 창. 기다리는 신청이 있으면 그것을 보여 준다 */
export function BudgetRequestModal({ usage, onClose }: BudgetRequestModalProps) {
  const [requests, setRequests] = useState<MyBudgetRequest[] | null>(null);
  const [amount, setAmount] = useState("");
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
      setRequests(await loadBudgetRequests());
    } catch (err) {
      setError((before) => before || (err as Error).message);
    }
    setIsSending(false);
  }
  useEffect(() => void run(), []);

  const pending = requests?.find((r) => r.status === "pending");
  const last = requests?.find((r) => r.status === "approved" || r.status === "rejected");
  const limit = Number(usage.limit_usd);
  const isValid = /^\d{1,7}(\.\d{1,2})?$/.test(amount) && Number(amount) > 0;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await sendBudgetRequest(amount, reason.trim());
      setAmount("");
      setReason("");
    });
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="budget-request-title"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.key === "Escape" && onClose()}
      >
        <div className="modal-header">
          <div>
            <h2 id="budget-request-title">한도 신청</h2>
            <p>
              이번 달 한도 {dollars(limit)} 중 {dollars(Number(usage.used_usd))} 사용
            </p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="닫기" autoFocus>
            <X size={18} />
          </button>
        </div>

        <form className="modal-form" onSubmit={submit}>
          {pending ? (
            <div className="budget-request">
              <strong>+{dollars(Number(pending.amount_usd))} 승인 대기 중</strong>
              <p>{pending.reason}</p>
              <span>팀장이나 예산 담당자가 확인하면 결과가 여기에 표시됩니다.</span>
            </div>
          ) : (
            requests && (
              <>
                {last && (
                  <div className="budget-request">
                    <strong>
                      {last.status === "approved"
                        ? `지난 신청 승인: +${dollars(Number(last.approved_usd))} (한도 ${dollars(Number(last.limit_usd))})`
                        : `지난 신청 반려: +${dollars(Number(last.amount_usd))}`}
                    </strong>
                    {last.comment && <p>{last.comment}</p>}
                  </div>
                )}
                <label className="field-group">
                  <span className="field-label">더 필요한 금액 (달러)</span>
                  <input
                    type="text"
                    inputMode="decimal"
                    placeholder="5"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value.trim())}
                    aria-invalid={amount !== "" && !isValid}
                    required
                  />
                </label>
                <label className="field-group">
                  <span className="field-label">이유</span>
                  <textarea
                    className="modal-textarea"
                    rows={3}
                    maxLength={500}
                    placeholder="어떤 일에 필요한지 적어 주세요"
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    required
                  />
                </label>
                <p className="budget-request-note">
                  {isValid && `승인되면 한도가 ${dollars(limit + Number(amount))}로 늘어납니다. `}
                  늘어난 한도는 다음 달에도 이어집니다. 한도가 남아도 팀 예산이 끝나면 사용할 수 없습니다.
                </p>
              </>
            )
          )}
          {!requests && !error && <p className="budget-request-note">불러오는 중</p>}
          {error && (
            <p className="ref-error" role="alert">
              {error}
            </p>
          )}
          <div className="modal-actions">
            {pending ? (
              <button
                type="button"
                className="btn-secondary"
                disabled={isSending}
                onClick={() => void run(() => cancelBudgetRequest(pending.id))}
              >
                신청 취소
              </button>
            ) : (
              <button type="submit" className="btn-primary" disabled={isSending || !isValid || !reason.trim()}>
                신청하기
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
