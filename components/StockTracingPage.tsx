"use client";

import { useState } from "react";
import { Search, ArrowDownCircle, ArrowUpCircle, Share2, ChevronRight, Loader2, Tag, X, Download, PlayCircle, Trash2 } from "lucide-react";
import { CATEGORY_COLORS } from "@/lib/data";
import { useSession } from "next-auth/react";
import { useT } from "@/lib/i18n";
import { normalizeBarcodeInput } from "@/lib/barcodeUtils";
import { STOCK_PLUS_TYPES, MOVE_IN, MOVE_OUT } from "@/lib/txTypeConstants";
import { buildSheet, exportXLSXSheets } from "@/lib/xlsxUtils";
import type { XlsxColumn } from "@/lib/xlsxUtils";
import { kstToday } from "@/lib/kst";
import { barcodeWithPurity, formatPurity, purityNumFmt } from "@/lib/targetPurity";

interface BarcodeInfo  { id: number; code: string; isActive: string; purity?: number | null; }
interface TxCount      { inbound: number; outbound: number; disburse: number; using?: number; disposal?: number; moveIn?: number; moveOut?: number; }
interface SearchResult {
  itemId: number; itemCode: string; itemName: string; category: string;
  barcodes: BarcodeInfo[]; txCount: TxCount; currentQty: number;
  specSummary?: string | null;
}

interface TxRecord {
  id: number; txType: string; txNo: string | null; refTxNo: string | null;
  txDate: string; qty: number; unitPrice: number | null; currency: string;
  memo: string; partnerName: string; barcodeCode: string; locationName: string;
  reasonName: string; userName: string; purity?: number | null;
}

const TYPE_STYLE: Record<string, string> = {
  "입고": "bg-blue-50 text-blue-700 border-blue-200",
  "출고": "bg-rose-50 text-rose-700 border-rose-200",
  "불출": "bg-amber-50 text-amber-700 border-amber-200",
  // 이동 쌍은 lib/data 의 TYPE_COLORS 와 같은 보라 계열 (없으면 회색으로 떨어진다)
  [MOVE_OUT]: "bg-violet-50 text-violet-700 border-violet-200",
  [MOVE_IN]:  "bg-violet-50 text-violet-700 border-violet-200",
};

const TYPE_DOT: Record<string, string> = {
  "입고": "bg-blue-500",
  "출고": "bg-rose-500",
  "불출": "bg-amber-500",
  [MOVE_OUT]: "bg-violet-500",
  [MOVE_IN]:  "bg-violet-400",
};

export default function StockTracingPage() {
  const { t } = useT();
  const { data: session } = useSession();
  const isEmployee = (session?.user as any)?.role === "employee";

  const SEARCH_TYPE_MAP: Record<string, string> = {
    "전체":   t.tracing.sfAll,
    "품목코드": t.tracing.sfItemCode,
    "품목명":  t.tracing.sfItemName,
    "바코드":  t.tracing.sfBarcode,
  };

  const [query, setQuery]                   = useState("");
  const [searchType, setSearchType]         = useState("전체");
  const [results, setResults]               = useState<SearchResult[]>([]);
  const [selectedItem, setSelectedItem]     = useState<SearchResult | null>(null);
  const [selectedBarcodeId, setSelectedBarcodeId] = useState<number | null>(null);
  const [txHistory, setTxHistory]           = useState<TxRecord[]>([]);
  // 열 = 화면 표 + 상세 팝업 항목 (라벨도 같은 t.tracing). money: 직원에게는 감추는 열
  const handleExportCSV = () => {
    if (!txHistory || txHistory.length === 0) return;
    const columns: (XlsxColumn<TxRecord> & { money?: boolean })[] = [
      { header: t.tracing.colDate,         value: tx => tx.txDate },
      { header: t.tracing.colType,         value: tx => tx.txType },
      { header: t.tracing.detailTxNo,      value: tx => tx.txNo ?? "" },
      { header: t.tracing.detailRefTxNo,   value: tx => tx.refTxNo ?? "" },
      { header: t.tracing.detailPartner,   value: tx => tx.partnerName || "" },
      { header: t.tracing.detailReason,    value: tx => tx.reasonName || "" },
      // 화면과 같은 기준의 부호: 재고 증가 유형이면 +, 그 외 −
      { header: t.tracing.detailQty,       value: tx => STOCK_PLUS_TYPES.includes(tx.txType) ? tx.qty : -tx.qty },
      { header: t.tracing.detailUnitPrice, value: tx => tx.unitPrice ?? "", money: true },
      { header: t.tracing.detailCurrency,  value: tx => tx.currency,         money: true },
      { header: t.tracing.detailLocation,  value: tx => tx.locationName || "" },
      { header: t.tracing.detailBarcode,   value: tx => tx.barcodeCode || "" },
      { header: t.tracing.xlsxPurity,      value: tx => tx.purity ?? "", numFmt: purityNumFmt },
      { header: t.tracing.detailManager,   value: tx => tx.userName || "" },
      { header: t.tracing.detailMemo,      value: tx => tx.memo || "" },
    ];
    exportXLSXSheets(
      [buildSheet("재고추적", columns.filter(c => !(isEmployee && c.money)), txHistory)],
      selectedItem
        ? `재고추적_${selectedItem.itemCode}_${kstToday()}.xlsx`
        : `재고추적_${kstToday()}.xlsx`,
    );
  };
  const [loading, setLoading]               = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [searched, setSearched]             = useState(false);
  const [selectedTx, setSelectedTx]         = useState<TxRecord | null>(null);

  const handleSearch = async () => {
    const q = query.trim();
    if (!q) return;
    setLoading(true);
    setSelectedItem(null);
    setTxHistory([]);
    setSearched(true);
    try {
      const res = await fetch(`/api/inventory/trace?query=${encodeURIComponent(q)}&searchType=${encodeURIComponent(searchType)}`);
      const data = await res.json();
      setResults(Array.isArray(data) ? data : []);
    } catch {
      setResults([]);
    } finally {
      setLoading(false);
    }
  };

  const handleSelectItem = async (item: SearchResult, barcodeId: number | null = null) => {
    setSelectedItem(item);
    setSelectedBarcodeId(barcodeId);
    setHistoryLoading(true);
    try {
      const url = `/api/inventory/trace/${item.itemId}${barcodeId ? `?barcodeId=${barcodeId}` : ""}`;
      const res = await fetch(url);
      const data = await res.json();
      setTxHistory(Array.isArray(data) ? data : []);
    } catch {
      setTxHistory([]);
    } finally {
      setHistoryLoading(false);
    }
  };

  const handleBarcodeFilter = (barcodeId: number | null) => {
    if (!selectedItem) return;
    handleSelectItem(selectedItem, barcodeId);
  };

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">{t.nav.tracing}</h1>
        <p className="text-sm text-gray-500 mt-1">{t.tracing.subtitle}</p>
      </div>

      {/* 검색창 */}
      <div className="bg-white rounded-2xl border border-gray-100 p-5">
        <div className="flex gap-2">
          <select
            value={searchType}
            onChange={e => setSearchType(e.target.value)}
            className="px-3 py-2.5 border border-gray-200 rounded-xl text-sm text-gray-700 focus:ring-2 focus:ring-blue-500 outline-none bg-white shrink-0"
          >
            <option value="전체">{t.tracing.sfAll}</option>
            <option value="품목코드">{t.tracing.sfItemCode}</option>
            <option value="품목명">{t.tracing.sfItemName}</option>
            <option value="바코드">{t.tracing.sfBarcode}</option>
          </select>
          <div className="relative flex-1">
            <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              type="text"
              value={query}
              onChange={e => setQuery(searchType === '바코드' ? normalizeBarcodeInput(e.target.value) : e.target.value)}
              onKeyDown={e => e.key === "Enter" && handleSearch()}
              placeholder={t.tracing.searchPlaceholder}
              className="w-full pl-10 pr-4 py-2.5 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 outline-none"
            />
          </div>
          <button
            onClick={handleSearch}
            disabled={loading}
            className="px-5 py-2.5 bg-blue-500 text-white rounded-xl text-sm font-semibold hover:bg-blue-600 disabled:opacity-60 flex items-center gap-2"
          >
            {loading ? <Loader2 size={15} className="animate-spin" /> : <Search size={15} />}
            {t.tracing.searchBtn}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-5 gap-5 items-start">
        {/* 검색 결과 목록 */}
        <div className="lg:col-span-2 space-y-3">
          {loading ? (
            <div className="flex items-center justify-center py-16 bg-white rounded-2xl border border-gray-100">
              <Loader2 size={22} className="animate-spin text-blue-500" />
            </div>
          ) : !searched ? (
            <div className="flex flex-col items-center justify-center py-16 bg-white rounded-2xl border border-gray-100 space-y-2">
              <Search size={28} className="text-gray-200" />
              <p className="text-sm text-gray-400">{t.tracing.enterSearch}</p>
            </div>
          ) : results.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-16 bg-white rounded-2xl border border-gray-100 space-y-2">
              <Search size={28} className="text-gray-200" />
              <p className="text-sm text-gray-500 font-medium">{t.tracing.noResults}</p>
              <p className="text-xs text-gray-400">{t.tracing.noResultsHint}</p>
            </div>
          ) : results.map(item => (
            <button
              key={item.itemId}
              onClick={() => handleSelectItem(
                item,
                searchType === "바코드" && item.barcodes.length === 1
                  ? item.barcodes[0].id
                  : null
              )}
              className={`w-full text-left bg-white rounded-2xl border transition-all p-4 space-y-3 hover:border-blue-400 hover:shadow-sm ${
                selectedItem?.itemId === item.itemId ? "border-blue-500 shadow-sm ring-1 ring-blue-200" : "border-gray-100"
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-semibold text-gray-900 truncate">{item.itemName}</p>
                  {item.specSummary && (
                    <p className="text-[11px] mt-0.5 text-gray-400">
                      {item.specSummary}
                    </p>
                  )}
                  <p className="text-xs font-mono text-gray-500 mt-0.5">{item.itemCode}</p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${CATEGORY_COLORS[item.category] || "bg-gray-100 text-gray-600"}`}>
                    {item.category}
                  </span>
                  <ChevronRight size={14} className="text-gray-300" />
                </div>
              </div>

              <div className="flex items-center gap-3 text-xs">
                <span className="flex items-center gap-1 text-blue-600">
                  <ArrowDownCircle size={12} />{t.tracing.inboundLabel} {item.txCount.inbound}{t.tracing.countUnit}
                </span>
                <span className="flex items-center gap-1 text-rose-500">
                  <ArrowUpCircle size={12} />{t.tracing.outboundLabel} {item.txCount.outbound}{t.tracing.countUnit}
                </span>
                <span className="flex items-center gap-1 text-amber-600">
                  <Share2 size={12} />{t.tracing.disburseLabel} {item.txCount.disburse}{t.tracing.countUnit}
                </span>
                {!!item.txCount.using && (
                  <span className="flex items-center gap-1 text-teal-600">
                    <PlayCircle size={12} />{t.tracing.usingLabel} {item.txCount.using}{t.tracing.countUnit}
                  </span>
                )}
                {!!item.txCount.disposal && (
                  <span className="flex items-center gap-1 text-gray-500">
                    <Trash2 size={12} />{t.tracing.disposeLabel} {item.txCount.disposal}{t.tracing.countUnit}
                  </span>
                )}
                {!!item.txCount.moveOut && (
                  <span className="flex items-center gap-1 text-violet-600">
                    <ArrowUpCircle size={12} />{t.tracing.moveOutLabel} {item.txCount.moveOut}{t.tracing.countUnit}
                  </span>
                )}
                {!!item.txCount.moveIn && (
                  <span className="flex items-center gap-1 text-violet-500">
                    <ArrowDownCircle size={12} />{t.tracing.moveInLabel} {item.txCount.moveIn}{t.tracing.countUnit}
                  </span>
                )}
                <span className="ml-auto font-semibold text-emerald-700">
                  {t.tracing.stockLabel} {item.currentQty}{t.tracing.qtyUnit}
                </span>
              </div>

              {item.barcodes.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {item.barcodes.slice(0, 5).map(b => (
                    <span key={b.id} className="inline-flex items-center gap-0.5 text-[10px] font-mono px-1.5 py-0.5 bg-gray-100 text-gray-600 rounded">
                      <Tag size={9} />{b.code}
                    </span>
                  ))}
                  {item.barcodes.length > 5 && (
                    <span className="text-[10px] text-gray-400 px-1.5 py-0.5">{t.tracing.moreLabel(item.barcodes.length - 5)}</span>
                  )}
                </div>
              )}
            </button>
          ))}
        </div>

        {/* 상세 이력 */}
        <div className="lg:col-span-3">
          {!selectedItem ? (
            <div className="flex items-center justify-center py-24 bg-white rounded-2xl border border-gray-100">
              <div className="text-center space-y-2">
                <Search size={28} className="text-gray-200 mx-auto" />
                <p className="text-sm text-gray-400">{t.tracing.selectItem}</p>
              </div>
            </div>
          ) : (
            <div className="bg-white rounded-2xl border border-gray-100 overflow-hidden">
              {/* 헤더 */}
              <div className="px-5 py-4 border-b border-gray-100 space-y-3">
                <div>
                  <p className="text-base font-bold text-gray-900">{selectedItem.itemName}</p>
                  <p className="text-xs font-mono text-gray-400">{selectedItem.itemCode}</p>
                </div>
                {/* 바코드 필터 */}
                {selectedItem.barcodes.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      onClick={() => handleBarcodeFilter(null)}
                      className={`text-xs px-2.5 py-1 rounded-full border transition-colors ${
                        selectedBarcodeId === null
                          ? "bg-blue-600 text-white border-blue-600"
                          : "bg-white text-gray-600 border-gray-300 hover:border-blue-400"
                      }`}
                    >
                      {t.tracing.barcodeAll}
                    </button>
                    {selectedItem.barcodes.map(b => (
                      <button
                        key={b.id}
                        onClick={() => handleBarcodeFilter(b.id)}
                        className={`text-xs font-mono px-2.5 py-1 rounded-full border transition-colors ${
                          selectedBarcodeId === b.id
                            ? "bg-blue-600 text-white border-blue-600"
                            : "bg-white text-gray-600 border-gray-300 hover:border-blue-400"
                        }`}
                      >
                        {barcodeWithPurity(b.code, b.purity)}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* 이력 타임라인 */}
              {historyLoading ? (
                <div className="flex items-center justify-center py-16">
                  <Loader2 size={20} className="animate-spin text-blue-500" />
                </div>
              ) : txHistory.length === 0 ? (
                <div className="flex items-center justify-center py-16">
                  <p className="text-sm text-gray-400">{t.tracing.noHistory}</p>
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="bg-gray-50 border-b border-gray-100">
                        <th className="text-left text-xs font-semibold text-gray-500 px-4 py-3 whitespace-nowrap">{t.tracing.colDate}</th>
                        <th className="text-left text-xs font-semibold text-gray-500 px-4 py-3 whitespace-nowrap">{t.tracing.colType}</th>
                        <th className="text-left text-xs font-semibold text-gray-500 px-4 py-3 whitespace-nowrap">{t.tracing.colTxNo}</th>
                        <th className="text-left text-xs font-semibold text-gray-500 px-4 py-3 whitespace-nowrap">{t.tracing.colPartnerReason}</th>
                        <th className="text-right text-xs font-semibold text-gray-500 px-4 py-3 whitespace-nowrap">{t.tracing.colQty}</th>
                        {!isEmployee && <th className="text-right text-xs font-semibold text-gray-500 px-4 py-3 whitespace-nowrap">{t.tracing.colUnitPrice}</th>}
                        <th className="text-left text-xs font-semibold text-gray-500 px-4 py-3 whitespace-nowrap">{t.tracing.colBarcode}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {txHistory.map(tx => (
                        <tr key={tx.id} onClick={() => setSelectedTx(tx)} className="border-b border-gray-50 hover:bg-blue-50/30 cursor-pointer">
                          <td className="px-4 py-3 text-xs text-gray-500 whitespace-nowrap">{tx.txDate}</td>
                          <td className="px-4 py-3 whitespace-nowrap">
                            <span className={`inline-flex items-center gap-1 text-xs font-semibold px-2 py-0.5 rounded-lg border ${TYPE_STYLE[tx.txType] ?? "bg-gray-50 text-gray-600 border-gray-200"}`}>
                              <span className={`w-1.5 h-1.5 rounded-full ${TYPE_DOT[tx.txType] ?? "bg-gray-400"}`} />
                              {tx.txType}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-xs font-mono text-gray-600 whitespace-nowrap">
                            {tx.txNo ? `#${tx.txNo}` : "-"}
                            {tx.refTxNo && <span className="text-gray-400 ml-1">↳{tx.refTxNo}</span>}
                          </td>
                          <td className="px-4 py-3 text-xs text-gray-700 max-w-[160px] truncate">
                            {tx.partnerName || tx.reasonName || tx.memo || "-"}
                          </td>
                          <td className="px-4 py-3 text-sm font-semibold text-right whitespace-nowrap">
                            {/* 이동입고도 재고가 늘어난다 — 문자열 비교 대신 가산 유형 집합으로 판정 */}
                            <span className={STOCK_PLUS_TYPES.includes(tx.txType) ? "text-blue-600" : "text-rose-600"}>
                              {STOCK_PLUS_TYPES.includes(tx.txType) ? "+" : "-"}{tx.qty.toLocaleString()}
                            </span>
                          </td>
                          {!isEmployee && (
                          <td className="px-4 py-3 text-xs text-right text-gray-600 whitespace-nowrap">
                            {tx.unitPrice != null
                              ? tx.currency === "USD"
                                ? `$${tx.unitPrice.toLocaleString()}`
                                : `₩${tx.unitPrice.toLocaleString()}`
                              : "-"}
                          </td>
                          )}
                          <td className="px-4 py-3 text-xs font-mono text-gray-400 whitespace-nowrap">
                            {tx.barcodeCode ? barcodeWithPurity(tx.barcodeCode, tx.purity) : "-"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {/* 요약 */}
              {txHistory.length > 0 && (
                <div className="px-5 py-3 border-t border-gray-100 bg-gray-50/50 flex items-center gap-4 text-xs text-gray-500">
                  <span>{t.tracing.summaryTotal} {txHistory.length}{t.tracing.countUnit}</span>
                  <button onClick={handleExportCSV} disabled={!txHistory || txHistory.length === 0}
                    className="flex items-center gap-1.5 px-3 py-2 text-sm font-medium bg-white border border-gray-200 text-gray-600 rounded-xl hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors">
                    <Download size={15} />Excel
                  </button>
                  {/* 합계는 재고 증감 기준이다. 이동입고는 입고 쪽, 이동출고는 출고 쪽에
                      포함돼야 화면 합계와 실제 보유수량 변화가 맞는다.
                      사용중/폐기는 위 검색 결과 카드와 같이 있을 때만 노출한다. */}
                  {(() => {
                    const sum = (types: string[]) =>
                      txHistory.filter(tx => types.includes(tx.txType)).reduce((s, tx) => s + tx.qty, 0);
                    const inbound  = sum(STOCK_PLUS_TYPES);
                    const outbound = sum(["출고", MOVE_OUT]);
                    const disburse = sum(["불출"]);
                    const using    = sum(["사용중"]);
                    const disposal = sum(["폐기"]);
                    return (
                      <>
                        <span className="text-blue-600">{t.tracing.inboundLabel} {inbound.toLocaleString()}</span>
                        <span className="text-rose-500">{t.tracing.outboundLabel} {outbound.toLocaleString()}</span>
                        <span className="text-amber-600">{t.tracing.disburseLabel} {disburse.toLocaleString()}</span>
                        {using > 0 && <span className="text-teal-600">{t.tracing.usingLabel} {using.toLocaleString()}</span>}
                        {disposal > 0 && <span className="text-gray-500">{t.tracing.disposeLabel} {disposal.toLocaleString()}</span>}
                      </>
                    );
                  })()}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      {/* 거래 상세 팝업 */}
      {selectedTx && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setSelectedTx(null)}>
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md p-6 space-y-4" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className={`inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-1 rounded-lg border ${TYPE_STYLE[selectedTx.txType] ?? "bg-gray-50 text-gray-600 border-gray-200"}`}>
                  <span className={`w-1.5 h-1.5 rounded-full ${TYPE_DOT[selectedTx.txType] ?? "bg-gray-400"}`} />
                  {selectedTx.txType}
                </span>
                <span className="text-sm font-semibold text-gray-800">{selectedTx.txDate}</span>
              </div>
              <button onClick={() => setSelectedTx(null)} className="text-gray-400 hover:text-gray-600">
                <X size={18} />
              </button>
            </div>
            <div className="divide-y divide-gray-100 text-sm">
              {[
                { label: t.tracing.detailTxNo,      value: selectedTx.txNo ? `#${selectedTx.txNo}` : "-" },
                { label: t.tracing.detailRefTxNo,   value: selectedTx.refTxNo || "-" },
                { label: t.tracing.detailQty,        value: `${STOCK_PLUS_TYPES.includes(selectedTx.txType) ? "+" : "-"}${selectedTx.qty.toLocaleString()}` },
                ...(isEmployee ? [] : [{ label: t.tracing.detailUnitPrice, value: selectedTx.unitPrice != null ? (selectedTx.currency === "USD" ? `$${selectedTx.unitPrice.toLocaleString()}` : `₩${selectedTx.unitPrice.toLocaleString()}`) : "-" }]),
                { label: t.tracing.detailPartner,    value: selectedTx.partnerName || "-" },
                { label: t.tracing.detailReason,     value: selectedTx.reasonName || "-" },
                { label: t.tracing.detailLocation,   value: selectedTx.locationName || "-" },
                { label: t.tracing.detailBarcode,    value: selectedTx.barcodeCode || "-" },
                ...(selectedTx.purity != null ? [{ label: t.tracing.detailPurity, value: formatPurity(selectedTx.purity) ?? "-" }] : []),
                { label: t.tracing.detailManager,    value: selectedTx.userName || "-" },
                { label: t.tracing.detailMemo,       value: selectedTx.memo || "-" },
              ].map(({ label, value }) => (
                <div key={label} className="flex items-start py-2 gap-3">
                  <span className="w-20 text-xs text-gray-400 shrink-0 pt-0.5">{label}</span>
                  <span className="text-gray-800 font-mono text-xs break-all">{value}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
