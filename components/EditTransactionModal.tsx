"use client";
import { useState, useEffect } from "react";
import { X, Printer } from "lucide-react";
import { InventoryItem, TYPE_COLORS } from "@/lib/data";
import { useT } from "@/lib/i18n";
import InboundSelectModal, { InboundTx } from "@/components/InboundSelectModal";
import BarcodeLabelModal from "@/components/BarcodeLabelModal";
import { TARGET_CATEGORY, PURITY_REQUIRED_ERROR, formatPurity, isPurityEmpty, purityToText, validateTargetPurity } from "@/lib/targetPurity";

interface LocationOption { id: number; name: string; }

/** 수정 화면에서 서로 바꿀 수 있는 구분 */
const SWAPPABLE_TYPES: string[] = ["출고", "불출", "사용중"];

interface Props {
  item: InventoryItem;
  /** employee 는 단가·금액·통화·환율을 보지도 보내지도 않는다 */
  isEmployee?: boolean;
  onClose: () => void;
  onSuccess: () => void;
}

export default function EditTransactionModal({ item, isEmployee = false, onClose, onSuccess }: Props) {
  const { t } = useT();

  const [date, setDate]           = useState(item.date.replace(/\./g, "-"));
  const [type, setType]           = useState(item.type);
  // 구분은 출고·불출·사용중 사이에서만, 실물(타겟·캐니스터)이 연결되지 않은 건만 바꿀 수 있다 (서버 PUT 과 같은 규칙).
  // 이동출고/이동입고는 쌍 전표라 수정 자체가 서버에서 차단된다.
  const isMoveTx     = item.type === "이동출고" || item.type === "이동입고";
  const isSwapType   = SWAPPABLE_TYPES.includes(item.type);
  const hasUnit      = item.targetUnitId != null;
  const isTypeLocked = !isSwapType || hasUnit;
  const typeButtons: string[] = isTypeLocked ? [item.type] : SWAPPABLE_TYPES;
  const needsRef     = SWAPPABLE_TYPES.includes(type);
  const [quantity, setQuantity]   = useState(String(item.qty));
  const initialUnitPrice = item.price != null ? String(item.price) : "";
  const initialCurrency  = item.currency ?? "KRW";
  const [unitPrice, setUnitPrice] = useState(initialUnitPrice);
  const [currency, setCurrency]   = useState(initialCurrency);
  const [exchangeRateAtEntry, setExchangeRateAtEntry] = useState<number | null>(
    item.exchangeRateAtEntry ?? null
  );
  const [memo, setMemo]           = useState(item.memo);
  // 순도: 타겟 입고 전표이고 실물(target_unit)이 연결된 경우만 수정 가능. 비워 두면 바꾸지 않는다.
  const canEditPurity = item.type === "입고" && item.category === TARGET_CATEGORY && item.targetUnitId != null;
  // 0.000001 미만 순도도 지수 표기("1e-7") 없이 넣어야 그대로 저장할 때 형식 오류가 나지 않는다
  const [purity, setPurity]       = useState(item.purity != null ? purityToText(item.purity) : "");
  const [locationId, setLocationId]           = useState<number>(item.locationId ?? 1);
  const [locationOptions, setLocationOptions] = useState<LocationOption[]>([]);
  const [refTxNo, setRefTxNo]                 = useState<string | null>(item.refTxNo ?? null);
  const [selectedInbound, setSelectedInbound] = useState<InboundTx | null>(null);
  const [showInboundSelect, setShowInboundSelect] = useState(false);
  const [partnerId, setPartnerId]   = useState<number | null>(item.partnerId ?? null);
  const [txReasonId, setTxReasonId] = useState<number | null>(item.txReasonId ?? null);
  const [partners, setPartners]     = useState<{ id: number; name: string }[]>([]);
  const [txReasons, setTxReasons]   = useState<{ id: number; name: string }[]>([]);
  const [saving, setSaving]       = useState(false);
  const [error, setError]         = useState("");
  const [showLabelModal, setShowLabelModal] = useState(false);

  // currency 변경 시 환율 자동 조회
  useEffect(() => {
    if (currency === "USD" && !exchangeRateAtEntry) {
      fetch("/api/exchange-rate")
        .then(r => r.json())
        .then(data => setExchangeRateAtEntry(data.rate))
        .catch(() => {});
    } else if (currency === "KRW") {
      setExchangeRateAtEntry(null);
    }
  }, [currency]); // exchangeRateAtEntry는 의존성 제외 (무한 루프 방지)

  // 마운트 시 위치/거래처/불출유형 목록 로드
  useEffect(() => {
    fetch("/api/locations")
      .then(r => r.json()).then((locs: LocationOption[]) => {
        // 거래 입력용: 본사(id=1), 공덕(id=2)만 표시
        const txLocs = locs.filter(l => l.id === 1 || l.id === 2);
        setLocationOptions(txLocs.length > 0 ? txLocs : locs);
      }).catch(console.error);
    fetch("/api/partners")
      .then(r => r.json()).then(setPartners).catch(console.error);
    fetch("/api/tx-reasons")
      .then(r => r.json()).then(setTxReasons).catch(console.error);
  }, []);

  // 구분 변경 — 서버의 값 정리와 같게 맞춘다. 원래 구분으로 돌아오면 원래 값으로 복원,
  // 다른 구분으로 가면 거래처·불출유형을 비운다 (출고의 거래처, 불출의 불출유형은 이후 직접 선택).
  const handleTypeChange = (tp: string) => {
    if (tp === type) return;
    setType(tp as InventoryItem["type"]);
    const back = tp === item.type;
    setPartnerId(back ? item.partnerId ?? null : null);
    setTxReasonId(back ? item.txReasonId ?? null : null);
  };

  // 위치 변경 시 참조입고건 초기화
  const handleLocationChange = (newLocId: number) => {
    setLocationId(newLocId);
    if (newLocId !== locationId) {
      setRefTxNo(null);
      setSelectedInbound(null);
    }
  };

  // 단가 칸이 비어 있으면 0 이 아니라 null(비움) — 금액도 null
  const unitPriceValue = unitPrice.trim() === "" || !Number.isFinite(Number(unitPrice))
    ? null : Number(unitPrice);
  // 금액은 서버(PUT)가 정한다 — 이 칸은 같은 식으로 미리 보여 주기만 한다.
  // 수량·단가를 건드리지 않았으면 저장된 금액, 건드렸으면 수량 × 단가(통화 무관), 단가가 비면 빈 칸.
  const moneyTouched = quantity !== String(item.qty) || unitPrice !== initialUnitPrice;
  const amount: number | null = !moneyTouched
    ? item.amount
    : unitPriceValue == null
      ? null
      : Math.round(Number(quantity || 0) * unitPriceValue * 100) / 100;

  const handleSave = async () => {
    if (!quantity || Number(quantity) <= 0) {
      setError(t.tx.enterQty); return;
    }
    if (needsRef && !refTxNo) {
      setError('참조 입고건을 선택해주세요.'); return;
    }
    let purityValue: number | null = null;
    if (canEditPurity && !isPurityEmpty(purity)) {
      const pr = validateTargetPurity(purity);
      if (!pr.ok) {
        setError(pr.error === PURITY_REQUIRED_ERROR ? t.tx.purityRequired : t.tx.purityInvalid); return;
      }
      purityValue = pr.value;
    }
    setSaving(true); setError("");
    try {
      const res = await fetch(`/api/inventory?id=${item.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          txDate:   date,
          txType:   type,
          qty:      Number(quantity),
          memo,
          locationId,
          refTxNo:    refTxNo ?? null,
          partnerId:  partnerId ?? null,
          txReasonId: txReasonId ?? null,
          ...(!isEmployee && {
            unitPrice: unitPriceValue,
            currency,
            exchangeRateAtEntry: exchangeRateAtEntry ?? null,
          }),
          ...(purityValue != null && { purity: purityValue }),
        }),
      });
      if (!res.ok) {
        const d = await res.json();
        setError(d.error || t.tx.editFailed); return;
      }
      onSuccess();
      onClose();
    } catch {
      setError(t.common.networkError);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4"
         style={{ backgroundColor: "rgba(0,0,0,0.4)" }}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-lg max-h-[90vh] flex flex-col">
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-100 shrink-0">
          <div>
            <h2 className="text-lg font-bold text-gray-900">{t.tx.editRecord}</h2>
            {item.createdAt && (
              <p className="text-xs text-gray-400 mt-0.5">
                {t.tx.createdAt}: {new Date(item.createdAt).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })}
              </p>
            )}
          </div>
          <button onClick={onClose} className="p-2 rounded-lg hover:bg-gray-100">
            <X size={20} className="text-gray-400" />
          </button>
        </div>

        <div className="p-6 space-y-4 flex-1 overflow-y-auto">
          {/* 품목명 (읽기 전용) */}
          <div>
            <label className="block text-sm font-semibold text-gray-700 mb-1">{t.tx.itemLabel}</label>
            <input readOnly value={`${item.name} (${item.code})`}
              className="w-full px-4 py-2.5 bg-gray-50 border border-gray-200 rounded-xl text-sm" />
          </div>

          {/* 순도 (타겟 입고 전표만) */}
          {canEditPurity && (
            <div>
              <label className="block text-sm font-semibold text-gray-700 mb-1">{t.tx.purityLabel}</label>
              <input type="number" step="any" inputMode="decimal" min="0" max="100" value={purity}
                onChange={e => setPurity(e.target.value)}
                className="w-full px-4 py-2.5 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 outline-none" />
            </div>
          )}

          {/* 바코드 (읽기 전용) + 라벨 재출력 */}
          <div>
            <label className="block text-sm font-semibold text-gray-700 mb-1">{t.tx.barcodeReadonlyLabel}</label>
            {item.barcode ? (
              <div className="flex gap-2">
                <input readOnly disabled value={item.barcode}
                  className="flex-1 min-w-0 px-4 py-2.5 bg-gray-50 border border-gray-200 rounded-xl text-sm text-gray-600 font-mono" />
                <button type="button" onClick={() => setShowLabelModal(true)}
                  className="shrink-0 flex items-center gap-1.5 px-3 py-2.5 bg-gray-100 text-gray-600 rounded-xl text-sm font-medium hover:bg-gray-200 transition-colors whitespace-nowrap">
                  <Printer size={15} />{t.tx.printLabel}
                </button>
              </div>
            ) : (
              <p className="px-4 py-2.5 bg-gray-50 border border-gray-200 rounded-xl text-sm text-gray-400">{t.tx.noBarcodeLinked}</p>
            )}
          </div>

          {/* 구분 */}
          <div>
            <label className="block text-sm font-semibold text-gray-700 mb-2">{t.tx.typeLabel}</label>
            <div className="flex gap-2">
              {typeButtons.map((tp) => (
                <button key={tp} onClick={() => handleTypeChange(tp)} disabled={isTypeLocked}
                  className={`flex-1 py-2.5 rounded-xl text-sm font-semibold transition-all disabled:opacity-40 disabled:cursor-not-allowed ${
                    type === tp
                      ? `${TYPE_COLORS[tp].bg} ${TYPE_COLORS[tp].text} ${TYPE_COLORS[tp].border} border-2`
                      : "bg-gray-50 text-gray-500 border-2 border-transparent"
                  }`}>{tp}</button>
              ))}
            </div>
            {isTypeLocked && (
              <p className="mt-1.5 text-xs text-gray-500">
                {isMoveTx
                  ? `${item.type} 건은 수정할 수 없습니다. 삭제 후 다시 등록해 주세요.`
                  : isSwapType
                    ? "타겟·캐니스터가 연결된 건은 구분을 변경할 수 없습니다. 삭제 후 새로 등록해 주세요."
                    : `${item.type} 건은 구분을 변경할 수 없습니다. 삭제 후 새로 등록해 주세요.`}
              </p>
            )}
          </div>

          {/* 날짜 */}
          <div>
            <label className="block text-sm font-semibold text-gray-700 mb-1">{t.tx.dateLabel}</label>
            <input type="date" value={date} onChange={e => setDate(e.target.value)}
              className="w-full px-4 py-2.5 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 outline-none" />
          </div>

          {/* 통화 선택 */}
          {!isEmployee && <div className="flex justify-end">
            <div className="flex items-center gap-1 bg-gray-100 rounded-lg p-0.5">
              {(["KRW", "USD"] as const).map(c => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setCurrency(c)}
                  className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-all ${
                    currency === c
                      ? "bg-white text-gray-900 shadow-sm"
                      : "text-gray-400 hover:text-gray-600"
                  }`}
                >
                  {c === "KRW" ? "₩ KRW" : "$ USD"}
                </button>
              ))}
            </div>
          </div>}
          {/* 수량 / 단가 / 금액 (employee 는 수량만) */}
          <div className={isEmployee ? "" : "grid grid-cols-3 gap-3"}>
            <div>
              <label className="block text-sm font-semibold text-gray-700 mb-1">{t.tx.qtyLabel}</label>
              <input type="number" value={quantity} onChange={e => setQuantity(e.target.value)}
                className="w-full px-3 py-2.5 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 outline-none" />
            </div>
            {!isEmployee && <div>
              <label className="block text-sm font-semibold text-gray-700 mb-1">{t.tx.unitPriceLabel}</label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-400">
                  {currency === "USD" ? "$" : "₩"}
                </span>
                <input type="number" value={unitPrice} onChange={e => setUnitPrice(e.target.value)}
                  className="w-full pl-7 pr-3 py-2.5 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 outline-none" />
              </div>
            </div>}
            {!isEmployee && <div>
              <label className="block text-sm font-semibold text-gray-700 mb-1">{t.tx.amountLabel}</label>
              <input readOnly
                value={currency === "USD"
                  ? (amount ? `$${amount.toLocaleString()}` : "")
                  : (amount ? `₩${amount.toLocaleString()}` : "")}
                className="w-full px-3 py-2.5 bg-gray-50 border border-gray-200 rounded-xl text-sm" />
            </div>}
          </div>
          {!isEmployee && currency === "USD" && (
            <div>
              <label className="block text-sm font-semibold text-gray-700 mb-1">
                {t.tx.entryRate ?? "등록 환율"}
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  value={exchangeRateAtEntry ?? ""}
                  onChange={e => setExchangeRateAtEntry(Number(e.target.value) || null)}
                  placeholder="예: 1472"
                  className="w-full px-3 py-2.5 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 outline-none"
                />
                <span className="text-sm text-gray-400 shrink-0">원</span>
              </div>
            </div>
          )}

          {/* 위치 */}
          <div>
            <label className="block text-sm font-semibold text-gray-700 mb-1">{t.tx.locationLabel}</label>
            <select
              value={locationId}
              onChange={e => handleLocationChange(Number(e.target.value))}
              className="w-full px-4 py-2.5 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 outline-none bg-white">
              {locationOptions.map(loc => (
                <option key={loc.id} value={loc.id}>{loc.name}</option>
              ))}
            </select>
          </div>

          {/* 거래처 — 입고 또는 출고일 때만 표시 */}
          {(type === "입고" || type === "출고") && (
            <div>
              <label className="block text-sm font-semibold text-gray-700 mb-1">거래처</label>
              <select
                value={partnerId ?? ""}
                onChange={e => setPartnerId(e.target.value ? Number(e.target.value) : null)}
                className="w-full px-4 py-2.5 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 outline-none bg-white">
                <option value="">선택 안 함</option>
                {partners.map(p => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </div>
          )}

          {/* 불출유형 — 불출일 때만 표시 */}
          {type === "불출" && (
            <div>
              <label className="block text-sm font-semibold text-gray-700 mb-1">불출유형</label>
              <select
                value={txReasonId ?? ""}
                onChange={e => setTxReasonId(e.target.value ? Number(e.target.value) : null)}
                className="w-full px-4 py-2.5 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 outline-none bg-white">
                <option value="">선택 안 함</option>
                {txReasons.map(r => (
                  <option key={r.id} value={r.id}>{r.name}</option>
                ))}
              </select>
            </div>
          )}

          {/* 참조 입고건 — 출고/불출/사용중일 때 표시 */}
          {needsRef && (
            <div>
              <label className="block text-sm font-semibold text-gray-700 mb-1">
                {t.tx.inboundRefLabel ?? "참조 입고건"}
              </label>
              {selectedInbound ? (
                <div className="flex items-center gap-2 bg-emerald-50 border border-emerald-100 rounded-xl px-3 py-2">
                  <div className="flex-1 text-xs space-y-0.5">
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-emerald-700">#{selectedInbound.txNo}</span>
                      <span className="text-emerald-500">{selectedInbound.txDate}</span>
                      {selectedInbound.partnerName && (
                        <span className="text-emerald-500">· {selectedInbound.partnerName}</span>
                      )}
                      {formatPurity(selectedInbound.purity) && (
                        <span className="text-gray-500">· 순도 {formatPurity(selectedInbound.purity)}</span>
                      )}
                    </div>
                    <p className="text-emerald-400">{t.tx.remainQty(selectedInbound.remainQty)}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowInboundSelect(true)}
                    className="text-xs px-2 py-1 bg-emerald-100 text-emerald-700 rounded-lg hover:bg-emerald-200 transition-colors">
                    {t.tx.changeBtn ?? "변경"}
                  </button>
                </div>
              ) : refTxNo ? (
                <div className="flex items-center gap-2">
                  <p className="text-xs text-blue-600 font-medium">참조: #{refTxNo}</p>
                  <button
                    type="button"
                    onClick={() => setShowInboundSelect(true)}
                    className="text-xs px-2 py-1 bg-blue-50 text-blue-600 rounded-lg hover:bg-blue-100 transition-colors">
                    {t.tx.changeBtn ?? "변경"}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setShowInboundSelect(true)}
                  className="text-xs px-3 py-1.5 bg-amber-50 text-amber-700 border border-amber-200 rounded-xl hover:bg-amber-100 transition-colors">
                  {t.tx.selectInbound ?? "참조 입고건 선택"}
                </button>
              )}
            </div>
          )}

          {/* 메모 */}
          <div>
            <label className="block text-sm font-semibold text-gray-700 mb-1">{t.items.noteLabel}</label>
            <textarea value={memo} onChange={e => setMemo(e.target.value)} rows={2}
              className="w-full px-4 py-2.5 border border-gray-200 rounded-xl text-sm resize-none focus:ring-2 focus:ring-blue-500 outline-none" />
          </div>

          {error && <p className="text-sm text-red-500">{error}</p>}
        </div>

        <div className="flex justify-end gap-3 px-6 py-4 border-t border-gray-100 bg-gray-50 rounded-b-2xl shrink-0">
          <button onClick={onClose}
            className="px-5 py-2.5 text-sm font-medium text-gray-600 bg-white border border-gray-200 rounded-xl hover:bg-gray-50">
            {t.common.cancel}
          </button>
          <button onClick={handleSave} disabled={saving}
            className="px-5 py-2.5 text-sm font-bold text-white bg-blue-500 rounded-xl hover:bg-blue-600 disabled:opacity-60">
            {saving ? t.common.saving : t.tx.editSave}
          </button>
        </div>
      </div>
      {showInboundSelect && (
        <InboundSelectModal
          isOpen={showInboundSelect}
          itemId={item.itemId}
          excludeTxNo={item.txNo}
          defaultLocationId={locationId || null}
          onSelect={(inbound: InboundTx) => {
            setSelectedInbound(inbound);
            setRefTxNo(inbound.txNo);
            setShowInboundSelect(false);
          }}
          onClose={() => setShowInboundSelect(false)}
        />
      )}
      {showLabelModal && item.barcode && (
        <BarcodeLabelModal
          code={item.barcode}
          itemCode={item.code}
          itemName={item.name}
          memo={item.barcodeMemo}
          overlayZ="z-[80]"
          onClose={() => setShowLabelModal(false)}
        />
      )}
    </div>
  );
}