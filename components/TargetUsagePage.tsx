"use client";

import { useState, useEffect, useMemo, useRef } from "react";
import { Search, Save, AlertTriangle, Weight, MapPin, FileText, ArrowDown, ArrowUp, ArrowUpDown, Loader2, Camera, MapPinned, ChevronDown, ChevronUp, ChevronLeft, ChevronRight, Image as ImageIcon, Trash2, X } from "lucide-react";
import CsvButton from "@/components/CsvButton";
import PhotoUploader from "@/components/ui/PhotoUploader";
import { assetPath } from "@/lib/assetPath";
import { TARGET_STATUS_LABELS, formatWeight } from "@/lib/data";
import BarcodeCameraScanner from "./BarcodeCameraScanner";
import { useT } from "@/lib/i18n";
import { buildSheet, exportXLSX, exportXLSXSheets } from "@/lib/xlsxUtils";
import type { XlsxColumn } from "@/lib/xlsxUtils";
import { formatKstDate, formatKstDateTime, kstToday } from "@/lib/kst";
import DatePicker from "@/components/DatePicker";
import { normalizeBarcodeInput } from "@/lib/barcodeUtils";
import { TargetPhoto } from "@/lib/targetPhotoTypes";
import TargetPhotoGallery from "@/components/TargetPhotoGallery";
import { formatPurity, parsePuritySearch, purityToText } from "@/lib/targetPurity";

type TargetSearchType = "바코드" | "품목코드" | "품목명" | "순도";

interface TargetInfo {
  id: number; barcodeCode: string; itemCode: string; itemName: string;
  materialName: string; status: string; memo: string;
  purity?: number | null;
  consumeAlertG?: number | null;
  firstWeight?: number | null;
  currentWeight?: number | null;
  consumedG?: number | null;
}
interface LogItem { id: number; targetId: number; timestamp: string; type: string; weight: number | null; location: string; locationId: number | null; reason: string; userName: string; barcodeCode: string; itemName: string; }

interface LocationOption { id: number; name: string; }

interface TargetListItem {
  id: number;
  barcodeCode: string;
  itemCode: string;
  itemName: string;
  materialName: string;
  status: string;
  purity?: number | null;
}

interface TargetSearchResult {
  id: number;
  barcodeCode: string;
  itemName: string;
  itemCode: string;
  materialCode: string;
  status: string;
  purity?: number | null;
}

interface ChamberSlot {
  id: number;
  locationId: number;
  locationName: string;
  targetUnitId: number | null;
  barcodeCode: string | null;
  itemName: string | null;
  itemCode: string | null;
  materialCode: string | null;
  purity?: number | null;
  latestWeight: number | null;
  latestLoggedAt: string | null;
  loadedAt: string | null;
  updatedBy: string | null;
  note: string | null;
}

interface MovementSegment {
  locationId: number | null;
  locationName: string;
  enteredAt: string;
  leftAt: string | null;
  measurementCount: number;
  firstWeight: number | null;
  lastWeight: number | null;
}

interface MovementsResponse {
  target: {
    id: number;
    barcodeCode: string;
    itemCode: string;
    itemName: string;
    status: string;
  };
  segments: MovementSegment[];
  unknownLocationCount: number;
  isDisposed: boolean;
  disposedAt: string | null;
}

interface ChamberHistoryLog {
  id: number;
  locationId: number;
  locationName: string;
  action: string; // load | unload | swap
  targetUnitId: number | null;
  targetBarcode: string | null;
  targetItemName: string | null;
  previousTargetUnitId: number | null;
  previousBarcode: string | null;
  previousItemName: string | null;
  changedAt: string;
  changedBy: string | null;
  note: string | null;
}

const PAGE_LIMIT = 50;              // 타겟 선택 시 / 전체 보기로 펼친 상태
const PAGE_LIMIT_COMPACT = 10;      // 타겟 미선택 + 접힌 상태
const HISTORY_PAGE_LIMIT = 5;

export default function TargetUsagePage() {
  const [isMobile, setIsMobile] = useState(false);
  useEffect(() => {
    setIsMobile(typeof navigator !== "undefined" && (navigator.maxTouchPoints > 0 || /Mobi|Android/i.test(navigator.userAgent)));
  }, []);
  const { t } = useT();
  const SEARCH_TYPE_MAP: Record<string, string> = {
    "바코드":  t.target.searchTypeBarcode,
    "품목코드": t.target.searchTypeItemCode,
    "품목명":  t.target.searchTypeItemName,
    "순도":    t.target.searchTypePurity,
  };
  const [searchType, setSearchType]         = useState<TargetSearchType>("바코드");
  const [targetList, setTargetList]         = useState<TargetListItem[]>([]);
  const [barcodeInput, setBarcodeInput]     = useState("");
  const barcodeInputRef                     = useRef<HTMLInputElement>(null);
  const isComposingRef                      = useRef(false);
  const [showCameraScanner, setShowCameraScanner] = useState(false);
  const [selectedTarget, setSelectedTarget] = useState<TargetInfo | null>(null);
  const [logs, setLogs]                     = useState<LogItem[]>([]);
  const [total, setTotal]                   = useState(0);

  // 화면의 logs 는 페이지 한 장(10/50줄)뿐이라, 내보내기는 all=true 로 전체를 따로 받는다
  // (handleHistoryCSV 와 같은 패턴)
  const handleExportCSV = async () => {
    try {
      const params = new URLSearchParams({ all: "true" });
      if (selectedTarget) params.set("barcode", selectedTarget.barcodeCode);
      const res = await fetch(`/api/targets?${params}`);
      if (!res.ok) { showToast(t.common.saveFail); return; }
      const data = await res.json();
      const rows: LogItem[] = Array.isArray(data.logs) ? data.logs : [];
      if (rows.length === 0) return;
      // timestamp 는 API 가 KST 로 만들어 준다. 행 순서는 화면 정렬과 같게
      const columns: XlsxColumn<LogItem>[] = [
        { header: "타임스탬프", value: log => log.timestamp },
        { header: "구분",       value: log => log.type },
        { header: "무게(g)",    value: log => log.weight ?? "", numFmt: "0.000" },
        { header: "품목명",     value: log => log.itemName },
        { header: "바코드",     value: log => log.barcodeCode },
        { header: "위치",       value: log => log.location },
        { header: "사유",       value: log => log.reason },
        { header: "작업자",     value: log => log.userName },
      ];
      exportXLSXSheets(
        [buildSheet("타겟사용이력", columns, [...rows].sort(compareLogs))],
        selectedTarget
          ? `타겟사용현황_${selectedTarget.barcodeCode}_${kstToday()}.xlsx`
          : `타겟사용현황_전체_${kstToday()}.xlsx`,
      );
    } catch { showToast(t.common.saveFail); }
  };

  // 이동 내역 CSV (현재 표시되는 segments 전체)
  const handleMovementsCSV = () => {
    if (!selectedTarget || movements.length === 0) return;
    const columns: XlsxColumn<MovementSegment>[] = [
      { header: "위치",           value: seg => seg.locationName || "(위치 미상)" },
      { header: "시작일",         value: seg => formatKstDate(seg.enteredAt) },
      { header: "종료일",         value: seg => seg.leftAt ? formatKstDate(seg.leftAt) : "현재" },
      { header: "측정횟수",       value: seg => seg.measurementCount },
      { header: "첫 무게(g)",     value: seg => seg.firstWeight ?? "", numFmt: "0.000" },
      { header: "마지막 무게(g)", value: seg => seg.lastWeight ?? "",  numFmt: "0.000" },
    ];
    exportXLSXSheets(
      [buildSheet("타겟이동내역", columns, movements)],
      `타겟이동내역_${selectedTarget.barcodeCode}_${kstToday()}.xlsx`,
    );
  };

  // 챔버 이력 CSV (전체 데이터 - 페이지 무관, all=true로 별도 fetch)
  const handleHistoryCSV = async () => {
    if (!historySlot) return;
    try {
      const res = await fetch(`/api/chamber-slots/history?locationId=${historySlot.locationId}&all=true`);
      const data = await res.json();
      const allLogs = Array.isArray(data.logs) ? data.logs : [];
      if (allLogs.length === 0) return;

      exportXLSX(
        ["변경시각", "액션", "이전 바코드", "이전 품목", "현재 바코드", "현재 품목", "작업자", "메모"],
        allLogs.map((log: any) => [
          formatKstDateTime(log.changedAt, { seconds: true }),
          log.action === "load" ? "장착" : log.action === "unload" ? "제거" : "교체",
          log.previousBarcode ?? "",
          log.previousItemName ?? "",
          log.targetBarcode ?? "",
          log.targetItemName ?? "",
          log.changedBy ?? "",
          log.note ?? "",
        ]),
        `챔버이력_${historySlot.locationName}_${kstToday()}.xlsx`,
        "챔버이력"
      );
    } catch (err) {
      console.error("handleHistoryCSV error:", err);
    }
  };

  const [page, setPage]                     = useState(1);
  const [loading, setLoading]               = useState(true);
  const [weight, setWeight]                 = useState("");
  const [locationId, setLocationId]         = useState<number | "">("");
  const [reason, setReason]                 = useState("");
  const [logsExpanded, setLogsExpanded]     = useState(false);
  const [sortField, setSortField]           = useState("timestamp");
  const [sortDir, setSortDir]               = useState<"asc" | "desc">("desc");
  const [saving, setSaving]                 = useState(false);
  const [disposeConfirm, setDisposeConfirm] = useState(false);
  const [toast, setToast]                   = useState("");
  const [searchError, setSearchError]       = useState("");
  const [isSearching, setIsSearching]       = useState(false);
  const [weightError, setWeightError]       = useState("");
  const [locationOptions, setLocationOptions] = useState<LocationOption[]>([]);
  const [chamberSlots, setChamberSlots]     = useState<ChamberSlot[]>([]);
  const [showChamberStatus, setShowChamberStatus] = useState(false);
  const [showMovements, setShowMovements] = useState(false);
  const [movements, setMovements] = useState<MovementSegment[]>([]);
  const [movementsMeta, setMovementsMeta] = useState<{ unknownLocationCount: number; isDisposed: boolean; disposedAt: string | null }>({ unknownLocationCount: 0, isDisposed: false, disposedAt: null });
  const [movementsLoading, setMovementsLoading] = useState(false);
  const [historySlot, setHistorySlot] = useState<ChamberSlot | null>(null);
  const [historyLogs, setHistoryLogs] = useState<ChamberHistoryLog[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyPage, setHistoryPage] = useState(1);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [editingSlot, setEditingSlot]       = useState<ChamberSlot | null>(null);
  const [slotSearchType, setSlotSearchType] = useState<TargetSearchType>("바코드");
  const [slotSearchError, setSlotSearchError] = useState("");
  const [slotSearchQuery, setSlotSearchQuery] = useState("");
  const [slotSearchResults, setSlotSearchResults] = useState<TargetSearchResult[]>([]);
  const [slotSelectedTarget, setSlotSelectedTarget] = useState<TargetSearchResult | null>(null);
  const [slotSearchLoading, setSlotSearchLoading] = useState(false);
  const [showSlotCamera, setShowSlotCamera] = useState(false);
  const [editNote, setEditNote]             = useState("");
  const [editStartDate, setEditStartDate]   = useState("");
  const [editEndDate, setEditEndDate]       = useState("");
  const [slotSaving, setSlotSaving]         = useState(false);

  // ── 측정 사진 ──────────────────────────────────────────────────────────
  const [photoFiles, setPhotoFiles]         = useState<File[]>([]);
  const [photoTag, setPhotoTag]             = useState("");
  // PhotoUploader 내부 상태를 저장 후 비우기 위한 remount 키
  const [photoUploaderKey, setPhotoUploaderKey] = useState(0);
  const [photos, setPhotos]                 = useState<TargetPhoto[]>([]);
  const [photosLoading, setPhotosLoading]   = useState(false);
  const [showPhotos, setShowPhotos]         = useState(false);
  const photoTimelineRef                    = useRef<HTMLDivElement>(null);
  // 라이트박스는 "어떤 목록을 보고 있는지"까지 함께 들고 있어야 좌우 이동이 맞는다
  const [lightbox, setLightbox]             = useState<{ list: TargetPhoto[]; idx: number; onDeleted?: (id: number) => void } | null>(null);
  const [photoDeleteConfirm, setPhotoDeleteConfirm] = useState(false);
  const [photoDeleting, setPhotoDeleting]   = useState(false);

  const showToast = (msg: string) => { setToast(msg); setTimeout(() => setToast(""), 3000); };

  // 측정 기록 id → 사진 목록 (이력 테이블의 🖼 뱃지용)
  const photosByLog = useMemo(() => {
    const map = new Map<number, TargetPhoto[]>();
    for (const p of photos) {
      if (p.targetLogId == null) continue;
      const arr = map.get(p.targetLogId);
      if (arr) arr.push(p);
      else map.set(p.targetLogId, [p]);
    }
    return map;
  }, [photos]);

  // 촬영일(YYYY-MM-DD) 기준 그룹 — 날짜 내림차순, 날짜 미상은 맨 아래.
  // ⚠️ targetLogId 로 묶지 않는다: logs 는 페이지네이션이 걸려 있어
  //    현재 페이지 밖 측정의 사진이 헤더 없이 떠돌게 된다.
  const photoGroups = useMemo(() => {
    const map = new Map<string, { photo: TargetPhoto; idx: number }[]>();
    photos.forEach((p, idx) => {
      const key = p.takenDate ? String(p.takenDate).slice(0, 10) : "";
      const arr = map.get(key);
      if (arr) arr.push({ photo: p, idx });
      else map.set(key, [{ photo: p, idx }]);
    });
    return [...map.entries()]
      .map(([date, items]) => ({ date, items }))
      .sort((a, b) => {
        if (!a.date) return 1;
        if (!b.date) return -1;
        return b.date.localeCompare(a.date);
      });
  }, [photos]);

  // 그룹 헤더에 붙일 측정 정보 — 같은 날짜의 로그 중 가장 최근 것 하나.
  // 페이지 밖 측정이면 못 찾을 수 있고, 그때는 날짜만 보여준다.
  const logByDate = useMemo(() => {
    const map = new Map<string, LogItem>();
    for (const log of logs) {
      const key = (log.timestamp || "").slice(0, 10);
      if (!key) continue;
      const prev = map.get(key);
      if (!prev || log.timestamp.localeCompare(prev.timestamp) > 0) map.set(key, log);
    }
    return map;
  }, [logs]);

  // ⚠️ /api/targets 는 건드리지 않는다. 타겟이 바뀔 때 사진만 별도로 1회 조회한다.
  const fetchPhotos = async (targetUnitId: number) => {
    setPhotosLoading(true);
    try {
      const res = await fetch(`/api/target-photos?targetUnitId=${targetUnitId}&limit=200`);
      if (!res.ok) { setPhotos([]); return; }
      const data = await res.json();
      setPhotos(Array.isArray(data.photos) ? data.photos : []);
    } catch {
      setPhotos([]);
    } finally {
      setPhotosLoading(false);
    }
  };

  // 마운트 시 바코드 input 자동 포커스
  useEffect(() => {
    const timer = setTimeout(() => { barcodeInputRef.current?.focus(); }, 150);
    return () => clearTimeout(timer);
  }, []);

  // 장비 위치 목록 로드 (마운트 시 1회)
  useEffect(() => {
    fetch("/api/locations?type=sputter")
      .then(r => r.json())
      .then(setLocationOptions)
      .catch(console.error);
  }, []);

  // 챔버 슬롯 로드 (마운트 시 1회)
  useEffect(() => {
    fetch("/api/chamber-slots")
      .then(r => r.json())
      .then(data => Array.isArray(data) && setChamberSlots(data))
      .catch(console.error);
  }, []);

  // 슬롯 수정 모달 타겟 검색 자동 실행
  useEffect(() => {
    if (!slotSearchQuery.trim()) {
      setSlotSearchResults([]);
      setSlotSearchError("");
      return;
    }
    const timer = setTimeout(async () => {
      // 순도는 숫자로 읽히지 않으면 조회하지 않는다
      if (slotSearchType === "순도" && parsePuritySearch(slotSearchQuery) == null) {
        setSlotSearchResults([]);
        setSlotSearchError(t.tx.purityInvalid);
        return;
      }
      setSlotSearchError("");
      setSlotSearchLoading(true);
      try {
        const res = await fetch(
          `/api/chamber-slots?q=${encodeURIComponent(slotSearchQuery)}&type=${encodeURIComponent(slotSearchType)}`
        );
        const data = await res.json();
        setSlotSearchResults(Array.isArray(data) ? data : []);
      } catch {
        setSlotSearchResults([]);
      } finally {
        setSlotSearchLoading(false);
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [slotSearchQuery, slotSearchType, t]);

  // 타겟을 조회하지 않은 "전체" 상태에서는 화면을 덜 차지하게 10줄만 본다.
  // 타겟을 선택하면 그 타겟 기록만 나오므로 줄일 이유가 없어 50줄 그대로.
  const logLimit = (selectedTarget || logsExpanded) ? PAGE_LIMIT : PAGE_LIMIT_COMPACT;

  // limitOverride: 토글 직후처럼 state 가 아직 반영되지 않은 시점에 쓴다.
  const fetchLogs = async (targetPage: number, barcode?: string, limitOverride?: number) => {
    setLoading(true);
    try {
      // barcode 로 조회하는 순간엔 selectedTarget 이 아직 null 이라 logLimit 이 10이다.
      const limit = limitOverride ?? (barcode ? PAGE_LIMIT : logLimit);
      const params = new URLSearchParams({ page: String(targetPage), limit: String(limit) });
      if (barcode) params.set("barcode", barcode);
      const res = await fetch(`/api/targets?${params}`);
      if (!res.ok) {
        const err = await res.json();
        setSearchError(err.error || t.target.searchFailed);
        setSelectedTarget(null);
        return;
      }
      const data = await res.json();
      setLogs(data.logs || []);
      setTotal(data.total ?? 0);
      setPage(data.page ?? 1);
      if (barcode) setSelectedTarget(data.target);
      setSearchError("");
    } catch { setSearchError(t.target.searchError); }
    finally { setLoading(false); }
  };

  useEffect(() => { fetchLogs(1); }, []);

  // 표시 줄 수가 바뀌면 페이지를 1로. (3페이지 보다 10줄로 줄면 범위를 벗어난다)
  useEffect(() => { setPage(1); }, [logLimit]);

  // selectedTarget 바뀌면 movements 초기화 + 토글 닫기
  useEffect(() => {
    setMovements([]);
    setMovementsMeta({ unknownLocationCount: 0, isDisposed: false, disposedAt: null });
    setShowMovements(false);
    setLogsExpanded(false);
  }, [selectedTarget?.id]);

  // selectedTarget 바뀌면 사진 목록 재조회 (없으면 비움)
  useEffect(() => {
    setLightbox(null);
    setShowPhotos(false);
    const id = selectedTarget?.id;
    if (!id) { setPhotos([]); return; }
    fetchPhotos(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedTarget?.id]);

  // 라이트박스 키보드 조작 (ESC 닫기 / 좌우 이동)
  useEffect(() => {
    if (!lightbox) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLightbox(null);
      else if (e.key === "ArrowLeft") movePhoto(-1);
      else if (e.key === "ArrowRight") movePhoto(1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lightbox]);

  // 보고 있는 사진이 바뀌면 삭제 확인 상태를 되돌린다
  const movePhoto = (delta: number) => {
    setPhotoDeleteConfirm(false);
    setLightbox(prev => {
      if (!prev || prev.list.length === 0) return prev;
      const next = (prev.idx + delta + prev.list.length) % prev.list.length;
      return { ...prev, idx: next };
    });
  };

  // DB 에 저장된 태그 문자열은 레거시 임포트 값도 섞이므로, 아는 값만 번역한다
  const photoTagLabel = (tag: string | null): string =>
    tag === "before_sanding" ? t.target.photoTagBefore
      : tag === "after_sanding" ? t.target.photoTagAfter
      : (tag ?? "");

  const openLightbox = (list: TargetPhoto[], idx: number, onDeleted?: (id: number) => void) => {
    if (list.length === 0) return;
    setPhotoDeleteConfirm(false);
    setLightbox({ list, idx, onDeleted });
  };

  // 사진 삭제 — window.confirm 대신 인라인 2단계 확인(handleDispose 와 같은 패턴)
  const handleDeletePhoto = async () => {
    if (!lightbox) return;
    const current = lightbox.list[lightbox.idx];
    if (!current) return;
    if (!photoDeleteConfirm) { setPhotoDeleteConfirm(true); return; }

    setPhotoDeleting(true);
    try {
      const res = await fetch(`/api/target-photos/${current.id}`, { method: "DELETE" });
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        showToast(e.error || t.target.photoDeleteFailed);
        return;
      }
      showToast(t.target.photoDeleted);
      setPhotoDeleteConfirm(false);

      const remaining = lightbox.list.filter(p => p.id !== current.id);
      setLightbox(remaining.length === 0
        ? null
        : { list: remaining, idx: Math.min(lightbox.idx, remaining.length - 1) });
      setPhotos(prev => prev.filter(p => p.id !== current.id));
      lightbox.onDeleted?.(current.id);
    } catch {
      showToast(t.target.photoDeleteFailed);
    } finally {
      setPhotoDeleting(false);
    }
  };

  // 토글 펼치면 movements lazy fetch
  useEffect(() => {
    if (!showMovements || !selectedTarget) return;
    if (movements.length > 0) return; // 이미 캐시 있음
    setMovementsLoading(true);
    fetch(`/api/targets/movements?targetUnitId=${selectedTarget.id}`)
      .then(r => r.json())
      .then((data: MovementsResponse) => {
        if (Array.isArray(data.segments)) {
          setMovements(data.segments);
          setMovementsMeta({
            unknownLocationCount: data.unknownLocationCount ?? 0,
            isDisposed: data.isDisposed ?? false,
            disposedAt: data.disposedAt ?? null,
          });
        }
      })
      .catch(() => {
        setMovements([]);
      })
      .finally(() => setMovementsLoading(false));
  }, [showMovements, selectedTarget, movements.length]);

  // historySlot 변경 시 페이지 1로 리셋
  useEffect(() => {
    setHistoryPage(1);
    setHistoryTotal(0);
  }, [historySlot?.id]);

  // 이력 모달 열리면 fetch (페이지 변경 시에도)
  useEffect(() => {
    if (!historySlot) return;
    setHistoryLoading(true);
    fetch(`/api/chamber-slots/history?locationId=${historySlot.locationId}&page=${historyPage}&limit=${HISTORY_PAGE_LIMIT}`)
      .then(r => r.json())
      .then(data => {
        if (Array.isArray(data.logs)) {
          setHistoryLogs(data.logs);
          setHistoryTotal(data.total ?? 0);
        } else {
          setHistoryLogs([]);
          setHistoryTotal(0);
        }
      })
      .catch(() => {
        setHistoryLogs([]);
        setHistoryTotal(0);
      })
      .finally(() => setHistoryLoading(false));
  }, [historySlot, historyPage]);

  const handleSearch = async () => {
    const code = barcodeInput.trim();
    if (!code) {
      setSelectedTarget(null);
      setTargetList([]);
      setSearchError("");
      fetchLogs(1, undefined, PAGE_LIMIT_COMPACT);
      return;
    }

    setIsSearching(true);
    setTargetList([]);
    setSelectedTarget(null);

    try {
      if (searchType === "바코드") {
        await fetchLogs(1, code);
      } else {
        const params = new URLSearchParams();
        if (searchType === "품목코드") params.set("itemCode", code);
        if (searchType === "품목명")   params.set("itemName", code);
        if (searchType === "순도") {
          const purity = parsePuritySearch(code);
          if (purity == null) { setSearchError(t.tx.purityInvalid); return; }
          params.set("purity", purityToText(purity)); // String() 은 0.000001 미만을 지수 표기로 보내 서버 검증에 걸린다
        }
        const res = await fetch(`/api/targets?${params}`);
        const data = await res.json();
        if (!data.targetList?.length) {
          setSearchError(t.target.noResults);
        } else {
          setTargetList(data.targetList);
          setSearchError("");
        }
      }
    } finally {
      setIsSearching(false);
    }
  };

  // 무게 측정값 저장
  const handleSaveWeight = async () => {
    if (!selectedTarget) return;

    // 위치 분류 상수
    const STORAGE_IDS = [3, 4];
    const CHAMBER_IDS = [5, 6, 7, 8, 9, 10];

    const prevLocationId = logs.length > 0 ? (logs[0].locationId ?? null) : null;
    const currLocationId = locationId !== "" ? Number(locationId) : null;

    // 보관함 → Chamber 이동 시만 무게 선택 가능, 나머지는 무게 필수
    const isStorageToChamber =
      prevLocationId !== null &&
      currLocationId !== null &&
      STORAGE_IDS.includes(prevLocationId) &&
      CHAMBER_IDS.includes(currLocationId);

    const weightRequired = !isStorageToChamber;

    if (weightRequired && !weight) {
      showToast(t.target.enterWeight);
      return;
    }

    const latestLog = logs.length > 0 ? logs[0] : null;
    const latestWeight = latestLog?.weight != null ? Number(latestLog.weight) : null;
    const newWeight = weight ? Number(weight) : null;

    if (newWeight !== null && latestWeight !== null && newWeight > latestWeight) {
      setWeightError(t.target.weightTooHigh);
      return;
    }
    setWeightError("");
    setSaving(true);
    try {
      const res = await fetch("/api/targets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetUnitId: selectedTarget.id, type: "측정", weight: weight ? parseFloat(weight) : null, locationId: locationId || null, reason }),
      });
      if (!res.ok) { const e = await res.json(); showToast(e.error || t.common.saveFail); return; }

      // POST /api/targets 는 생성된 target_log 를 그대로 돌려준다 → id 로 사진을 붙인다
      const createdLog = await res.json().catch(() => null);
      const createdLogId = createdLog && typeof createdLog.id === "number" ? createdLog.id : null;

      // 사진 업로드는 측정값 저장과 독립적이다. 실패해도 롤백하지 않고 알리기만 한다.
      let failed = 0;
      if (createdLogId !== null && photoFiles.length > 0) {
        for (const file of photoFiles) {
          try {
            const fd = new FormData();
            fd.append("file", file);
            fd.append("targetLogId", String(createdLogId));
            if (photoTag) fd.append("tag", photoTag);
            const up = await fetch("/api/target-photos", { method: "POST", body: fd });
            if (!up.ok) failed++;
          } catch { failed++; }
        }
      }

      showToast(failed > 0 ? t.target.photoUploadFailed(failed) : t.target.weightSaved);
      setWeight(""); setLocationId(""); setReason("");
      setPhotoFiles([]); setPhotoTag(""); setPhotoUploaderKey(k => k + 1);
      fetchLogs(1, selectedTarget.barcodeCode);
      fetchPhotos(selectedTarget.id);
    } catch { showToast(t.target.saveFailed); }
    finally { setSaving(false); }
  };

  // 타겟 정보 저장 (materialName 등 메타 업데이트)
  const handleSaveInfo = async () => {
    if (!selectedTarget) return;
    setSaving(true);
    try {
      const res = await fetch(`/api/targets/${selectedTarget.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ materialName: selectedTarget.materialName }),
      });
      if (!res.ok) { const e = await res.json(); showToast(e.error || t.common.saveFail); return; }
      showToast(t.target.infoSaved);
    } catch { showToast(t.target.saveFailed); }
    finally { setSaving(false); }
  };

  // 폐기 처리
  const handleDispose = async () => {
    if (!selectedTarget) return;
    if (!disposeConfirm) { setDisposeConfirm(true); return; } // 첫 클릭: 확인 요청
    setSaving(true);
    try {
      const res = await fetch(`/api/targets/${selectedTarget.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "폐기" }),
      });
      if (!res.ok) { const e = await res.json(); showToast(e.error || t.target.disposeFailed); return; }
      // 폐기 로그도 함께 기록
      await fetch("/api/targets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetUnitId: selectedTarget.id, type: "폐기", weight: weight ? parseFloat(weight) : null, locationId: locationId || null, reason: reason || "수명 종료 폐기" }),
      });
      setDisposeConfirm(false);
      fetchLogs(1, selectedTarget.barcodeCode);
    } catch { showToast(t.target.processFailed); }
    finally { setSaving(false); }
  };

  // 챔버 슬롯 수정 핸들러
  // 오늘 날짜 (YYYY-MM-DD) — 과거 날짜 선택 차단용
  const todayStr = kstToday();

  // "Chamber 2 - " 로 시작하는 슬롯만 챔버2 (캘린더 등록 대상)
  const isChamber2 = (slot: ChamberSlot | null): boolean =>
    !!slot && slot.locationName.startsWith("Chamber 2 - ");

  // 캘린더 제목: "Gun N - 물질명". locationName 뒤(Gun N) + itemName 괄호 안
  const buildCalendarTitle = (locationName: string, itemName: string): string => {
    const gun = locationName.includes(" - ")
      ? locationName.split(" - ").slice(1).join(" - ").trim()
      : locationName.trim();
    const m = itemName.match(/\(([^)]+)\)/);
    const material = m ? m[1].trim() : itemName.trim(); // 괄호 없으면 전체명(현 데이터엔 해당 없음)
    return `${gun} - ${material}`;
  };

  const handleSlotSave = async () => {
    if (!editingSlot) return;

    // 챔버2 + 타겟 선택 상태에서 날짜를 한쪽만 입력하면 안내 후 중단
    if (isChamber2(editingSlot) && !!slotSelectedTarget) {
      const onlyOne =
        (!!editStartDate && !editEndDate) || (!editStartDate && !!editEndDate);
      if (onlyOne) {
        showToast("캘린더 등록을 하려면 시작일과 종료일을 모두 입력하세요. (둘 다 비우면 등록 없이 저장됩니다)");
        return;
      }
    }

    const wantCalendar =
      isChamber2(editingSlot) &&
      !!slotSelectedTarget &&
      !!editStartDate &&
      !!editEndDate;

    const calendarPayload = wantCalendar
      ? {
          title: buildCalendarTitle(
            editingSlot.locationName,
            slotSelectedTarget!.itemName
          ),
          startDate: editStartDate,
          endDate: editEndDate,
        }
      : null;

    setSlotSaving(true);
    try {
      const res = await fetch("/api/chamber-slots", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: editingSlot.id,
          targetUnitId: slotSelectedTarget?.id ?? null,
          note: editNote || null,
          calendar: calendarPayload,
        }),
      });
      if (!res.ok) { const e = await res.json().catch(() => ({})); showToast(e.error || t.common.saveFail); return; }
      const updated = await fetch("/api/chamber-slots").then(r => r.json());
      setChamberSlots(Array.isArray(updated) ? updated : []);
      setEditingSlot(null);
      showToast(t.target.slotSaved);
    } catch {
      showToast(t.target.slotError);
    } finally {
      setSlotSaving(false);
    }
  };

  // 화면 정렬 — 측정 기록 엑셀도 같은 비교를 쓴다
  const compareLogs = (a: LogItem, b: LogItem) => {
    const dir = sortDir === "asc" ? 1 : -1;
    if (sortField === "timestamp") return a.timestamp.localeCompare(b.timestamp) * dir;
    if (sortField === "weight") return ((a.weight ?? 0) - (b.weight ?? 0)) * dir;
    return 0;
  };
  const sorted = [...logs].sort(compareLogs);

  const handleSort = (field: string) => {
    if (sortField === field) setSortDir(sortDir === "asc" ? "desc" : "asc");
    else { setSortField(field); setSortDir("desc"); }
  };

  const SortIcon = ({ field }: { field: string }) => {
    if (sortField !== field) return <ArrowUpDown size={14} className="text-gray-300" />;
    return sortDir === "asc" ? <ArrowUp size={14} className="text-blue-500" /> : <ArrowDown size={14} className="text-blue-500" />;
  };

  const statusInfo = selectedTarget ? TARGET_STATUS_LABELS[selectedTarget.status] : null;

  return (
    <div className="space-y-5">
      {/* 토스트 */}
      {toast && (
        <div className="fixed bottom-6 right-6 z-50 bg-gray-900 text-white text-sm font-medium px-5 py-3 rounded-xl shadow-lg">
          {toast}
        </div>
      )}

      {/* 챔버 슬롯 수정 모달 */}
      {editingSlot && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40"
          onClick={() => setEditingSlot(null)}
        >
          <div
            className="bg-white rounded-2xl shadow-2xl w-full max-w-sm p-6 space-y-4"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-gray-900">{editingSlot.locationName} 수정</h3>
              <button
                onClick={() => setEditingSlot(null)}
                className="p-1.5 rounded-lg hover:bg-gray-100 text-gray-400 text-sm"
              >✕</button>
            </div>

            <div className="space-y-3">
              {/* 현재 장착 타겟 표시 */}
              <div className="px-3 py-2 bg-gray-50 rounded-xl text-sm">
                <span className="text-xs text-gray-400">{t.target.currentLabel}: </span>
                <span className="font-semibold text-gray-800">
                  {slotSelectedTarget
                    ? `${slotSelectedTarget.barcodeCode} · ${slotSelectedTarget.itemName}`
                    : t.target.empty}
                </span>
              </div>

              {/* 검색 타입 + 입력 */}
              <div className="flex gap-2">
                <select
                  value={slotSearchType}
                  onChange={e => {
                    setSlotSearchType(e.target.value as TargetSearchType);
                    setSlotSearchQuery("");
                    setSlotSearchResults([]);
                  }}
                  className="px-2 py-2 border border-gray-200 rounded-xl text-xs bg-white outline-none shrink-0"
                >
                  <option value="바코드">{t.target.searchTypeBarcode}</option>
                  <option value="품목코드">{t.target.searchTypeItemCode}</option>
                  <option value="품목명">{t.target.searchTypeItemName}</option>
                  <option value="순도">{t.target.searchTypePurity}</option>
                </select>
                <div className="relative flex-1">
                  <input
                    type="text"
                    value={slotSearchQuery}
                    onChange={e => setSlotSearchQuery(
                      slotSearchType === "바코드"
                        ? e.target.value.toUpperCase()
                        : e.target.value
                    )}
                    placeholder={
                      slotSearchType === "바코드"   ? t.target.slotBarcodePlaceholder :
                      slotSearchType === "품목코드" ? t.target.slotItemCodePlaceholder :
                      slotSearchType === "순도"     ? t.target.slotPurityPlaceholder : t.target.slotItemNamePlaceholder
                    }
                    className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm outline-none focus:ring-2 focus:ring-blue-500 pr-8"
                  />
                  {slotSearchLoading && (
                    <Loader2 size={14} className="absolute right-2.5 top-1/2 -translate-y-1/2 animate-spin text-blue-500" />
                  )}
                </div>
                {isMobile && (
                  <button
                    type="button"
                    onClick={() => setShowSlotCamera(true)}
                    className="p-2 rounded-xl border border-gray-200 hover:bg-gray-50"
                  >
                    <Camera size={16} />
                  </button>
                )}
              </div>

              {slotSearchError && <p className="text-xs text-red-500">{slotSearchError}</p>}

              {/* 검색 결과 목록 */}
              {slotSearchResults.length > 0 && (
                <div className="max-h-48 overflow-y-auto space-y-1 border border-gray-100 rounded-xl p-1">
                  {slotSearchResults.map(tu => (
                    <button
                      key={tu.id}
                      onClick={() => {
                        setSlotSelectedTarget(tu);
                        setSlotSearchQuery("");
                        setSlotSearchResults([]);
                      }}
                      className="w-full text-left px-3 py-2 hover:bg-blue-50 rounded-lg transition-colors"
                    >
                      <p className="text-sm font-semibold text-gray-900">{tu.barcodeCode}</p>
                      <p className="text-xs text-gray-500">{tu.itemName}</p>
                      {formatPurity(tu.purity) && <p className="text-xs text-gray-400">순도 {formatPurity(tu.purity)}</p>}
                    </button>
                  ))}
                </div>
              )}

              {/* 일정 기간 (챔버2 전용 — 캘린더 등록) */}
              {isChamber2(editingSlot) && (
                <div className="space-y-1.5">
                  <p className="text-xs text-gray-500 leading-relaxed">
                    시작일과 종료일을 입력하면 Google 캘린더에 일정이 자동 생성됩니다. (둘 다 비우면 캘린더 등록 없이 저장)
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="block text-xs font-semibold text-gray-700 mb-1">시작일</label>
                      <DatePicker value={editStartDate} onChange={setEditStartDate} placeholder="시작일" min={todayStr} />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-gray-700 mb-1">종료일</label>
                      <DatePicker value={editEndDate} onChange={setEditEndDate} placeholder="종료일" min={editStartDate || todayStr} />
                    </div>
                  </div>
                </div>
              )}

              {/* 메모 */}
              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">{t.target.memoLabel}</label>
                <input
                  type="text"
                  value={editNote}
                  onChange={e => setEditNote(e.target.value)}
                  placeholder={t.target.memoPlaceholder}
                  className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm outline-none focus:ring-2 focus:ring-blue-500"
                />
              </div>
            </div>

            <div className="flex gap-2">
              <button
                onClick={() => {
                  setSlotSelectedTarget(null);
                  setSlotSearchQuery("");
                }}
                className="px-3 py-2.5 border border-rose-200 text-rose-500 rounded-xl text-sm hover:bg-rose-50"
              >{t.target.clearSlot}</button>
              <button
                onClick={() => setEditingSlot(null)}
                className="flex-1 py-2.5 border border-gray-200 rounded-xl text-sm text-gray-600 hover:bg-gray-50"
              >{t.common.cancel}</button>
              <button
                onClick={handleSlotSave}
                disabled={slotSaving}
                className="flex-1 py-2.5 bg-blue-500 text-white rounded-xl text-sm font-semibold hover:bg-blue-600 disabled:opacity-60"
              >{slotSaving ? t.common.saving : t.common.save}</button>
            </div>
          </div>
        </div>
      )}

      {/* 챔버 슬롯 이력 모달 */}
      {historySlot && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40"
          onClick={() => setHistorySlot(null)}
        >
          <div
            className="bg-white rounded-2xl shadow-2xl w-full max-w-md max-h-[80vh] flex flex-col"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between p-5 border-b border-gray-100">
              <div>
                <h3 className="font-bold text-gray-900">{historySlot.locationName} 이력</h3>
                <p className="text-xs text-gray-500 mt-0.5">전체 {historyTotal.toLocaleString()}건</p>
              </div>
              <div className="flex items-center gap-2">
                <CsvButton onClick={handleHistoryCSV} disabled={historyTotal === 0} />
                <button
                  onClick={() => setHistorySlot(null)}
                  className="p-1.5 rounded-lg hover:bg-gray-100 text-gray-400 text-sm"
                >✕</button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-2">
              {historyLoading ? (
                <div className="flex items-center justify-center py-12">
                  <Loader2 size={24} className="animate-spin text-blue-500" />
                </div>
              ) : historyLogs.length === 0 ? (
                <p className="text-sm text-gray-400 py-12 text-center">변경 이력이 없습니다.</p>
              ) : (
                historyLogs.map(log => {
                  const ts = new Date(log.changedAt).toLocaleString("ko-KR", {
                    timeZone: "Asia/Seoul",
                    year: "numeric", month: "2-digit", day: "2-digit",
                    hour: "2-digit", minute: "2-digit",
                  });
                  const actionLabel =
                    log.action === "load" ? "장착" :
                    log.action === "unload" ? "제거" : "교체";
                  const actionColor =
                    log.action === "load" ? "bg-emerald-50 text-emerald-700" :
                    log.action === "unload" ? "bg-rose-50 text-rose-700" :
                    "bg-blue-50 text-blue-700";
                  return (
                    <div key={log.id} className="px-4 py-3 rounded-xl border border-gray-100 bg-gray-50">
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <span className={`text-[11px] font-semibold px-2 py-0.5 rounded-md ${actionColor}`}>
                          {actionLabel}
                        </span>
                        <span className="text-xs text-gray-500 font-mono">{ts}</span>
                      </div>
                      <div className="mt-2 space-y-1">
                        {log.action === "load" && (
                          <p className="text-sm text-gray-700">
                            <span className="text-emerald-600">→</span>{" "}
                            <span className="font-mono font-semibold">{log.targetBarcode || "-"}</span>
                            {log.targetItemName && <span className="text-gray-500 ml-1.5">({log.targetItemName})</span>}
                          </p>
                        )}
                        {log.action === "unload" && (
                          <p className="text-sm text-gray-700">
                            <span className="text-rose-500">←</span>{" "}
                            <span className="font-mono font-semibold">{log.previousBarcode || "-"}</span>
                            {log.previousItemName && <span className="text-gray-500 ml-1.5">({log.previousItemName})</span>}
                          </p>
                        )}
                        {log.action === "swap" && (
                          <>
                            <p className="text-sm text-gray-500">
                              <span className="text-rose-500">←</span>{" "}
                              <span className="font-mono">{log.previousBarcode || "-"}</span>
                              {log.previousItemName && <span className="text-gray-400 ml-1.5">({log.previousItemName})</span>}
                            </p>
                            <p className="text-sm text-gray-700">
                              <span className="text-emerald-600">→</span>{" "}
                              <span className="font-mono font-semibold">{log.targetBarcode || "-"}</span>
                              {log.targetItemName && <span className="text-gray-500 ml-1.5">({log.targetItemName})</span>}
                            </p>
                          </>
                        )}
                      </div>
                      <div className="mt-2 flex items-center justify-between text-xs text-gray-400">
                        <span>{log.changedBy || "-"}</span>
                        {log.note && <span className="italic truncate ml-2">{log.note}</span>}
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* 페이지네이션 */}
            {historyTotal > HISTORY_PAGE_LIMIT && (
              <div className="px-5 py-3 border-t border-gray-100 flex items-center justify-between">
                <span className="text-xs text-gray-400">
                  {((historyPage - 1) * HISTORY_PAGE_LIMIT + 1).toLocaleString()}–{Math.min(historyPage * HISTORY_PAGE_LIMIT, historyTotal).toLocaleString()} / {historyTotal.toLocaleString()}건
                </span>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => setHistoryPage(p => Math.max(1, p - 1))}
                    disabled={historyPage <= 1}
                    className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {t.common.prev}
                  </button>
                  <span className="text-xs text-gray-500 min-w-[60px] text-center">
                    {historyPage} / {Math.ceil(historyTotal / HISTORY_PAGE_LIMIT)}
                  </span>
                  <button
                    onClick={() => setHistoryPage(p => p + 1)}
                    disabled={historyPage >= Math.ceil(historyTotal / HISTORY_PAGE_LIMIT)}
                    className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {t.common.next}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      <div>
        <h1 className="text-xl sm:text-2xl font-bold text-gray-900">{t.nav.target}</h1>
        <p className="text-sm text-gray-500 mt-1">{t.target.subtitle}</p>
      </div>

      {/* 챔버별 타겟 현황 */}
      {chamberSlots.length > 0 && (
        <div className="space-y-3">
          <button
            onClick={() => setShowChamberStatus(v => !v)}
            className="flex items-center gap-2 text-sm font-bold text-gray-900 hover:text-blue-600 transition-colors"
          >
            <span>{t.target.chamberTitle}</span>
            <span className="text-xs text-gray-400 font-normal">
              ({chamberSlots.filter(s => s.targetUnitId).length}/{chamberSlots.length})
            </span>
            <span className={`text-xs text-gray-400 transition-transform inline-block ${showChamberStatus ? "rotate-180" : ""}`}>▼</span>
          </button>
          {showChamberStatus && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
            {chamberSlots.map(slot => (
              <div
                key={slot.id}
                className="bg-white rounded-2xl border border-gray-100 p-4 space-y-2 hover:shadow-sm transition-shadow"
              >
                <div className="flex items-center justify-between">
                  <p className="text-xs font-bold text-gray-700">{slot.locationName}</p>
                  <div className="flex items-center gap-3">
                    <button
                      onClick={() => setHistorySlot(slot)}
                      className="text-xs text-gray-500 hover:text-blue-600 font-medium"
                    >
                      이력
                    </button>
                    <button
                      onClick={() => {
                        setEditingSlot(slot);
                        setSlotSearchQuery("");
                        setSlotSearchResults([]);
                        setSlotSelectedTarget(
                          slot.targetUnitId
                            ? {
                                id: slot.targetUnitId,
                                barcodeCode: slot.barcodeCode ?? "",
                                itemName: slot.itemName ?? "",
                                itemCode: slot.itemCode ?? "",
                                materialCode: slot.materialCode ?? "",
                                status: "사용중",
                                purity: slot.purity ?? null,
                              }
                            : null
                        );
                        setEditNote(slot.note ?? "");
                        setEditStartDate("");
                        setEditEndDate("");
                      }}
                      className="text-xs text-blue-500 hover:text-blue-600 font-medium"
                    >
                      {t.common.edit}
                    </button>
                  </div>
                </div>
                {slot.targetUnitId ? (
                  <>
                    <div>
                      <p className="text-sm font-semibold text-gray-900 truncate">
                        {slot.barcodeCode}
                      </p>
                      <p className="text-xs text-gray-500 truncate">{slot.itemName}</p>
                      {slot.materialCode && (
                        <p className="text-xs text-gray-400">{slot.materialCode}</p>
                      )}
                      {formatPurity(slot.purity) && (
                        <p className="text-xs text-gray-400">순도 {formatPurity(slot.purity)}</p>
                      )}
                    </div>
                    <div className="flex items-center justify-between pt-1 border-t border-gray-50">
                      <div>
                        <p className="text-xs text-gray-400">{t.target.currentWeight}</p>
                        <p className="text-sm font-semibold text-gray-900">
                          {slot.latestWeight != null
                            ? `${slot.latestWeight.toFixed(3)}g`
                            : "-"}
                        </p>
                      </div>
                      {slot.latestLoggedAt && (
                        <p className="text-xs text-gray-400">
                          {new Date(slot.latestLoggedAt).toLocaleDateString("ko-KR", { timeZone: "Asia/Seoul" })}
                        </p>
                      )}
                    </div>
                  </>
                ) : (
                  <p className="text-sm text-gray-400 py-2 text-center">{t.target.empty}</p>
                )}
              </div>
            ))}
          </div>
          )}
        </div>
      )}

      {/* 바코드 조회 */}
      <div className="bg-white rounded-2xl border border-gray-100 p-4 sm:p-5">
        <label className="block text-sm font-semibold text-gray-700 mb-2">{t.target.searchLabel}</label>
        <div className="flex gap-2">
          <select
            value={searchType}
            onChange={e => {
              setSearchType(e.target.value as TargetSearchType);
              setBarcodeInput("");
              setTargetList([]);
              setSelectedTarget(null);
              setSearchError("");
              setLogsExpanded(false);
              fetchLogs(1, undefined, PAGE_LIMIT_COMPACT);
            }}
            className="px-3 py-2.5 border border-gray-200 rounded-xl text-sm bg-white outline-none focus:ring-2 focus:ring-blue-500 shrink-0"
          >
            <option value="바코드">{t.target.searchTypeBarcode}</option>
            <option value="품목코드">{t.target.searchTypeItemCode}</option>
            <option value="품목명">{t.target.searchTypeItemName}</option>
            <option value="순도">{t.target.searchTypePurity}</option>
          </select>
          <div className="relative flex-1 min-w-0">
            <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              ref={barcodeInputRef}
              type="text"
              placeholder={
                searchType === "바코드"   ? t.target.barcodePlaceholder :
                searchType === "품목코드" ? t.target.itemCodePlaceholder :
                searchType === "순도"     ? t.target.purityPlaceholder :
                t.target.itemNamePlaceholder
              }
              value={barcodeInput}
              onChange={e => {
                if ((e.nativeEvent as any).isComposing) return;
                const val = searchType === "바코드"
                  ? normalizeBarcodeInput(e.target.value)
                  : e.target.value;
                setBarcodeInput(val);
                setSearchError("");
              }}
              onCompositionStart={() => { isComposingRef.current = true; }}
              onCompositionEnd={e => {
                isComposingRef.current = false;
                setBarcodeInput(
                  searchType === "바코드"
                    ? normalizeBarcodeInput(e.currentTarget.value)
                    : e.currentTarget.value
                );
              }}
              onKeyDown={e => {
                if (e.key === "Enter" && !isComposingRef.current) {
                  const code = e.currentTarget.value.trim();
                  if (code) handleSearch();
                  else { setSelectedTarget(null); setTargetList([]); setSearchError(""); fetchLogs(1, undefined, PAGE_LIMIT_COMPACT); }
                }
              }}
              className="w-full pl-10 pr-4 py-2.5 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 outline-none"
            />
            {isSearching && (
              <div className="absolute right-10 top-1/2 -translate-y-1/2 pointer-events-none">
                <Loader2 size={14} className="animate-spin text-blue-500" />
              </div>
            )}
          </div>
          <button onClick={handleSearch} disabled={isSearching} className="shrink-0 flex items-center justify-center px-4 py-2.5 bg-blue-500 text-white rounded-xl text-sm font-semibold hover:bg-blue-600 whitespace-nowrap disabled:opacity-60">
            {isSearching ? <Loader2 size={16} className="animate-spin" /> : t.target.searchBtn}
          </button>
          {isMobile && (
            <button
              type="button"
              onClick={() => setShowCameraScanner(true)}
              className="shrink-0 px-3 py-2.5 bg-gray-100 text-gray-600 rounded-xl hover:bg-gray-200"
              title="카메라로 스캔"
            >
              <Camera size={18} />
            </button>
          )}
        </div>
        {searchError && <p className="text-sm text-red-500 bg-red-50 px-3 py-2 rounded-xl">{searchError}</p>}

        {targetList.length > 0 && (
          <div className="mt-3 space-y-2">
            <p className="text-xs text-gray-500 font-medium">
              {t.target.searchResult(targetList.length)}
            </p>
            <div className="space-y-1.5 max-h-64 overflow-y-auto">
              {targetList.map(tu => (
                <button
                  key={tu.id}
                  onClick={() => {
                    setBarcodeInput(tu.barcodeCode);
                    setSearchType("바코드");
                    setTargetList([]);
                    fetchLogs(1, tu.barcodeCode);
                  }}
                  className="w-full text-left px-4 py-3 bg-gray-50 hover:bg-blue-50 hover:border-blue-300 border border-gray-200 rounded-xl transition-colors"
                >
                  <div className="flex items-center justify-between">
                    <div>
                      <p className="text-sm font-semibold text-gray-900">{tu.itemName}</p>
                      <p className="text-xs text-gray-500 mt-0.5 font-mono">
                        {tu.barcodeCode} · {tu.itemCode}
                      </p>
                      {formatPurity(tu.purity) && (
                        <p className="text-xs text-gray-400 mt-0.5">순도 {formatPurity(tu.purity)}</p>
                      )}
                    </div>
                    <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${
                      tu.status === "미사용" ? "bg-emerald-100 text-emerald-700" :
                      tu.status === "사용중" ? "bg-blue-100 text-blue-700" :
                      tu.status === "판매완료" ? "bg-purple-100 text-purple-700" :
                      "bg-gray-100 text-gray-500"
                    }`}>
                      {tu.status === "미사용" ? t.target.statusAvailable :
                       tu.status === "사용중" ? t.target.statusUsing :
                       tu.status === "판매완료" ? "판매완료" : t.target.statusDisposed}
                    </span>
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* 타겟 정보 + 측정 입력 */}
      {selectedTarget && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 items-stretch">

          {/* 왼쪽: 타겟 정보 카드 */}
          <div className="bg-white rounded-2xl border border-gray-100 p-5 flex flex-col">
            {/* 헤더 */}
            <div className="flex items-center justify-between mb-4">
              <h2 className="font-bold text-gray-900">{t.target.infoTitle}</h2>
              {statusInfo && <span className={`text-xs font-semibold px-3 py-1 rounded-full ${statusInfo.color}`}>{statusInfo.label}</span>}
            </div>

            {/* 정보 필드 — flex-1로 남은 공간 채움 */}
            <div className="flex-1 space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div><p className="text-xs text-gray-400 mb-1">{t.target.targetIdLabel}</p><p className="text-sm font-semibold text-gray-900">{selectedTarget.id}</p></div>
                <div><p className="text-xs text-gray-400 mb-1">{t.target.barcodeLabel}</p><p className="text-sm font-mono font-semibold text-gray-900 truncate">{selectedTarget.barcodeCode}</p></div>
                <div><p className="text-xs text-gray-400 mb-1">{t.target.itemCodeLabel}</p><p className="text-sm text-gray-700 truncate">{selectedTarget.itemCode || "-"}</p></div>
                <div><p className="text-xs text-gray-400 mb-1">{t.target.itemNameLabel}</p><p className="text-sm text-gray-700 truncate">{selectedTarget.itemName || "-"}</p></div>
                <div><p className="text-xs text-gray-400 mb-1">{t.target.purityLabel}</p><p className="text-sm text-gray-700">{formatPurity(selectedTarget.purity) ?? "-"}</p></div>
              </div>
              <div>
                <p className="text-xs text-gray-400 mb-1">{t.target.materialNameLabel}</p>
                <input type="text" value={selectedTarget.materialName}
                  onChange={e => setSelectedTarget({ ...selectedTarget, materialName: e.target.value })}
                  className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 outline-none" />
              </div>

              {/* 무게 요약 — API가 이미 주던 값. 소진 기준값이 없는 품목에서도 보여야 한다.
                  측정 기록이 없는 신규 타겟(둘 다 null)이면 통째로 숨긴다.
                  consumedG는 서버에서 0으로 클램프돼 오므로 화면에서 다시 계산하지 않는다. */}
              {(selectedTarget.firstWeight != null || selectedTarget.currentWeight != null) && (
                <div className="grid grid-cols-3 gap-3">
                  <div>
                    <p className="text-xs text-gray-400 mb-1">{t.target.firstWeightLabel}</p>
                    <p className="text-sm font-semibold text-gray-900">{formatWeight(selectedTarget.firstWeight ?? null)}</p>
                  </div>
                  <div>
                    <p className="text-xs text-gray-400 mb-1">{t.target.currentWeight}</p>
                    <p className="text-sm font-semibold text-gray-900">{formatWeight(selectedTarget.currentWeight ?? null)}</p>
                  </div>
                  <div>
                    <p className="text-xs text-gray-400 mb-1">{t.target.consumedLabel}</p>
                    <p className="text-sm font-semibold text-gray-900">{formatWeight(selectedTarget.consumedG ?? null)}</p>
                  </div>
                </div>
              )}

              {/* 소진 알림 진행 — 품목에 기준값이 설정된 경우만 표시 */}
              {selectedTarget.consumeAlertG != null && selectedTarget.consumedG != null && (() => {
                const alertG = selectedTarget.consumeAlertG!;
                const used   = selectedTarget.consumedG!;
                const pct    = alertG > 0 ? Math.min(100, Math.round((used / alertG) * 100)) : 0;
                const over   = used >= alertG;
                return (
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <p className="text-xs text-gray-400">{t.target.consumeLabel}</p>
                      <p className={`text-xs font-semibold ${over ? "text-rose-600" : "text-gray-600"}`}>
                        {used.toFixed(3)}g / {alertG}g ({pct}%)
                      </p>
                    </div>
                    <div className="w-full h-2 bg-gray-100 rounded-full overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all ${
                          over ? "bg-rose-500" : pct >= 80 ? "bg-amber-500" : "bg-blue-500"
                        }`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    {over && <p className="mt-1 text-xs text-rose-500">{t.target.consumeOver}</p>}
                  </div>
                );
              })()}

              {/* 최근 사진 — 사진이 없으면 빈 자리를 만들지 않는다.
                  썸네일 스타일은 아래 타임라인 그리드와 통일. */}
              {photos.length > 0 && (
                <div>
                  <p className="text-xs text-gray-400 mb-1">{t.target.photoRecentTitle}</p>
                  <div className="grid grid-cols-4 gap-2">
                    {photos.slice(0, 3).map((p, i) => (
                      <button
                        key={p.id}
                        onClick={() => openLightbox(photos, i)}
                        className="relative aspect-square overflow-hidden rounded-xl bg-gray-100 border border-gray-100 hover:ring-2 hover:ring-blue-400 transition"
                      >
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={assetPath(`/api/target-photos/${p.id}?thumb=1`)}
                          alt={p.fileName}
                          loading="lazy"
                          className="h-full w-full object-cover"
                        />
                        <div className="absolute inset-x-0 top-0 flex flex-wrap gap-1 p-1">
                          {p.matchStatus === "candidate" && (
                            <span className="text-[9px] font-semibold px-1.5 py-0.5 rounded-md bg-amber-500/90 text-white">
                              {t.target.photoCandidate}
                            </span>
                          )}
                          {p.matchStatus === "unmatched" && (
                            <span className="text-[9px] font-semibold px-1.5 py-0.5 rounded-md bg-gray-500/80 text-white">
                              {t.target.photoUnmatched}
                            </span>
                          )}
                        </div>
                      </button>
                    ))}
                    {photos.length > 3 && (
                      <button
                        onClick={() => {
                          setShowPhotos(true);
                          // 섹션이 화면 밖이면 펼쳐도 티가 안 나므로 같이 스크롤한다
                          requestAnimationFrame(() => {
                            photoTimelineRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
                          });
                        }}
                        className="aspect-square rounded-xl border border-dashed border-gray-200 bg-gray-50 text-xs font-semibold text-gray-500 hover:border-blue-300 hover:text-blue-600 transition"
                      >
                        {t.target.photoMore(photos.length - 3)}
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* 버튼 — mt-auto로 하단 고정 */}
            <div className="mt-4 space-y-2">
              <div className="flex gap-2">
                <button onClick={handleSaveInfo} disabled={saving}
                  className="flex-1 flex items-center justify-center gap-2 px-4 py-2.5 bg-blue-500 text-white rounded-xl text-sm font-semibold hover:bg-blue-600 disabled:opacity-60">
                  <Save size={16} />{saving ? t.common.saving : t.target.saveInfo}
                </button>
                {selectedTarget.status !== "폐기" && (
                  <button onClick={handleDispose} disabled={saving}
                    className={`flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold disabled:opacity-60 transition-all ${
                      disposeConfirm
                        ? "bg-rose-600 text-white hover:bg-rose-700 animate-pulse"
                        : "bg-rose-500 text-white hover:bg-rose-600"
                    }`}>
                    <AlertTriangle size={16} />{disposeConfirm ? t.target.disposeConfirm : t.target.dispose}
                  </button>
                )}
              </div>
              {disposeConfirm && (
                <p className="text-xs text-rose-500 text-center">{t.target.disposeHint} <button onClick={() => setDisposeConfirm(false)} className="underline">{t.common.cancel}</button></p>
              )}
            </div>
          </div>

          {/* 오른쪽: 무게 측정 입력 카드 */}
          <div className="bg-white rounded-2xl border border-gray-100 p-5 flex flex-col">
            <h2 className="font-bold text-gray-900 mb-4">{t.target.weightTitle}</h2>

            {/* 입력 필드 — flex-1로 남은 공간 채움 */}
            <div className="flex-1 space-y-3">
              <div>
                <label className="block text-xs text-gray-400 mb-1"><span className="inline-flex items-center gap-1"><Weight size={12} />{t.target.weightLabel}</span></label>
                <input type="text" placeholder={(() => {
                    const STORAGE_IDS = [3, 4];
                    const CHAMBER_IDS = [5, 6, 7, 8, 9, 10];
                    const prevLocId = logs.length > 0 ? (logs[0].locationId ?? null) : null;
                    const currLocId = locationId !== "" ? Number(locationId) : null;
                    const isStorageToChamber =
                      prevLocId !== null && currLocId !== null &&
                      STORAGE_IDS.includes(prevLocId) && CHAMBER_IDS.includes(currLocId);
                    return isStorageToChamber ? t.target.weightOptionalPlaceholder : t.target.weightRequiredPlaceholder;
                  })()} value={weight} onChange={(e) => { setWeight(e.target.value); setWeightError(""); }}
                  className="w-full px-3 py-2.5 border border-gray-200 rounded-xl text-sm outline-none focus:ring-2 focus:ring-blue-500" />
                {weightError && (
                  <p className="mt-1 text-xs text-red-500 flex items-center gap-1">
                    <AlertTriangle size={12} />
                    {weightError}
                  </p>
                )}
              </div>
              <div>
                <label className="block text-xs text-gray-400 mb-1"><span className="inline-flex items-center gap-1"><MapPin size={12} />{t.target.locationLabel}</span></label>
                <select value={locationId} onChange={(e) => setLocationId(e.target.value ? Number(e.target.value) : "")}
                  className="w-full px-3 py-2.5 border border-gray-200 rounded-xl text-sm bg-white outline-none">
                  <option value="">{t.target.locationPlaceholder}</option>
                  {locationOptions.map(loc => (
                    <option key={loc.id} value={loc.id}>{loc.name}</option>
                  ))}
                </select>
                <p className="text-xs text-gray-400 mt-1">{t.target.chamberStartHint}</p>
              </div>
              <div>
                <label className="block text-xs text-gray-400 mb-1"><span className="inline-flex items-center gap-1"><FileText size={12} />{t.target.reasonLabel}</span></label>
                <input type="text" placeholder={t.target.reasonPlaceholder} value={reason} onChange={(e) => setReason(e.target.value)}
                  className="w-full px-3 py-2.5 border border-gray-200 rounded-xl text-sm outline-none focus:ring-2 focus:ring-blue-500" />
              </div>

              {/* 측정 사진 — 저장 시 생성된 target_log 에 붙는다 */}
              <PhotoUploader
                key={photoUploaderKey}
                onFilesChange={setPhotoFiles}
                maxFiles={10}
                disabled={saving}
              />
              <div>
                <label className="block text-xs text-gray-400 mb-1">
                  <span className="inline-flex items-center gap-1"><ImageIcon size={12} />{t.target.photoTagLabel}</span>
                </label>
                <select value={photoTag} onChange={(e) => setPhotoTag(e.target.value)}
                  className="w-full px-3 py-2.5 border border-gray-200 rounded-xl text-sm bg-white outline-none">
                  <option value="">{t.target.photoTagNone}</option>
                  <option value="before_sanding">{t.target.photoTagBefore}</option>
                  <option value="after_sanding">{t.target.photoTagAfter}</option>
                </select>
              </div>
            </div>

            {/* 버튼 — mt-auto로 하단 고정 */}
            <button onClick={handleSaveWeight} disabled={saving}
              className="mt-4 w-full flex items-center justify-center gap-2 px-4 py-2.5 bg-emerald-500 text-white rounded-xl text-sm font-semibold hover:bg-emerald-600 disabled:opacity-60">
              <Save size={16} />{saving ? t.common.saving : t.target.saveWeight}
            </button>
          </div>

        </div>
      )}

      {/* 이동 내역 */}
      {selectedTarget && (
        <div className="bg-white rounded-2xl border border-gray-100 p-4 sm:p-5">
          <div className="flex items-center gap-2">
            <button
              onClick={() => setShowMovements(v => !v)}
              className="flex-1 flex items-center gap-2 text-sm font-bold text-gray-900 hover:text-blue-600 transition-colors text-left min-w-0"
            >
              <MapPinned size={16} className="text-blue-500 shrink-0" />
              <span>이동 내역</span>
              {movements.length > 0 && (
                <span className="text-xs text-gray-400 font-normal">
                  ({movements.length}개 위치)
                </span>
              )}
              {movementsMeta.unknownLocationCount > 0 && (
                <span className="text-[11px] bg-amber-50 text-amber-700 px-1.5 py-0.5 rounded-md font-medium">
                  위치 미상 {movementsMeta.unknownLocationCount}건
                </span>
              )}
              <ChevronDown
                size={14}
                className={`ml-auto text-gray-400 transition-transform shrink-0 ${showMovements ? "rotate-180" : ""}`}
              />
            </button>
            <CsvButton
              onClick={handleMovementsCSV}
              disabled={movements.length === 0}
            />
          </div>

          {showMovements && (
            <div className="mt-4 space-y-2">
              {movementsLoading ? (
                <div className="flex items-center justify-center py-6">
                  <Loader2 size={20} className="animate-spin text-blue-500" />
                </div>
              ) : movements.length === 0 ? (
                <p className="text-sm text-gray-400 py-6 text-center">위치 정보가 있는 측정 기록이 없습니다.</p>
              ) : (
                <>
                  <div className="space-y-2">
                    {movements.map((seg, idx) => {
                      const entered = new Date(seg.enteredAt).toLocaleDateString("ko-KR", { timeZone: "Asia/Seoul" });
                      const left = seg.leftAt ? new Date(seg.leftAt).toLocaleDateString("ko-KR", { timeZone: "Asia/Seoul" }) : "현재";
                      const isCurrent = seg.leftAt === null && !movementsMeta.isDisposed;
                      return (
                        <div
                          key={idx}
                          className={`px-4 py-3 rounded-xl border ${
                            isCurrent ? "bg-blue-50/50 border-blue-200" : "bg-gray-50 border-gray-100"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <div className="flex items-center gap-2">
                              <MapPin size={14} className={isCurrent ? "text-blue-500" : "text-gray-400"} />
                              <span className="text-sm font-semibold text-gray-900">
                                {seg.locationName || "(위치 미상)"}
                              </span>
                              {isCurrent && (
                                <span className="text-[11px] bg-blue-500 text-white px-1.5 py-0.5 rounded-md font-semibold">
                                  현재
                                </span>
                              )}
                            </div>
                            <span className="text-xs text-gray-500 font-mono">
                              {entered} ~ {left}
                            </span>
                          </div>
                          <div className="mt-1.5 flex items-center gap-3 text-xs text-gray-500">
                            <span>측정 {seg.measurementCount}회</span>
                            {(seg.firstWeight != null || seg.lastWeight != null) && (
                              <span className="font-mono">
                                {seg.firstWeight != null ? `${seg.firstWeight.toFixed(3)}g` : "-"}
                                {" → "}
                                {seg.lastWeight != null ? `${seg.lastWeight.toFixed(3)}g` : "-"}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  {movementsMeta.isDisposed && (
                    <div className="px-4 py-2.5 rounded-xl bg-rose-50 border border-rose-200 flex items-center gap-2">
                      <AlertTriangle size={14} className="text-rose-500" />
                      <span className="text-xs font-semibold text-rose-700">폐기됨</span>
                      {movementsMeta.disposedAt && (
                        <span className="text-xs text-rose-500 ml-auto font-mono">
                          {new Date(movementsMeta.disposedAt).toLocaleDateString("ko-KR", { timeZone: "Asia/Seoul" })}
                        </span>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* 로그 테이블 */}
      <div className="bg-white rounded-2xl border border-gray-100 overflow-hidden">
        <div className="px-5 py-4 border-b border-gray-100 flex items-center justify-between">
          <h2 className="font-bold text-gray-900">{selectedTarget ? t.target.logTitle(selectedTarget.barcodeCode) : t.target.allLogsTitle}</h2>
          <div className="flex items-center gap-2">
            <span className="text-xs text-gray-400">{t.target.totalCount} {total.toLocaleString()}{t.target.countUnit}</span>
            {!selectedTarget && total > PAGE_LIMIT_COMPACT && (
              <button
                onClick={() => {
                  const next = !logsExpanded;
                  setLogsExpanded(next);
                  fetchLogs(1, undefined, next ? PAGE_LIMIT : PAGE_LIMIT_COMPACT);
                }}
                className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 hover:border-blue-300 hover:text-blue-600 transition"
              >
                {logsExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                {logsExpanded ? t.target.logsShowLess : t.target.logsShowAll}
              </button>
            )}
            <CsvButton onClick={handleExportCSV} disabled={!logs || logs.length === 0} />
          </div>
        </div>
        {loading ? (
          <div className="flex items-center justify-center py-12"><Loader2 size={24} className="animate-spin text-blue-500" /></div>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead><tr className="bg-gray-50 border-b border-gray-100">
                  <th className="text-left text-xs font-semibold text-gray-500 px-5 py-3 whitespace-nowrap cursor-pointer" onClick={() => handleSort("timestamp")}><div className="flex items-center gap-1">{t.target.colTime} <SortIcon field="timestamp" /></div></th>
                  <th className="text-left text-xs font-semibold text-gray-500 px-5 py-3 whitespace-nowrap">{t.inventory.colType}</th>
                  <th className="text-right text-xs font-semibold text-gray-500 px-5 py-3 whitespace-nowrap cursor-pointer" onClick={() => handleSort("weight")}><div className="flex items-center justify-end gap-1">{t.target.colWeight} <SortIcon field="weight" /></div></th>
                  {!selectedTarget && <th className="text-left text-xs font-semibold text-gray-500 px-5 py-3 whitespace-nowrap">{t.inventory.colItem}</th>}
                  {!selectedTarget && <th className="text-left text-xs font-semibold text-gray-500 px-5 py-3 whitespace-nowrap">{t.target.barcodeLabel}</th>}
                  <th className="text-left text-xs font-semibold text-gray-500 px-5 py-3 whitespace-nowrap">{t.target.colStorage}</th>
                  <th className="text-left text-xs font-semibold text-gray-500 px-5 py-3 whitespace-nowrap">{t.target.colReason}</th>
                  <th className="text-left text-xs font-semibold text-gray-500 px-5 py-3 whitespace-nowrap">{t.target.colAuthor}</th>
                  {selectedTarget && <th className="text-left text-xs font-semibold text-gray-500 px-5 py-3 whitespace-nowrap">{t.target.photoAttach}</th>}
                </tr></thead>
                <tbody>
                  {sorted.map((log) => (
                    <tr key={log.id} className="border-b border-gray-50 hover:bg-blue-50/30">
                      <td className="px-5 py-3 text-sm text-gray-600">{log.timestamp}</td>
                      <td className="px-5 py-3"><span className={`text-xs font-semibold px-2.5 py-1 rounded-lg ${log.type === "폐기" ? "bg-rose-50 text-rose-700" : "bg-blue-50 text-blue-700"}`}>{log.type}</span></td>
                      <td className="px-5 py-3 text-sm text-right font-mono font-semibold text-gray-900">{formatWeight(log.weight)}</td>
                      {!selectedTarget && <td className="px-5 py-3 text-sm text-gray-600">{log.itemName}</td>}
                      {!selectedTarget && <td className="px-5 py-3 text-sm font-mono text-gray-500">{log.barcodeCode}</td>}
                      <td className="px-5 py-3 text-sm text-gray-600">{log.location}</td>
                      <td className="px-5 py-3 text-sm text-gray-600">{log.reason}</td>
                      <td className="px-5 py-3 text-sm text-gray-500">{log.userName}</td>
                      {selectedTarget && (
                        <td className="px-5 py-3 text-sm">
                          {(() => {
                            const rowPhotos = photosByLog.get(log.id) ?? [];
                            if (rowPhotos.length === 0) return <span className="text-gray-300">-</span>;
                            return (
                              <button
                                onClick={() => openLightbox(rowPhotos, 0)}
                                className="inline-flex items-center gap-1 text-blue-600 hover:text-blue-700 font-semibold"
                              >
                                <ImageIcon size={14} />
                                {rowPhotos.length}{t.target.photoCountUnit}
                              </button>
                            );
                          })()}
                        </td>
                      )}
                    </tr>
                  ))}
                  {sorted.length === 0 && <tr><td colSpan={selectedTarget ? 9 : 8} className="px-5 py-12 text-center text-sm text-gray-400">{t.target.noLogs}</td></tr>}
                </tbody>
              </table>
            </div>

            {/* 페이지네이션 */}
            {total > logLimit && (
              <div className="px-5 py-3 border-t border-gray-100 flex items-center justify-between">
                <span className="text-xs text-gray-400">
                  {((page - 1) * logLimit + 1).toLocaleString()}–{Math.min(page * logLimit, total).toLocaleString()} / {total.toLocaleString()}{t.target.countUnit}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => fetchLogs(page - 1, selectedTarget?.barcodeCode)}
                    disabled={page <= 1}
                    className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {t.common.prev}
                  </button>
                  <span className="text-xs text-gray-500 min-w-[60px] text-center">
                    {page} / {Math.ceil(total / logLimit)}
                  </span>
                  <button
                    onClick={() => fetchLogs(page + 1, selectedTarget?.barcodeCode)}
                    disabled={page >= Math.ceil(total / logLimit)}
                    className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {t.common.next}
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
      {/* 사진 타임라인 — 그 타겟의 전체 사진을 촬영일 순으로 (기본 접힘) */}
      {selectedTarget && (
        <div ref={photoTimelineRef} className="bg-white rounded-2xl border border-gray-100 p-4 sm:p-5">
          <button
            onClick={() => setShowPhotos(v => !v)}
            className="w-full flex items-center gap-2 text-sm font-bold text-gray-900 hover:text-blue-600 transition-colors text-left min-w-0"
          >
            <ImageIcon size={16} className="text-blue-500 shrink-0" />
            <span>{t.target.photoTimelineTitle}</span>
            {photos.length > 0 && (
              <span className="text-xs text-gray-400 font-normal">
                ({photos.length}{t.target.photoCountUnit})
              </span>
            )}
            <ChevronDown
              size={14}
              className={`ml-auto text-gray-400 transition-transform shrink-0 ${showPhotos ? "rotate-180" : ""}`}
            />
          </button>

          {showPhotos && (
            <div className="mt-4">
              {photosLoading ? (
                <div className="flex items-center justify-center py-6">
                  <Loader2 size={20} className="animate-spin text-blue-500" />
                </div>
              ) : photos.length === 0 ? (
                <p className="text-sm text-gray-400 py-6 text-center">{t.target.photoNone}</p>
              ) : (
                <div className="space-y-5">
                  {photoGroups.map((group, gi) => {
                    const log = group.date ? logByDate.get(group.date) : undefined;
                    // 감소량은 바로 아래(더 오래된) 그룹과 비교. 양쪽 무게가 다 있을 때만.
                    let deltaText: string | null = null;
                    const nextGroup = photoGroups[gi + 1];
                    const nextLog = nextGroup?.date ? logByDate.get(nextGroup.date) : undefined;
                    if (log?.weight != null && nextLog?.weight != null) {
                      const diff = Number(log.weight) - Number(nextLog.weight);
                      const sign = diff > 0 ? "+" : diff < 0 ? "\u2212" : "";
                      deltaText = `${sign}${formatWeight(Math.abs(diff))}`;
                    }
                    return (
                      <div key={group.date || "unknown"}>
                        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 border-b border-gray-100 pb-1.5 mb-2">
                          <span className="text-xs font-bold text-gray-900 font-mono">
                            {group.date || t.target.photoDateUnknown}
                          </span>
                          {log?.weight != null && (
                            <span className="text-xs text-gray-500">· {formatWeight(Number(log.weight))}</span>
                          )}
                          {log?.location && (
                            <span className="text-xs text-gray-400 truncate">· {log.location}</span>
                          )}
                          {deltaText && (
                            <span className="ml-auto text-xs font-semibold text-gray-500 font-mono shrink-0">
                              {deltaText}
                            </span>
                          )}
                        </div>
                        <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-2">
                          {group.items.map(({ photo: p, idx }) => (
                            <button
                              key={p.id}
                              onClick={() => openLightbox(photos, idx)}
                              className="relative aspect-square overflow-hidden rounded-xl bg-gray-100 border border-gray-100 hover:ring-2 hover:ring-blue-400 transition"
                            >
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img
                                src={assetPath(`/api/target-photos/${p.id}?thumb=1`)}
                                alt={p.fileName}
                                loading="lazy"
                                className="h-full w-full object-cover"
                              />
                              <div className="absolute inset-x-0 top-0 flex flex-wrap gap-1 p-1">
                                {p.tag && (
                                  <span className="text-[9px] font-semibold px-1.5 py-0.5 rounded-md bg-blue-500/90 text-white">
                                    {photoTagLabel(p.tag)}
                                  </span>
                                )}
                                {p.matchStatus === "candidate" && (
                                  <span className="text-[9px] font-semibold px-1.5 py-0.5 rounded-md bg-amber-500/90 text-white">
                                    {t.target.photoCandidate}
                                  </span>
                                )}
                                {p.matchStatus === "unmatched" && (
                                  <span className="text-[9px] font-semibold px-1.5 py-0.5 rounded-md bg-gray-500/80 text-white">
                                    {t.target.photoUnmatched}
                                  </span>
                                )}
                              </div>
                            </button>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {!selectedTarget && (
        <TargetPhotoGallery onOpenPhoto={openLightbox} />
      )}

      {/* 라이트박스 */}
      {lightbox && lightbox.list[lightbox.idx] && (
        <div
          className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4"
          onClick={() => setLightbox(null)}
        >
          <div
            className="relative max-w-4xl w-full max-h-full flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 mb-2">
              <span className="text-xs text-white/70 font-mono truncate">
                {lightbox.list[lightbox.idx].fileName}
              </span>
              {lightbox.list[lightbox.idx].tag && (
                <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-md bg-blue-500 text-white shrink-0">
                  {photoTagLabel(lightbox.list[lightbox.idx].tag)}
                </span>
              )}
              {lightbox.list[lightbox.idx].matchStatus === "candidate" && (
                <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-md bg-amber-500 text-white shrink-0">
                  {t.target.photoCandidate}
                </span>
              )}
              {lightbox.list[lightbox.idx].matchStatus === "unmatched" && (
                <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-md bg-gray-500 text-white shrink-0">
                  {t.target.photoUnmatched}
                </span>
              )}
              {!selectedTarget && lightbox.list[lightbox.idx].barcodeCode && (
                <button
                  onClick={() => {
                    const code = lightbox.list[lightbox.idx].barcodeCode!;
                    setLightbox(null);
                    setSearchType("바코드");
                    setBarcodeInput(code);
                    fetchLogs(1, code);
                    window.scrollTo({ top: 0, behavior: "smooth" });
                  }}
                  className="text-[10px] font-semibold px-2 py-0.5 rounded-md bg-white/15 text-white hover:bg-white/25 shrink-0"
                >
                  {t.target.galleryGoTarget}
                </button>
              )}
              <span className="text-xs text-white/50 ml-auto shrink-0">
                {lightbox.idx + 1} / {lightbox.list.length}
              </span>
              <button
                onClick={() => setLightbox(null)}
                aria-label={t.target.photoClose}
                className="p-1.5 rounded-lg text-white/70 hover:bg-white/10 shrink-0"
              >
                <X size={18} />
              </button>
            </div>

            <div className="relative flex-1 min-h-0 flex items-center justify-center">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={assetPath(`/api/target-photos/${lightbox.list[lightbox.idx].id}`)}
                alt={lightbox.list[lightbox.idx].fileName}
                className="max-h-[70vh] max-w-full object-contain rounded-xl bg-black"
              />
              {lightbox.list.length > 1 && (
                <>
                  <button
                    onClick={() => movePhoto(-1)}
                    aria-label={t.target.photoPrev}
                    className="absolute left-1 top-1/2 -translate-y-1/2 p-2 rounded-full bg-black/50 text-white hover:bg-black/70"
                  >
                    <ChevronLeft size={20} />
                  </button>
                  <button
                    onClick={() => movePhoto(1)}
                    aria-label={t.target.photoNext}
                    className="absolute right-1 top-1/2 -translate-y-1/2 p-2 rounded-full bg-black/50 text-white hover:bg-black/70"
                  >
                    <ChevronRight size={20} />
                  </button>
                </>
              )}
            </div>

            {/* 삭제 — 브라우저 모달 대신 인라인 2단계 확인 */}
            <div className="mt-3 flex items-center justify-center gap-2">
              <button
                onClick={handleDeletePhoto}
                disabled={photoDeleting}
                className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold disabled:opacity-60 ${
                  photoDeleteConfirm
                    ? "bg-rose-500 text-white hover:bg-rose-600"
                    : "bg-white/10 text-white hover:bg-white/20"
                }`}
              >
                <Trash2 size={14} />
                {photoDeleteConfirm ? t.target.photoDeleteConfirm : t.target.photoDelete}
              </button>
              {photoDeleteConfirm && (
                <button
                  onClick={() => setPhotoDeleteConfirm(false)}
                  className="text-xs text-white/70 underline"
                >
                  {t.common.cancel}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {showCameraScanner && (
        <BarcodeCameraScanner
          onDetected={code => {
            setShowCameraScanner(false);
            setSearchType("바코드");
            setBarcodeInput(code);
            fetchLogs(1, code);
          }}
          onClose={() => setShowCameraScanner(false)}
        />
      )}
      {showSlotCamera && (
        <BarcodeCameraScanner
          onDetected={code => {
            setShowSlotCamera(false);
            setSlotSearchType("바코드");
            setSlotSearchQuery(code.toUpperCase());
          }}
          onClose={() => setShowSlotCamera(false)}
        />
      )}
    </div>
  );
}
