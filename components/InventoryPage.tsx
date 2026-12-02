"use client";

import { useState, useEffect, useCallback } from "react";
import { Search, Plus, Edit, Trash2, ArrowUpDown, ArrowDown, ArrowUp, ChevronDown, Loader2, X } from "lucide-react";
import { CATEGORIES, TYPES, TYPE_COLORS, CATEGORY_COLORS, formatPrice, formatQty, InventoryItem } from "@/lib/data";
import { useSession } from "next-auth/react";
import TransactionModal     from "./TransactionModal";
import EditTransactionModal from "./EditTransactionModal";
import CsvButton            from "@/components/CsvButton";
import DatePicker           from "./DatePicker";
import { useT } from "@/lib/i18n";
import { buildSheet, exportXLSXSheets } from "@/lib/xlsxUtils";
import type { XlsxColumn } from "@/lib/xlsxUtils";
import { formatKstDateTime, kstToday } from "@/lib/kst";
import { TARGET_CATEGORY, formatPurity, purityNumFmt } from "@/lib/targetPurity";

interface LocationOption { id: number; name: string; }
interface BlockedDeleteInfo {
  error: string;
  reason: string;
  currentStatus: string | null;
  suggestion: string;
}

/** 정렬 헤더 아이콘 — 렌더 밖에 선언 (렌더 중 컴포넌트 생성 금지) */
function SortIcon({ field, sortField, sortDir }: { field: string; sortField: string; sortDir: "asc" | "desc" }) {
  if (sortField !== field) return <ArrowUpDown size={14} className="text-gray-300" />;
  return sortDir === "asc" ? <ArrowUp size={14} className="text-blue-500" /> : <ArrowDown size={14} className="text-blue-500" />;
}

const SEARCH_FIELDS_KO = ["전체", "품목명", "품목코드", "바코드", "거래처", "품목스펙", "순도"];

interface InventoryQuery {
  search: string; searchField: string; exactMatch: boolean;
  typeFilter: string; categoryFilter: string;
  startDate: string; endDate: string; locationFilter: number | "";
  sortField: string; sortDir: "asc" | "desc";
}

/** 목록 조회와 엑셀 내보내기가 같은 조건(검색·구분·품목군·기간·위치·정렬)을 쓰도록 한 곳에서 만든다 */
function buildInventoryParams(q: InventoryQuery): URLSearchParams {
  const params = new URLSearchParams();
  if (q.search)                 params.set("search", q.search);
  if (q.search && q.searchField !== "전체") params.set("searchField", q.searchField);
  if (q.search && q.exactMatch) params.set("exact", "true");
  if (q.typeFilter !== "전체")     params.set("type", q.typeFilter);
  if (q.categoryFilter !== "전체") params.set("category", q.categoryFilter);
  if (q.startDate) params.set("startDate", q.startDate);
  if (q.endDate)   params.set("endDate",   q.endDate);
  if (q.locationFilter !== "") params.set("locationId", String(q.locationFilter));
  params.set("sortField", q.sortField);
  params.set("sortDir",   q.sortDir);
  return params;
}

interface InventoryPageProps {
  initialTypeFilter?: string;
  initialStartDate?: string;
  initialEndDate?: string;
  onFilterApplied?: () => void;
}

export default function InventoryPage({
  initialTypeFilter,
  initialStartDate,
  initialEndDate,
  onFilterApplied,
}: InventoryPageProps = {}) {
  const { data: session } = useSession();
  const isEmployee = (session?.user as any)?.role === "employee";

  const [items, setItems]               = useState<InventoryItem[]>([]);
  const [loading, setLoading]           = useState(true);
  const [search, setSearch]             = useState("");
  const [searchField, setSearchField]   = useState("전체");
  const [exactMatch, setExactMatch]     = useState(false);
  const [typeFilter, setTypeFilter]     = useState(initialTypeFilter ?? "전체");
  const [categoryFilter, setCategoryFilter] = useState("전체");
  const [startDate, setStartDate]           = useState(initialStartDate ?? "");
  const [endDate, setEndDate]               = useState(initialEndDate ?? "");
  const [locationFilter, setLocationFilter] = useState<number | "">("");
  const [locationOptions, setLocationOptions] = useState<LocationOption[]>([]);
  const [modalOpen, setModalOpen]       = useState(false);
  const [sortField, setSortField]       = useState("date");
  const [sortDir, setSortDir]           = useState<"asc" | "desc">("desc");
  const [showFilters, setShowFilters]   = useState(false);
  const [editItem, setEditItem]         = useState<InventoryItem | null>(null);
  const [toast, setToast]               = useState("");
  const [exchangeRate, setExchangeRate] = useState<number | null>(null);
  const [page, setPage]                 = useState(1);
  const [limit, setLimit]               = useState(50);
  const [total, setTotal]               = useState(0);
  const [hoveredId, setHoveredId]       = useState<number | null>(null);
  const [blockedDelete, setBlockedDelete] = useState<BlockedDeleteInfo | null>(null);

  const { t, lang } = useT();

  // 검색 필드: value는 API용 한국어 유지, 표시 레이블만 번역
  const SEARCH_FIELD_MAP: Record<string, string> = {
    "전체": t.inventory.sfAll,
    "품목명": t.inventory.sfItemName,
    "품목코드": t.inventory.sfItemCode,
    "바코드": t.inventory.sfBarcode,
    "거래처": t.inventory.sfPartner,
    "품목스펙": t.inventory.sfItemSpec,
    "순도": t.inventory.sfPurity,
  };

  // 구분 필터 표시 레이블 맵 (value는 한국어 유지)
  const TYPE_LABEL_MAP: Record<string, string> = {
    "전체": t.inventory.typeAll,
    "입고": t.inventory.typeIn,
    "출고": t.inventory.typeOut,
    "불출": t.inventory.typeDis,
    "사용중": t.inventory.typeUsing,
    "폐기": t.inventory.typeDispose,
    "이동": t.inventory.typeMove,
    "이동출고": t.inventory.typeMoveOut,
    "이동입고": t.inventory.typeMoveIn,
  };

  // 품목군 필터 표시 레이블 맵 (value는 한국어 유지)
  const CAT_LABEL_MAP: Record<string, string> = {
    "전체": t.inventory.catAll,
    "웨이퍼": t.inventory.catWafer,
    "타겟": t.inventory.catTarget,
    "ALD Canister": t.inventory.catAldCanister,
    "가스": t.inventory.catGas,
    "기자재/소모품": t.inventory.catEquip,
  };

  const fetchData = useCallback(async () => {
    setLoading(true);
    try {
      const params = buildInventoryParams({
        search, searchField, exactMatch, typeFilter, categoryFilter,
        startDate, endDate, locationFilter, sortField, sortDir,
      });
      params.set("page",  String(page));
      params.set("limit", String(limit));
      const res = await fetch(`/api/inventory?${params}`);
      if (!res.ok) throw new Error("조회 실패");
      const json = await res.json();
      setItems(json.data);
      setTotal(json.total);
    } catch { setToast(t.common.loadFail); setTimeout(() => setToast(""), 3000); }
    finally { setLoading(false); }
  }, [search, searchField, exactMatch, typeFilter, categoryFilter, startDate, endDate, locationFilter, page, limit, sortField, sortDir, t]);

  useEffect(() => {
    const timer = setTimeout(fetchData, 300);
    return () => clearTimeout(timer);
  }, [fetchData]);

  // 초기 필터 적용 후 부모에 콜백 (마운트 시 1회)
  useEffect(() => {
    if (initialTypeFilter || initialStartDate) {
      onFilterApplied?.();
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    fetch("/api/exchange-rate")
      .then(r => r.json())
      .then(data => setExchangeRate(data.rate))
      .catch(() => setExchangeRate(1400));
  }, []);

  useEffect(() => {
    fetch("/api/locations")
      .then(r => r.json())
      .then((locs: LocationOption[]) => {
        setLocationOptions(locs.filter(l => l.id === 1 || l.id === 2));
      })
      .catch(console.error);
  }, []);

  const handleSort = (field: string) => {
    if (sortField === field) setSortDir(sortDir === "asc" ? "desc" : "asc");
    else { setSortField(field); setSortDir("desc"); }
    setPage(1);
  };

  const handleDelete = async (id: number) => {
    if (!confirm(t.inventory.deleteConfirm)) return;
    try {
      const res = await fetch(`/api/inventory?id=${id}`, { method: "DELETE" });
      if (res.ok) {
        const d = await res.json().catch(() => ({}));
        fetchData();
        setToast(d?.message || t.inventory.deleted);
        setTimeout(() => setToast(""), 5000);
        return;
      }
      const d = await res.json();
      // 상태 복원이 불가능해 서버가 막은 경우 — 토스트로는 사유가 전달되지 않으므로 모달로 안내
      if (res.status === 409 && d?.blocked) {
        setBlockedDelete({
          error:         d.error || "",
          reason:        d.reason || "",
          currentStatus: d.currentStatus ?? null,
          suggestion:    d.suggestion || "",
        });
        return;
      }
      setToast(d.error || t.common.saveFail); setTimeout(() => setToast(""), 3000);
    } catch { setToast(t.common.networkError); setTimeout(() => setToast(""), 3000); }
  };

  // ── 엑셀 내보내기 — 현재 페이지가 아니라 같은 조건의 전체 건 ─────────
  const handleExport = async () => {
    if (items.length === 0) { setToast(t.inventory.noExportData); setTimeout(() => setToast(""), 3000); return; }
    try {
      const params = buildInventoryParams({
        search, searchField, exactMatch, typeFilter, categoryFilter,
        startDate, endDate, locationFilter, sortField, sortDir,
      });
      params.set("all", "true");
      const res = await fetch(`/api/inventory?${params}`);
      if (!res.ok) throw new Error("조회 실패");
      const rows: InventoryItem[] = (await res.json()).data ?? [];

      // 화면처럼 USD 는 등록시 환율로 원화 환산 (환율 없으면 빈칸)
      const krwAtEntry = (i: InventoryItem) =>
        i.amount == null ? ""
        : i.currency === "USD" ? (i.exchangeRateAtEntry ? Math.round(i.amount * i.exchangeRateAtEntry) : "")
        : i.amount;
      const h = t.inventory.csvHeaders;
      // money: 직원(employee)에게는 화면처럼 감추는 금액 관련 열
      const columns: (XlsxColumn<InventoryItem> & { money?: boolean })[] = [
        { header: h.txNo,        value: i => i.txNo || "" },
        { header: h.id,          value: i => i.id },
        { header: h.date,        value: i => i.date },
        { header: h.type,        value: i => i.type },
        { header: h.category,    value: i => i.category },
        { header: h.code,        value: i => i.code },
        { header: h.name,        value: i => i.name },
        { header: h.purity,      value: i => i.category === TARGET_CATEGORY && i.purity != null ? i.purity : "", numFmt: purityNumFmt },
        { header: h.qty,         value: i => i.qty },
        { header: h.price,       value: i => i.price,                      money: true },
        { header: h.amount,      value: i => i.amount,                     money: true },
        { header: h.currency,    value: i => i.currency,                   money: true },
        { header: h.rateAtEntry, value: i => i.exchangeRateAtEntry ?? "",  money: true },
        { header: h.krwAtEntry,  value: krwAtEntry,                        money: true },
        { header: h.location,    value: i => i.location },
        { header: h.partner,     value: i => i.partner },
        { header: h.reason,      value: i => i.txReason ?? "" },
        { header: h.user,        value: i => i.userName ?? "" },
        { header: h.barcode,     value: i => i.barcode },
        { header: h.barcodeMemo, value: i => i.barcodeMemo ?? "" },
        { header: h.refTxNo,     value: i => i.refTxNo ?? "" },
        { header: h.itemSpec,    value: i => i.itemSpec ?? "" },
        { header: h.memo,        value: i => i.memo },
        { header: h.createdAt,   value: i => i.createdAt ? formatKstDateTime(i.createdAt, { seconds: true }) : "" },
      ];
      exportXLSXSheets(
        [buildSheet("재고관리", columns.filter(c => !(isEmployee && c.money)), rows)],
        `${t.inventory.csvFilename}_${kstToday()}.xlsx`,
      );
    } catch { setToast(t.common.exportFail); setTimeout(() => setToast(""), 3000); }
  };

  // 타겟 탭에서만 순도 열 표시 (이름 아래 순도 줄은 숨겨 중복 방지)
  const isTargetTab = categoryFilter === TARGET_CATEGORY;


  return (
    <div className="space-y-4 sm:space-y-5">
      {/* 삭제 차단 안내 모달 (상태 복원 불가) */}
      {blockedDelete && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center p-4 bg-black/50">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm p-5">
            <div className="flex items-center justify-between mb-4">
              <h3 className="font-bold text-rose-600">{t.inventory.deleteBlockedTitle}</h3>
              <button onClick={() => setBlockedDelete(null)} className="p-1 rounded hover:bg-gray-100">
                <X size={18} />
              </button>
            </div>
            <p className="text-sm text-rose-700 bg-rose-50 px-3 py-2 rounded-xl mb-3">
              {blockedDelete.error}
            </p>
            {blockedDelete.reason && (
              <p className="text-sm text-gray-700 mb-2">{blockedDelete.reason}</p>
            )}
            {blockedDelete.currentStatus && (
              <div className="flex items-center justify-between text-sm px-3 py-1.5 bg-gray-50 rounded-lg mb-3">
                <span className="text-gray-600">{t.inventory.deleteBlockedStatus}</span>
                <span className="font-semibold text-gray-900">{blockedDelete.currentStatus}</span>
              </div>
            )}
            <p className="text-xs text-gray-500 mb-4">{blockedDelete.suggestion}</p>
            <button
              onClick={() => setBlockedDelete(null)}
              className="w-full py-2 bg-gray-100 text-gray-700 rounded-lg font-medium hover:bg-gray-200"
            >
              {t.common.close}
            </button>
          </div>
        </div>
      )}

      {/* 토스트 */}
      {toast && (
        <div className="fixed bottom-6 right-6 z-50 bg-gray-900 text-white text-sm font-medium px-5 py-3 rounded-xl shadow-lg">
          {toast}
        </div>
      )}

      {/* 헤더 */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-gray-900">{t.nav.inventory}</h1>
          <p className="text-sm text-gray-500 mt-0.5">{t.inventory.subtitle}</p>
        </div>
        <div className="flex gap-2">
          <CsvButton onClick={handleExport} disabled={items.length === 0} />
          <button onClick={() => setModalOpen(true)}
            className="flex items-center gap-2 px-3 sm:px-4 py-2 sm:py-2.5 text-sm font-bold text-white bg-blue-500 rounded-xl hover:bg-blue-600 shadow-sm">
            <Plus size={16} />{t.inventory.newRecord}
          </button>
        </div>
      </div>

      {/* 필터 */}
      <div className="bg-white rounded-2xl border border-gray-100 p-3 sm:p-4 space-y-3">
        <div className="flex gap-2">
          <div className="relative flex-1 flex gap-2">
            <select value={searchField} onChange={e => { setSearchField(e.target.value); setSearch(""); setPage(1); }}
              className="px-3 py-2.5 border border-gray-200 rounded-xl text-sm bg-white outline-none focus:ring-2 focus:ring-blue-500 shrink-0 text-gray-600">
              {SEARCH_FIELDS_KO.map(f => (
                <option key={f} value={f}>{SEARCH_FIELD_MAP[f] || f}</option>
              ))}
            </select>
            <div className="relative flex-1">
              <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-400" />
              <input type="text"
                placeholder={
                  searchField === "전체" ? t.inventory.searchAll :
                  searchField === "바코드" ? t.inventory.searchBarcode :
                  `${SEARCH_FIELD_MAP[searchField] || searchField}${t.inventory.searchSuffix}`
                }
                value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }}
                className="w-full pl-10 pr-4 py-2.5 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none" />
            </div>
            <label className="flex items-center gap-1.5 text-xs text-gray-600 cursor-pointer shrink-0 whitespace-nowrap">
              <input type="checkbox" checked={exactMatch}
                onChange={e => { setExactMatch(e.target.checked); setPage(1); }}
                className="rounded" />
              {t.inventory.exactMatch}
            </label>
          </div>
          <button onClick={() => setShowFilters(!showFilters)}
            className="sm:hidden flex items-center gap-1 px-3 py-2.5 bg-gray-50 text-gray-600 rounded-xl text-sm font-medium">
            {t.inventory.filter} <ChevronDown size={14} className={`transition-transform ${showFilters ? "rotate-180" : ""}`} />
          </button>
        </div>
        <div className={`flex-wrap gap-2 ${showFilters ? "flex" : "hidden"} sm:flex`}>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-gray-500 font-medium shrink-0">{t.inventory.dateLabel}</span>
            <DatePicker
              value={startDate}
              onChange={val => { setStartDate(val); setPage(1); }}
              placeholder={t.inventory.startDate}
            />
            <span className="text-xs text-gray-400">~</span>
            <DatePicker
              value={endDate}
              onChange={val => { setEndDate(val); setPage(1); }}
              placeholder={t.inventory.endDate}
            />
            {(startDate || endDate) && (
              <button
                onClick={() => { setStartDate(""); setEndDate(""); setPage(1); }}
                className="text-xs text-gray-400 hover:text-gray-600 underline"
              >
                {t.common.reset}
              </button>
            )}
            <select
              value={locationFilter}
              onChange={e => { setLocationFilter(e.target.value === "" ? "" : Number(e.target.value)); setPage(1); }}
              className="px-3 py-2 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 outline-none bg-white"
            >
              <option value="">{t.inventory.allLocations}</option>
              {locationOptions.map(loc => (
                <option key={loc.id} value={loc.id}>{loc.name}</option>
              ))}
            </select>
          </div>
          <div className="flex items-center gap-1 bg-gray-50 rounded-xl p-1 overflow-x-auto">
            {TYPES.map((type) => (
              <button key={type} onClick={() => { setTypeFilter(type); setPage(1); }}
                className={`px-2.5 sm:px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${typeFilter === type ? "bg-white text-gray-900 shadow-sm" : "text-gray-500"}`}>
                {TYPE_LABEL_MAP[type] || type}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1 bg-gray-50 rounded-xl p-1 overflow-x-auto">
            {CATEGORIES.map((cat) => (
              <button key={cat} onClick={() => {
                setCategoryFilter(cat); setPage(1);
                // 순도 정렬은 타겟 탭 전용 — 벗어나면 기본 정렬(날짜 내림차순)로
                if (cat !== TARGET_CATEGORY && sortField === "purity") { setSortField("date"); setSortDir("desc"); }
              }}
                className={`px-2.5 sm:px-3 py-1.5 rounded-lg text-xs font-semibold transition-all whitespace-nowrap ${categoryFilter === cat ? "bg-white text-gray-900 shadow-sm" : "text-gray-500"}`}>
                {CAT_LABEL_MAP[cat] || cat}
              </button>
            ))}
          </div>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center justify-center h-32">
          <Loader2 size={24} className="animate-spin text-blue-500" />
          <span className="ml-2 text-sm text-gray-500">{t.common.loading}</span>
        </div>
      ) : (
        <>
          {/* 데스크탑 테이블 */}
          <div className="hidden lg:block bg-white rounded-2xl border border-gray-100 overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="bg-gray-50 border-b border-gray-100">
                    <th className="text-left text-xs font-semibold text-gray-500 px-4 py-3">{t.inventory.colTxNo}</th>
                    <th className="text-left text-xs font-semibold text-gray-500 px-5 py-3 cursor-pointer" onClick={() => handleSort("id")}><div className="flex items-center gap-1">ID <SortIcon field="id" sortField={sortField} sortDir={sortDir} /></div></th>
                    <th className="text-left text-xs font-semibold text-gray-500 px-5 py-3 cursor-pointer" onClick={() => handleSort("date")}><div className="flex items-center gap-1">{t.inventory.colDate} <SortIcon field="date" sortField={sortField} sortDir={sortDir} /></div></th>
                    <th className="text-left text-xs font-semibold text-gray-500 px-5 py-3">{t.inventory.colType}</th>
                    <th className="text-left text-xs font-semibold text-gray-500 px-5 py-3">{t.inventory.colCategory}</th>
                    <th className="text-left text-xs font-semibold text-gray-500 px-5 py-3">{t.inventory.colBarcode}</th>
                    <th className="text-left text-xs font-semibold text-gray-500 px-5 py-3">{t.inventory.colItem}</th>
                    {isTargetTab && <th className="text-left text-xs font-semibold text-gray-500 px-5 py-3 cursor-pointer" onClick={() => handleSort("purity")}><div className="flex items-center gap-1">{t.inventory.colPurity} <SortIcon field="purity" sortField={sortField} sortDir={sortDir} /></div></th>}
                    <th className="text-right text-xs font-semibold text-gray-500 px-5 py-3 cursor-pointer" onClick={() => handleSort("qty")}><div className="flex items-center justify-end gap-1">{t.inventory.colQty} <SortIcon field="qty" sortField={sortField} sortDir={sortDir} /></div></th>
                    {!isEmployee && <th className="text-right text-xs font-semibold text-gray-500 px-5 py-3 cursor-pointer" onClick={() => handleSort("amount")}><div className="flex items-center justify-end gap-1">{t.inventory.colAmount} <SortIcon field="amount" sortField={sortField} sortDir={sortDir} /></div></th>}
                    <th className="text-left text-xs font-semibold text-gray-500 px-5 py-3">{t.inventory.colLocation}</th>
                    <th className="text-left text-xs font-semibold text-gray-500 px-5 py-3">{t.inventory.colPartner}</th>
                    <th className="text-left text-xs font-semibold text-gray-500 px-5 py-3">{t.inventory.colRegistrant}</th>
                    <th className="text-center text-xs font-semibold text-gray-500 px-5 py-3">{t.inventory.colAction}</th>
                  </tr>
                </thead>
                <tbody>
                  {items.length === 0 ? (
                    <tr><td colSpan={(isEmployee ? 12 : 13) + (isTargetTab ? 1 : 0)} className="px-5 py-12 text-center text-sm text-gray-400">{t.common.noData}</td></tr>
                  ) : items.map((item) => (
                    <tr key={item.id}
                      className="border-b border-gray-50 hover:bg-blue-50/30 transition-colors"
                      onMouseEnter={() => setHoveredId(item.id)}
                      onMouseLeave={() => setHoveredId(null)}>
                      <td className="px-4 py-3.5 text-sm font-mono font-semibold text-gray-700">{item.txNo || "-"}</td>
                      <td className="px-5 py-3.5 text-sm text-gray-500 font-mono">{item.id}</td>
                      <td className="px-5 py-3.5 text-sm text-gray-600">{item.date}</td>
                      <td className="px-5 py-3.5">
                        <span className={`inline-flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-lg whitespace-nowrap ${TYPE_COLORS[item.type]?.bg} ${TYPE_COLORS[item.type]?.text}`}>
                          <span className={`w-1.5 h-1.5 rounded-full ${TYPE_COLORS[item.type]?.dot}`} />{item.type}
                        </span>
                      </td>
                      <td className="px-5 py-3.5"><span className={`text-xs font-medium px-2 py-0.5 rounded-full whitespace-nowrap ${CATEGORY_COLORS[item.category] || ""}`}>{item.category}</span></td>
                      <td className="px-5 py-3.5 text-sm text-gray-500 font-mono">{item.barcode || "-"}</td>
                      <td className="px-5 py-3.5" title={item.itemSpec ?? undefined}>
                        <p className="text-sm font-medium text-gray-900">
                          {item.name}
                          {item.itemSpec && <span className="ml-1.5 text-[10px] text-violet-400 font-normal">ℹ</span>}
                        </p>
                        <p className="text-xs text-gray-400">{item.code}</p>
                        {item.itemSpecShort && !isTargetTab && (
                          <p className="text-[11px] text-gray-400">
                            {item.itemSpecShort}
                          </p>
                        )}
                      </td>
                      {isTargetTab && <td className="px-5 py-3.5 text-sm text-gray-600 whitespace-nowrap">{formatPurity(item.purity) ?? "-"}</td>}
                      <td className="px-5 py-3.5 text-sm text-right font-semibold text-gray-900">{formatQty(item.qty)}</td>
                      {!isEmployee && <td className="px-5 py-3.5 text-sm text-right text-gray-600">
                        {item.currency === "USD" ? (
                          <div>
                            <p className="text-gray-600">
                              {item.amount != null ? `$${item.amount.toLocaleString()}` : "-"}
                            </p>
                            {item.exchangeRateAtEntry && item.amount != null && (
                              <p className="text-xs text-gray-400 mt-0.5 whitespace-nowrap">
                                {t.inventory.rateAtEntry} ₩{Math.round(item.amount * item.exchangeRateAtEntry).toLocaleString()} ({item.exchangeRateAtEntry.toLocaleString()}{t.inventory.wonUnit})
                              </p>
                            )}
                            {exchangeRate && item.amount != null && (
                              <p className="text-xs text-gray-400 mt-0.5 whitespace-nowrap">
                                {t.inventory.rateCurrent} ₩{Math.round(item.amount * exchangeRate).toLocaleString()} ({exchangeRate.toLocaleString()}{t.inventory.wonUnit})
                              </p>
                            )}
                          </div>
                        ) : (
                          formatPrice(item.amount)
                        )}
                      </td>}
                      <td className="px-5 py-3.5 text-sm text-gray-600 whitespace-nowrap">{item.location || "-"}</td>
                      <td className="px-5 py-3.5 text-sm text-gray-600">{item.partner}</td>
                      <td className="px-5 py-3.5 text-sm text-gray-500">{item.userName ?? "-"}</td>
                      <td className="px-5 py-3.5">
                        <div className={`flex justify-center gap-1 transition-opacity ${hoveredId === item.id ? 'opacity-100' : 'opacity-0'}`}>
                          <button onClick={() => setEditItem(item)} className="p-1.5 rounded-lg hover:bg-blue-100 text-gray-400 hover:text-blue-600" title="수정"><Edit size={15} /></button>
                          <button onClick={() => handleDelete(item.id)} className="p-1.5 rounded-lg hover:bg-rose-100 text-gray-400 hover:text-rose-600" title="삭제"><Trash2 size={15} /></button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="px-5 py-3 border-t border-gray-100 bg-gray-50 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <p className="text-xs text-gray-500">{t.inventory.totalCount} <span className="font-semibold text-gray-700">{total}{t.inventory.countUnit}</span></p>
                <select
                  value={limit}
                  onChange={e => { setLimit(Number(e.target.value)); setPage(1); }}
                  className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white outline-none"
                >
                  <option value={20}>{t.inventory.perPage(20)}</option>
                  <option value={50}>{t.inventory.perPage(50)}</option>
                  <option value={100}>{t.inventory.perPage(100)}</option>
                  <option value={200}>{t.inventory.perPage(200)}</option>
                </select>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setPage(p => Math.max(1, p - 1))}
                  disabled={page <= 1}
                  className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed"
                >{t.common.prev}</button>
                <span className="text-xs text-gray-500 min-w-[80px] text-center">
                  {page} / {Math.ceil(total / limit) || 1}
                </span>
                <button
                  onClick={() => setPage(p => Math.min(Math.ceil(total / limit), p + 1))}
                  disabled={page >= Math.ceil(total / limit)}
                  className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed"
                >{t.common.next}</button>
              </div>
              {!isEmployee && <p className="text-xs text-gray-400">{t.inventory.sum}: <span className="font-semibold text-gray-600">{formatPrice(items.filter(i => i.currency !== "USD").reduce((s, i) => s + (i.amount ?? 0), 0))}</span></p>}
            </div>
          </div>

          {/* 모바일 카드 */}
          <div className="lg:hidden space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-3">
                <p className="text-xs text-gray-500">{t.inventory.totalCount} <span className="font-semibold">{total}{t.inventory.countUnit}</span></p>
                <select
                  value={limit}
                  onChange={e => { setLimit(Number(e.target.value)); setPage(1); }}
                  className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white outline-none"
                >
                  <option value={20}>{t.inventory.perPage(20)}</option>
                  <option value={50}>{t.inventory.perPage(50)}</option>
                  <option value={100}>{t.inventory.perPage(100)}</option>
                  <option value={200}>{t.inventory.perPage(200)}</option>
                </select>
              </div>
              <div className="flex items-center gap-2">
                <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page <= 1}
                  className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed">{t.common.prev}</button>
                <span className="text-xs text-gray-500 min-w-[60px] text-center">{page} / {Math.ceil(total / limit) || 1}</span>
                <button onClick={() => setPage(p => Math.min(Math.ceil(total / limit), p + 1))} disabled={page >= Math.ceil(total / limit)}
                  className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed">{t.common.next}</button>
              </div>
              {!isEmployee && <p className="text-xs text-gray-400">{t.inventory.sum}: <span className="font-semibold">{formatPrice(items.filter(i => i.currency !== "USD").reduce((s, i) => s + (i.amount ?? 0), 0))}</span></p>}
            </div>
            {items.map((item) => (
              <div key={item.id} className="bg-white rounded-2xl border border-gray-100 p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className={`inline-flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-lg whitespace-nowrap ${TYPE_COLORS[item.type]?.bg} ${TYPE_COLORS[item.type]?.text}`}>
                      <span className={`w-1.5 h-1.5 rounded-full ${TYPE_COLORS[item.type]?.dot}`} />{item.type}
                    </span>
                    <span className={`text-xs font-medium px-2 py-0.5 rounded-full whitespace-nowrap ${CATEGORY_COLORS[item.category] || ""}`}>{item.category}</span>
                  </div>
                  <div className="text-right">
                    {item.txNo && <p className="text-xs font-mono font-semibold text-gray-600">#{item.txNo}</p>}
                    <p className="text-xs text-gray-400">{item.date}</p>
                  </div>
                </div>
                <div>
                  <p className="text-sm font-semibold text-gray-900">{item.name}</p>
                  <div className="flex items-center gap-2 mt-1">
                    <span className="text-xs text-gray-400">{item.code}</span>
                    {item.barcode && <span className="text-xs font-mono text-gray-400">· {item.barcode}</span>}
                  </div>
                  {item.itemSpecShort && (
                    <p className="text-[11px] mt-0.5 text-gray-400">
                      {item.itemSpecShort}
                    </p>
                  )}
                </div>
                {item.currency !== "USD" ? (
                  <div className="flex items-center justify-between pt-2 border-t border-gray-50">
                    <div className="flex items-center gap-4">
                      <div><p className="text-[10px] text-gray-400">{t.inventory.colQty}</p><p className="text-sm font-bold text-gray-900">{formatQty(item.qty)}</p></div>
                      {!isEmployee && <div><p className="text-[10px] text-gray-400">{t.inventory.colAmount}</p><p className="text-sm text-gray-600">{formatPrice(item.amount)}</p></div>}
                      <div><p className="text-[10px] text-gray-400">{t.inventory.colLocation}</p><p className="text-sm text-gray-600 whitespace-nowrap">{item.location || "-"}</p></div>
                      <div><p className="text-[10px] text-gray-400">{t.inventory.colPartner}</p><p className="text-sm text-gray-600 max-w-[120px] truncate">{item.partner || "-"}</p></div>
                      {item.userName && <div><p className="text-[10px] text-gray-400">{t.inventory.colRegistrant}</p><p className="text-sm text-gray-500 max-w-[80px] truncate">{item.userName}</p></div>}
                    </div>
                    <div className="flex gap-1">
                      <button onClick={() => setEditItem(item)} className="p-2 rounded-lg hover:bg-blue-50 text-gray-400 hover:text-blue-600"><Edit size={16} /></button>
                      <button onClick={() => handleDelete(item.id)} className="p-2 rounded-lg hover:bg-rose-50 text-gray-400 hover:text-rose-600"><Trash2 size={16} /></button>
                    </div>
                  </div>
                ) : (
                  <div className="pt-2 border-t border-gray-50 space-y-2">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-4">
                        <div><p className="text-[10px] text-gray-400">{t.inventory.colQty}</p><p className="text-sm font-bold text-gray-900">{formatQty(item.qty)}</p></div>
                        <div><p className="text-[10px] text-gray-400">{t.inventory.colLocation}</p><p className="text-sm text-gray-600 whitespace-nowrap">{item.location || "-"}</p></div>
                        <div><p className="text-[10px] text-gray-400">{t.inventory.colPartner}</p><p className="text-sm text-gray-600 max-w-[120px] truncate">{item.partner || "-"}</p></div>
                        {item.userName && <div><p className="text-[10px] text-gray-400">{t.inventory.colRegistrant}</p><p className="text-sm text-gray-500 max-w-[80px] truncate">{item.userName}</p></div>}
                      </div>
                      <div className="flex gap-1">
                        <button onClick={() => setEditItem(item)} className="p-2 rounded-lg hover:bg-blue-50 text-gray-400 hover:text-blue-600"><Edit size={16} /></button>
                        <button onClick={() => handleDelete(item.id)} className="p-2 rounded-lg hover:bg-rose-50 text-gray-400 hover:text-rose-600"><Trash2 size={16} /></button>
                      </div>
                    </div>
                    {!isEmployee && (
                      <div className="bg-gray-50 rounded-xl px-3 py-2 space-y-1">
                        <p className="text-sm font-semibold text-gray-700">{item.amount != null ? `$${item.amount.toLocaleString()}` : "-"}</p>
                        {item.exchangeRateAtEntry && item.amount != null && (
                          <p className="text-xs text-gray-400">{t.inventory.rateAtEntry} ₩{Math.round(item.amount * item.exchangeRateAtEntry).toLocaleString()} ({item.exchangeRateAtEntry.toLocaleString()}{t.inventory.wonUnit})</p>
                        )}
                        {exchangeRate && item.amount != null && (
                          <p className="text-xs text-gray-400">{t.inventory.rateCurrent} ₩{Math.round(item.amount * exchangeRate).toLocaleString()} ({exchangeRate.toLocaleString()}{t.inventory.wonUnit})</p>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        </>
      )}

      <TransactionModal
        isOpen={modalOpen}
        onClose={() => setModalOpen(false)}
        onSuccess={() => { setModalOpen(false); fetchData(); }}
      />
      {editItem && (
        <EditTransactionModal
          item={editItem}
          isEmployee={isEmployee}
          onClose={() => setEditItem(null)}
          onSuccess={() => { setEditItem(null); fetchData(); }}
        />
      )}
    </div>
  );
}
