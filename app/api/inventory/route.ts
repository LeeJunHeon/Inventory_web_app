import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getWaferInboundBlockReason, waferSpecSearchWhere } from "@/lib/waferSpecServer";
import { WAFER_CATEGORY, formatWaferSpecSummary } from "@/lib/waferSpec";
import { requireAuth, getSessionUser, getSessionUserId, logActivity } from "@/lib/auth-helpers";
import { buildInventoryTxDetail, formatInventoryTxDetail, inventoryTxHeader } from "@/lib/logDetail";
import { LOT_CONSUME_TYPES, MOVE_IN, MOVE_OUT, recordAutoTransition, resolveAutoTransitionRevert } from "@/lib/txTypes";
import { kstTodayDbDate } from "@/lib/kst";
import {
  TARGET_CATEGORY, formatPurity, isPurityEmpty, parsePuritySearch, purityToText, txUnitId, txUnitPurity, validateTargetPurity,
} from "@/lib/targetPurity";


// "이동"은 클라이언트가 보내는 별칭 — 서버가 이동출고/이동입고 두 행으로 변환한다.
// 이동출고/이동입고는 직접 제출을 막기 위해 여기에 넣지 않는다.
const VALID_TYPES = ["입고", "출고", "불출", "충진 입고", "사용중", "폐기", "이동"];

/** 타겟 행의 이름 아래 줄 — "순도 99.99%". 순도 없으면 null */
function purityText(v: number | null): string | null {
  const f = formatPurity(v);
  return f ? `순도 ${f}` : null;
}

/** activity_log.snapshot 에 굳혀 둘 inventory_tx 스칼라 컬럼 전체 */
function txRowSnapshot(row: {
  id: number; txNo: string | null; txDate: Date; txType: string;
  itemId: number; targetUnitId: number | null; qty: number;
  unitPrice: unknown; amount: unknown; partnerId: number | null;
  txReasonId: number | null; locationId: number | null; userId: number | null;
  memo: string | null; refTxNo: string | null; barcodeId: number | null;
  currency: string | null; exchangeRateAtEntry: unknown; createdAt: Date | null;
}): Record<string, unknown> {
  return {
    id: row.id, txNo: row.txNo, txDate: row.txDate, txType: row.txType,
    itemId: row.itemId, targetUnitId: row.targetUnitId, qty: row.qty,
    unitPrice: row.unitPrice, amount: row.amount, partnerId: row.partnerId,
    txReasonId: row.txReasonId, locationId: row.locationId, userId: row.userId,
    memo: row.memo, refTxNo: row.refTxNo, barcodeId: row.barcodeId,
    currency: row.currency, exchangeRateAtEntry: row.exchangeRateAtEntry,
    createdAt: row.createdAt,
  };
}

/**
 * 참조 전표(refTxNo) 무결성 검증 — 품목/위치 일치 + 잔여수량 이내.
 * POST(신규)와 PUT(수정)에서 공유한다. 위반 시 사용자 메시지를, 통과 시 null을 반환.
 * excludeTxId: 수정 시 자기 자신의 기존 qty를 소비량에서 제외하기 위한 id.
 */
async function validateRefIntegrity(opts: {
  txType: string;
  itemId: number;
  locationId: number;
  qty: number;
  refTxNo: string;
  excludeTxId?: number;
}): Promise<string | null> {
  const { txType, itemId, locationId, qty, refTxNo, excludeTxId } = opts;
  const exclude = excludeTxId ? { NOT: { id: excludeTxId } } : {};

  const refInbound = await prisma.inventoryTx.findUnique({
    where: { txNo: refTxNo },
    select: { qty: true, itemId: true, locationId: true, txType: true },
  });
  // 존재하지 않는 참조 전표를 가리키면(예: ref_tx_no="7" vs 실제 tx_no="07")
  // 아래 무결성 검증들이 조용히 스킵되므로 명시적으로 거부한다.
  if (!refInbound) return `참조 전표(${refTxNo})를 찾을 수 없습니다.`;

  const isInboundRef =
    refInbound.txType === "입고" || refInbound.txType === "충진 입고" || refInbound.txType === MOVE_IN;

  if (txType === "폐기" && refInbound.txType === "사용중") {
    // 사용중 건 폐기 — 보유수량은 사용중 시점에 이미 차감되었으므로 여기서 또 깎지 않는다
    if (refInbound.itemId !== itemId) {
      return "참조 사용중 건의 품목과 폐기 품목이 일치하지 않습니다.";
    }
    if (refInbound.locationId !== locationId) {
      return "참조 사용중 건의 위치와 폐기 위치가 일치하지 않습니다.";
    }
    const disposed = await prisma.inventoryTx.aggregate({
      where: { refTxNo, txType: "폐기", ...exclude },
      _sum: { qty: true },
    });
    const remainQty = refInbound.qty - (disposed._sum.qty ?? 0);
    if (qty > remainQty) {
      return `수량 초과: 해당 사용중 건의 폐기 가능 수량은 ${remainQty}개입니다. (요청: ${qty}개)`;
    }
    return null;
  }

  if (isInboundRef) {
    if (refInbound.itemId !== itemId) {
      return "참조 입고 건의 품목과 출고 품목이 일치하지 않습니다.";
    }
    if (refInbound.locationId !== locationId) {
      return "참조 입고 건의 위치와 출고 위치가 일치하지 않습니다.";
    }
    const consumed = await prisma.inventoryTx.aggregate({
      where: { refTxNo, txType: { in: LOT_CONSUME_TYPES }, ...exclude },
      _sum: { qty: true },
    });
    const remainQty = refInbound.qty - (consumed._sum.qty ?? 0);
    if (qty > remainQty) {
      return `수량 초과: 해당 입고건의 잔여수량은 ${remainQty}개입니다. (요청: ${qty}개)`;
    }
    return null;
  }

  if (txType === "폐기") return "폐기는 입고 건 또는 사용중 건만 참조할 수 있습니다.";
  return "참조 전표가 입고 건이 아닙니다.";
}

/** PUT body 의 단가 — 빈 값은 null(비움), 숫자가 아니면 undefined(거부) */
function moneyOrNull(v: unknown): number | null | undefined {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** PUT body 의 id 값 — 빈 값·0 은 null */
function idOrNull(v: unknown): number | null {
  return v ? Number(v) : null;
}

/** 참조 전표(refTxNo)가 반드시 있어야 하는 유형 */
const REF_REQUIRED_TYPES = ["출고", "불출", "사용중", "폐기"];

/** 수정(PUT)에서 서로 바꿀 수 있는 구분 — 셋 다 보유수량·입고분 잔여에서 똑같이 빠지므로
 *  이 사이의 변경은 재고 숫자를 바꾸지 않는다. */
const SWAPPABLE_TYPES = ["출고", "불출", "사용중"];

/** 재고 원장에 허용되는 위치 — 본사(1)/공덕(2)만.
 *  챔버·Vault 등 세부 물리 위치는 target_log·chamber_slot·ald_port_slot의 영역이다. */
const VALID_LOCATION_IDS = [1, 2];

/** GET all=true 의 안전 상한 */
const ALL_MAX = 50000;

// GET /api/inventory
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const search    = searchParams.get("search")    || "";
    const type      = searchParams.get("type")      || "";
    const category  = searchParams.get("category")  || "";
    const startDate = searchParams.get("startDate") || "";
    const endDate   = searchParams.get("endDate")   || "";
    const exact     = searchParams.get("exact") === "true";

    const andConditions: any[] = [];

    if (type && type !== "전체") {
      // "이동"은 목록 필터용 별칭 — 쌍 전표 둘 다 매칭
      andConditions.push(
        type === "이동" ? { txType: { in: [MOVE_OUT, MOVE_IN] } } : { txType: type }
      );
    }

    if (startDate || endDate) {
      const dateFilter: Record<string, Date> = {};
      if (startDate) dateFilter.gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        dateFilter.lte = end;
      }
      andConditions.push({ txDate: dateFilter });
    }

    if (category && category !== "전체") {
      andConditions.push({ item: { category: { name: category } } });
    }

    const locationId = searchParams.get("locationId");
    if (locationId) {
      andConditions.push({ locationId: Number(locationId) });
    }

    const searchField = searchParams.get("searchField") || "전체";
    // exact=true면 품목명/품목코드/거래처도 정확히 일치로 검색 (바코드는 항상 equals)
    const textMatch = (value: string) =>
      exact
        ? { equals: value, mode: "insensitive" as const }
        : { contains: value, mode: "insensitive" as const };
    // 검색어가 순도 숫자로 읽히면 실물 순도 일치도 OR 로 (항상 숫자 equals)
    const puritySearch = parsePuritySearch(search);
    const purityWhere = puritySearch != null
      ? [
          { targetUnit: { purity: puritySearch } },
          { barcode: { targetUnit: { purity: puritySearch } } },
        ]
      : [];
    if (search) {
      if (searchField === "품목명") {
        andConditions.push({ item: { name: textMatch(search) } });
      } else if (searchField === "품목코드") {
        andConditions.push({ item: { code: textMatch(search) } });
      } else if (searchField === "바코드") {
        andConditions.push({ barcode: { code: { equals: search, mode: "insensitive" } } });
      } else if (searchField === "거래처") {
        andConditions.push({ partner: { name: textMatch(search) } });
      } else if (searchField === "품목스펙") {
        andConditions.push({ item: waferSpecSearchWhere(search, exact) });
      } else if (searchField === "순도") {
        // 순도는 항상 숫자 일치 — 숫자로 읽히지 않으면 결과 0건
        andConditions.push(puritySearch != null ? { OR: purityWhere } : { id: { in: [] } });
      } else {
        andConditions.push({
          OR: [
            { item: { name: textMatch(search) } },
            { item: { code: textMatch(search) } },
            { barcode: { code: exact
              ? { equals: search, mode: "insensitive" as const }
              : { contains: search, mode: "insensitive" as const } } },
            { partner: { name: textMatch(search) } },
            { item: waferSpecSearchWhere(search, exact) },
            ...purityWhere,
          ],
        });
      }
    }

    const where = andConditions.length > 0 ? { AND: andConditions } : {};

    // all=true: 같은 조건으로 페이지네이션 없이 전부 (엑셀 내보내기용, 안전 상한 ALL_MAX)
    const all   = searchParams.get("all") === "true";
    const page  = parseInt(searchParams.get("page")  ?? "1",  10);
    const limit = parseInt(searchParams.get("limit") ?? "50", 10);
    const skip  = (page - 1) * limit;

    const sortFieldParam = searchParams.get("sortField") ?? "date";
    const sortDirParam   = (searchParams.get("sortDir") ?? "desc") as "asc" | "desc";

    const orderByMap: Record<string, any> = {
      id:     { id: sortDirParam },
      date:   [{ txDate: sortDirParam }, { id: sortDirParam }],
      qty:    { qty: sortDirParam },
      amount: { amount: sortDirParam },
      // 순도 없는 행은 오름·내림 모두 맨 뒤
      purity: [
        { targetUnit: { purity: { sort: sortDirParam, nulls: "last" } } },
        { txDate: "desc" }, { id: "desc" },
      ],
    };
    const orderBy = orderByMap[sortFieldParam] ?? [{ txDate: "desc" }, { id: "desc" }];

    const [total, transactions] = await Promise.all([
      prisma.inventoryTx.count({ where }),
      prisma.inventoryTx.findMany({
        where,
        include: {
          item:     { include: { category: true, waferSpec: true } },
          partner:  true,
          barcode:  { include: { targetUnit: { select: { purity: true } } } },
          location: true,
          txReason: true,
          user:     true,
          targetUnit: { select: { purity: true } },
        },
        orderBy,
        take: all ? ALL_MAX : limit,
        skip: all ? 0 : skip,
      }),
    ]);

    const sessionUser = await getSessionUser();
    const isEmployee = !("error" in sessionUser) && sessionUser.role === "employee";

    const result = transactions.map((tx) => ({
      id:         tx.id,
      txNo:       tx.txNo        || "",
      date:       tx.txDate.toISOString().split("T")[0].replace(/-/g, "."),
      type:       tx.txType,
      category:   tx.item.category.name,
      code:       tx.item.code,
      name:       tx.item.name,
      price:      isEmployee ? null : (tx.unitPrice != null ? Number(tx.unitPrice) : null),
      qty:        tx.qty,
      amount:     isEmployee ? null : (tx.amount    != null ? Number(tx.amount)    : null),
      currency:   tx.currency ?? "KRW",
      exchangeRateAtEntry: tx.exchangeRateAtEntry != null ? Number(tx.exchangeRateAtEntry) : null,
      partner:    tx.partner?.name   || "",
      memo:       tx.memo            || "",
      barcode:    tx.barcode?.code   || "",
      barcodeMemo: tx.barcode?.memo  ?? null,
      location:   tx.location?.name  || "",
      locationId: tx.locationId,
      refTxNo:    tx.refTxNo    ?? null,
      itemId:     tx.itemId,
      barcodeId:  tx.barcodeId  ?? null,
      targetUnitId: txUnitId(tx),
      purity:     txUnitPurity(tx),
      partnerId:  tx.partnerId  ?? null,
      txReasonId: tx.txReasonId ?? null,
      txReason:   tx.txReason?.name  || "",
      userName:   tx.user?.name      ?? null,
      itemSpec:   formatWaferSpecSummary(tx.item.waferSpec, { labeled: true }),
      itemSpecShort: tx.item.category.name === WAFER_CATEGORY
        ? formatWaferSpecSummary(tx.item.waferSpec, { labeled: false })
        : tx.item.category.name === TARGET_CATEGORY
          ? purityText(txUnitPurity(tx))
          : null,
      createdAt:  tx.createdAt?.toISOString() ?? null,
    }));

    return NextResponse.json({ data: result, total, page, limit });
  } catch (error) {
    console.error("GET /api/inventory error:", error);
    return NextResponse.json({ error: "데이터 조회 실패" }, { status: 500 });
  }
}

// POST /api/inventory — 새 재고 트랜잭션 생성
export async function POST(request: NextRequest) {
  const authResult = await requireAuth();
  if ("error" in authResult) {
    return NextResponse.json({ error: authResult.error }, { status: authResult.status });
  }
  try {
    const sessionUserId = await getSessionUserId();

    const body = await request.json();

    // 이동 쌍 전표는 서버만 만든다 — 클라이언트 직접 제출 차단
    if (body.txType === MOVE_OUT || body.txType === MOVE_IN) {
      return NextResponse.json(
        { error: "이동출고/이동입고는 직접 등록할 수 없습니다. 구분 '이동'으로 등록하세요." },
        { status: 400 }
      );
    }
    if (!body.txType || !VALID_TYPES.includes(body.txType)) {
      return NextResponse.json({ error: "구분은 입고/출고/불출/사용중/폐기/이동 중 하나여야 합니다." }, { status: 400 });
    }
    if (!body.itemId) {
      return NextResponse.json({ error: "품목을 선택해주세요." }, { status: 400 });
    }
    if (!body.qty || Number(body.qty) <= 0) {
      return NextResponse.json({ error: "수량은 1 이상이어야 합니다." }, { status: 400 });
    }
    if (!body.txDate || isNaN(new Date(body.txDate).getTime())) {
      return NextResponse.json({ error: "유효한 날짜를 입력해주세요." }, { status: 400 });
    }
    if (!body.locationId) {
      return NextResponse.json({ error: "위치를 선택해주세요." }, { status: 400 });
    }
    if (!VALID_LOCATION_IDS.includes(Number(body.locationId))) {
      return NextResponse.json({ error: "위치는 본사 또는 공덕만 선택할 수 있습니다." }, { status: 400 });
    }
    // ── 이동 전용 검증 ─────────────────────────────────
    // REF_REQUIRED_TYPES 경로에 태우지 않는다: 그 경로의 가격복사 블록은
    // "참조 건과 같은 위치"를 요구하는데, 이동은 정의상 위치가 달라야 한다.
    type MoveSource = {
      txNo: string | null; txType: string; itemId: number; locationId: number;
      qty: number; barcodeId: number | null; targetUnitId: number | null;
      unitPrice: unknown; currency: string | null; exchangeRateAtEntry: unknown;
    };
    let moveSource: MoveSource | null = null;

    if (body.txType === "이동") {
      if (!body.refTxNo) {
        return NextResponse.json(
          { error: "이동할 원본 로트(참조 전표)를 선택해주세요." },
          { status: 400 }
        );
      }
      const src = await prisma.inventoryTx.findUnique({
        where:  { txNo: body.refTxNo },
        select: {
          txNo: true, txType: true, itemId: true, locationId: true, qty: true,
          barcodeId: true, targetUnitId: true,
          unitPrice: true, currency: true, exchangeRateAtEntry: true,
        },
      });
      if (!src) {
        return NextResponse.json(
          { error: `참조 전표(${body.refTxNo})를 찾을 수 없습니다.` },
          { status: 400 }
        );
      }
      if (src.txType !== "입고" && src.txType !== "충진 입고" && src.txType !== MOVE_IN) {
        return NextResponse.json(
          { error: "이동은 입고 로트만 참조할 수 있습니다." },
          { status: 400 }
        );
      }
      if (src.itemId !== Number(body.itemId)) {
        return NextResponse.json(
          { error: "참조 입고 건의 품목과 이동 품목이 일치하지 않습니다." },
          { status: 400 }
        );
      }
      if (Number(body.locationId) === src.locationId) {
        return NextResponse.json(
          { error: "출발지와 도착지가 같습니다. 다른 위치를 선택하세요." },
          { status: 400 }
        );
      }
      const consumed = await prisma.inventoryTx.aggregate({
        where: { refTxNo: body.refTxNo, txType: { in: LOT_CONSUME_TYPES } },
        _sum:  { qty: true },
      });
      const remainQty = src.qty - (consumed._sum.qty ?? 0);
      if (Number(body.qty) > remainQty) {
        return NextResponse.json(
          { error: `수량 초과: 해당 로트의 잔여수량은 ${remainQty}개입니다. (요청: ${body.qty}개)` },
          { status: 400 }
        );
      }
      if (body.barcodeId && src.barcodeId !== Number(body.barcodeId)) {
        return NextResponse.json(
          { error: "스캔한 바코드가 원본 로트의 바코드와 다릅니다." },
          { status: 400 }
        );
      }
      moveSource = src;
    }

    if (REF_REQUIRED_TYPES.includes(body.txType) && !body.refTxNo) {
      return NextResponse.json({ error: "출고/불출/사용중/폐기 시 참조 전표번호가 필요합니다." }, { status: 400 });
    }

    // 출고/불출/사용중/폐기 시 바코드 연결 품목 검증
    if (REF_REQUIRED_TYPES.includes(body.txType) && !body.barcodeId) {
      const barcodeCount = await prisma.barcode.count({
        where: { itemId: Number(body.itemId), isActive: "Y" },
      });
      if (barcodeCount > 0) {
        return NextResponse.json(
          { error: "해당 품목은 바코드 스캔이 필요합니다." },
          { status: 400 }
        );
      }
    }

    // 바코드와 품목 불일치 검증
    if (body.barcodeId) {
      const barcode = await prisma.barcode.findUnique({
        where: { id: Number(body.barcodeId) },
        select: { itemId: true, targetUnit: { select: { itemId: true } } },
      });
      const barcodeItemId = barcode?.itemId ?? barcode?.targetUnit?.itemId;
      if (barcodeItemId && barcodeItemId !== Number(body.itemId)) {
        return NextResponse.json(
          { error: "바코드와 품목이 일치하지 않습니다." },
          { status: 400 }
        );
      }
    }

    // 바코드 중복 입고 방지 (전 카테고리, 바코드=입고 로트 1:1)
    if (body.txType === "입고" && body.barcodeId) {
      const barcode = await prisma.barcode.findUnique({
        where: { id: Number(body.barcodeId) },
        select: { code: true },
      });
      if (barcode) {
        const existingInbound = await prisma.inventoryTx.findFirst({
          where: { barcodeId: Number(body.barcodeId), txType: "입고" },
          select: { txNo: true },
        });
        if (existingInbound) {
          return NextResponse.json(
            { error: `해당 바코드(${barcode.code})는 이미 입고 전표 ${existingInbound.txNo}에 사용되었습니다. 새 입고에는 [생성] 버튼으로 새 바코드를 만드세요.` },
            { status: 400 }
          );
        }
      }
    }

    // 입고 시 바코드/타겟유닛 필수 검증 (카테고리별)
    // 바코드 필수: 타겟 / ALD Canister / 웨이퍼 (입고 로트 1:1)
    // targetUnit 연결 필수: 타겟 / ALD Canister 전용 (웨이퍼는 targetUnitId=null이므로 제외)
    // 순도 필수: 타겟 전용 — 입고 행과 같은 트랜잭션에서 target_unit.purity 에 저장
    let inboundPurity: { targetUnitId: number; value: number } | null = null;
    if (body.txType === "입고") {
      const item = await prisma.item.findUnique({
        where: { id: Number(body.itemId) },
        include: { category: true },
      });
      // 방향 미입력 웨이퍼는 입고 불가 (출고·불출·이동·전표 수정은 막지 않음)
      const waferBlock = await getWaferInboundBlockReason(Number(body.itemId));
      if (waferBlock) {
        return NextResponse.json({ error: waferBlock }, { status: 400 });
      }
      const catName = item?.category?.name;
      const needsBarcode    = catName === "타겟" || catName === "ALD Canister" || catName === "웨이퍼";
      const needsTargetUnit = catName === "타겟" || catName === "ALD Canister";

      // 바코드 없이 입고 시도 차단
      if (needsBarcode && !body.barcodeId) {
        return NextResponse.json(
          { error: `${catName} 품목은 반드시 바코드를 생성/스캔하여 입고해야 합니다.` },
          { status: 400 }
        );
      }
      // 바코드는 있지만 targetUnitId가 없는 경우 (타겟/ALD 전용, 웨이퍼는 여기 안 들어옴)
      let resolvedTargetUnitId: number | null = body.targetUnitId ? Number(body.targetUnitId) : null;
      if (needsTargetUnit && !body.targetUnitId) {
        const barcode = await prisma.barcode.findUnique({
          where: { id: Number(body.barcodeId) },
          select: { targetUnitId: true, code: true },
        });
        if (!barcode?.targetUnitId) {
          return NextResponse.json(
            { error: `바코드(${barcode?.code})에 연결된 정보가 없습니다. 바코드를 다시 생성해주세요.` },
            { status: 400 }
          );
        }
        resolvedTargetUnitId = barcode.targetUnitId;
      }
      if (catName === TARGET_CATEGORY) {
        const purity = validateTargetPurity(body.purity);
        if (!purity.ok) {
          return NextResponse.json({ error: purity.error }, { status: 400 });
        }
        if (resolvedTargetUnitId) {
          inboundPurity = { targetUnitId: resolvedTargetUnitId, value: purity.value };
        }
      }
    }

    // 참조 무결성 + 수량 초과 방지
    // - 출고/불출/사용중: 입고·충진 입고만 참조 (품목/위치 일치, 로트 잔여 이내)
    // - 폐기: (a) 입고 참조 = 미개봉 재고 직접 폐기 → 위와 동일
    //         (b) 사용중 참조 = 다 쓴 것 버림 → 사용중 건의 잔여 이내
    if (REF_REQUIRED_TYPES.includes(body.txType) && body.refTxNo) {
      const refError = await validateRefIntegrity({
        txType:     body.txType,
        itemId:     Number(body.itemId),
        locationId: Number(body.locationId),
        qty:        Number(body.qty),
        refTxNo:    body.refTxNo,
      });
      if (refError) return NextResponse.json({ error: refError }, { status: 400 });
    }

    // ALD Canister 불출 사전 확인 — 폐기·바코드 비활성화·슬롯 비우기가 함께 일어나고
    // 자동 복원이 불가능하므로, 프론트 확인만 믿지 않고 서버에서 반드시 검사한다.
    if (body.txType === "불출" && body.barcodeId && body.confirmAldDispose !== true) {
      const bcCat = await prisma.barcode.findUnique({
        where:  { id: Number(body.barcodeId) },
        select: {
          targetUnitId: true,
          item: { select: { category: { select: { name: true } } } },
        },
      });
      if (bcCat?.item?.category?.name === "ALD Canister" && bcCat.targetUnitId) {
        return NextResponse.json(
          {
            error:        "확인이 필요합니다.",
            needsConfirm: "aldDispose",
            message:      "ALD Canister를 불출하면 다음이 함께 처리됩니다.",
            effects: [
              "캐니스터 상태가 '폐기'로 변경됩니다",
              "바코드가 비활성화됩니다",
              "장착된 포트 슬롯이 비워집니다",
            ],
            warning: "이 작업은 자동으로 되돌릴 수 없습니다.",
          },
          { status: 409 }
        );
      }
    }

    // 전표번호 자동 채번: 숫자형 tx_no 중 가장 큰 값 + 1
    const allTxNos = await prisma.inventoryTx.findMany({
      where: { txNo: { not: null } },
      select: { txNo: true },
    });
    const lastNo = allTxNos.reduce((max, tx) => {
      const num = parseInt(tx.txNo ?? "", 10);
      return isNaN(num) ? max : Math.max(max, num);
    }, 0);
    const newTxNo = String(lastNo + 1);
    // 이동은 쌍 전표라 번호가 2개 필요하다 (이동출고 → 이동입고 순)
    const moveOutTxNo = String(lastNo + 1);
    const moveInTxNo  = String(lastNo + 2);

    // 이동 가격: 원본 로트의 단가/통화/환율을 두 행 모두에 복사
    const movePrice = moveSource
      ? {
          unitPrice:           moveSource.unitPrice != null ? Number(moveSource.unitPrice) : null,
          amount:              moveSource.unitPrice != null
            ? Number(moveSource.unitPrice) * Number(body.qty) : null,
          currency:            moveSource.currency ?? "KRW",
          exchangeRateAtEntry: moveSource.exchangeRateAtEntry != null
            ? Number(moveSource.exchangeRateAtEntry) : null,
        }
      : null;

    // 출고/불출/사용중/폐기 시 참조 건 가격 자동 복사
    // (사용중이 입고에서 복사하므로 폐기→사용중 체인으로 가격이 이어진다)
    let resolvedUnitPrice = body.unitPrice || null;
    let resolvedAmount = body.amount || null;
    let resolvedCurrency = body.currency ?? "KRW";
    let resolvedExchangeRate = body.currency === "USD" ? (body.exchangeRateAtEntry ?? null) : null;

    if (REF_REQUIRED_TYPES.includes(body.txType) && body.refTxNo) {
      const refTx = await prisma.inventoryTx.findUnique({
        where:  { txNo: body.refTxNo },
        select: { unitPrice: true, amount: true, currency: true, exchangeRateAtEntry: true, qty: true, locationId: true },
      });
      // 위 무결성 검증 블록에서 이미 존재를 확인했지만, 방어적으로 한 번 더 거부한다.
      if (!refTx) {
        return NextResponse.json(
          { error: `참조 전표(${body.refTxNo})를 찾을 수 없습니다.` },
          { status: 400 }
        );
      }
      if (refTx.locationId !== Number(body.locationId)) {
        return NextResponse.json(
          { error: `참조 건의 위치(${refTx.locationId === 1 ? "본사" : "공덕"})와 요청 위치가 다릅니다. 참조 건과 같은 위치에서만 처리할 수 있습니다.` },
          { status: 400 }
        );
      }
      resolvedCurrency = refTx.currency ?? "KRW";
      resolvedExchangeRate = refTx.exchangeRateAtEntry != null ? Number(refTx.exchangeRateAtEntry) : null;
      if (refTx.unitPrice != null) {
        resolvedUnitPrice = Number(refTx.unitPrice);
        resolvedAmount = Number(refTx.unitPrice) * Number(body.qty);
      }
    }

    // 불출처 처리: disburseeUserId로 user 조회 후 partner 매칭
    // 사용중/폐기는 사내 처리이므로 거래처가 없다.
    const noPartnerType =
      body.txType === "불출" || body.txType === "사용중" || body.txType === "폐기" ||
      body.txType === "이동";
    let finalPartnerId = noPartnerType ? null : (body.partnerId || null);
    if (body.txType === "불출" && body.disburseeUserId) {
      const disburseeUser = await prisma.user.findUnique({
        where: { id: Number(body.disburseeUserId) },
        select: { name: true },
      });
      if (disburseeUser) {
        const matchedPartner = await prisma.partner.findFirst({
          where: { name: disburseeUser.name },
        });
        finalPartnerId = matchedPartner?.id ?? null;
      }
    }

    // 거래 생성과 그로 인한 자동 상태 전이는 반드시 한 트랜잭션 안에서 끝낸다.
    // (중간 실패 시 "거래는 있는데 상태는 안 바뀐"/"상태만 바뀐" 불일치가 생기므로)
    type PendingTransition = {
      targetUnitId: number; from: string; to: string; extra: Record<string, unknown>;
    };

    const { tx, pending, moveOut } = await prisma.$transaction(async (db) => {
      const pending: PendingTransition[] = [];

      // ── 이동: 쌍 전표 2행을 한 트랜잭션에서 생성 ──────────
      // 자동 상태 전이는 일으키지 않는다 (물리적 위치만 바뀌고 타겟 status는 불변).
      if (body.txType === "이동" && moveSource && movePrice) {
        const moveCommon = {
          txDate:       new Date(body.txDate),
          itemId:       Number(body.itemId),
          qty:          Number(body.qty),
          ...movePrice,
          partnerId:    null,
          txReasonId:   body.txReasonId || null,
          userId:       sessionUserId ?? null,
          memo:         body.memo || null,
          targetUnitId: moveSource.targetUnitId ?? body.targetUnitId ?? null,
          barcodeId:    moveSource.barcodeId    ?? body.barcodeId    ?? null,
        };
        const outRow = await db.inventoryTx.create({
          data: {
            ...moveCommon,
            txNo:       moveOutTxNo,
            txType:     MOVE_OUT,
            locationId: moveSource.locationId,
            refTxNo:    body.refTxNo,
          },
        });
        const inRow = await db.inventoryTx.create({
          data: {
            ...moveCommon,
            txNo:       moveInTxNo,
            txType:     MOVE_IN,
            locationId: Number(body.locationId),
            refTxNo:    moveOutTxNo,
          },
        });
        return { tx: inRow, pending, moveOut: outRow };
      }

      const created = await db.inventoryTx.create({
      data: {
        txNo:         newTxNo,
        txDate:       new Date(body.txDate),
        txType:       body.txType,
        itemId:       Number(body.itemId),
        qty:          Number(body.qty),
        unitPrice:           resolvedUnitPrice,
        amount:              resolvedAmount,
        partnerId:    finalPartnerId,
        txReasonId:   body.txReasonId   || null,
        locationId:   Number(body.locationId),
        userId:       sessionUserId ?? null,
        memo:         body.memo         || null,
        targetUnitId: body.targetUnitId || null,
        barcodeId:    body.barcodeId    || null,
        refTxNo:      body.refTxNo      || null,
        currency:            resolvedCurrency,
        exchangeRateAtEntry: resolvedExchangeRate,
      },
    });

    // 타겟 입고 시: 받은 순도를 실물(target_unit)에 저장
    if (inboundPurity) {
      await db.targetUnit.update({
        where: { id: inboundPurity.targetUnitId },
        data:  { purity: inboundPurity.value },
      });
    }

    // 충진 입고 시: ald_canister_spec 물질명 업데이트 + 상태 → 사용중
    if (body.txType === "충진 입고" && body.barcodeId) {
      const fillBc = await db.barcode.findUnique({
        where:  { id: Number(body.barcodeId) },
        select: { targetUnitId: true },
      });
      if (fillBc?.targetUnitId) {
        await db.aldCanisterSpec.updateMany({
          where: { targetUnitId: fillBc.targetUnitId },
          data:  {
            materialName:       body.aldMaterialName || null,
            initialGrossWeight: body.aldInitialGross
              ? Number(body.aldInitialGross) : undefined,
            updatedAt: new Date(),
          },
        });
        // 전이 직전 상태를 from으로 확보한 뒤 전이
        const fillBefore = await db.targetUnit.findUnique({
          where:  { id: fillBc.targetUnitId },
          select: { status: true },
        });
        await db.targetUnit.update({
          where: { id: fillBc.targetUnitId },
          data:  { status: "사용중" },
        });
        if (fillBefore && fillBefore.status !== "사용중") {
          pending.push({
            targetUnitId: fillBc.targetUnitId,
            from: fillBefore.status, to: "사용중", extra: {},
          });
        }

        // 충진 입고 → target_log + ald_log_detail 생성 (ALD 탭 이력에 표시)
        const fillLog = await db.targetLog.create({
          data: {
            targetUnitId: fillBc.targetUnitId,
            logType:      "측정",
            loggedAt:     new Date(),
            userId:       sessionUserId ?? null,
          },
        });

        const fillSpec = await db.aldCanisterSpec.findUnique({
          where: { targetUnitId: fillBc.targetUnitId },
        });

        await db.aldLogDetail.create({
          data: {
            targetLogId:        fillLog.id,
            logSubType:         "충진",
            materialName:       body.aldMaterialName || null,
            grossWeight:        body.aldInitialGross
              ? Number(body.aldInitialGross) : null,
            tareWeight:         fillSpec?.tareWeight
              ? Number(fillSpec.tareWeight) : null,
            measureWeight:      null,
            cumulativeCycle:    null,
            consumptionPerCycle: null,
            remainPercent:      100,
            estimatedRemainCycle: null,
          },
        });
      }
    }

    // 출고 시: 타겟이 미사용 상태이면 판매완료로 자동 전이
    if (body.txType === "출고" && body.barcodeId) {
      const bc = await db.barcode.findUnique({
        where: { id: Number(body.barcodeId) },
        select: { targetUnitId: true },
      });
      if (bc?.targetUnitId) {
        const tu = await db.targetUnit.findUnique({
          where: { id: bc.targetUnitId },
          select: { status: true },
        });
        if (tu?.status === "미사용") {
          await db.targetUnit.update({
            where: { id: bc.targetUnitId },
            data: { status: "판매완료" },
          });
          pending.push({
            targetUnitId: bc.targetUnitId,
            from: "미사용", to: "판매완료", extra: {},
          });
        }
      }
    }

    // 불출 시: ALD Canister이면 폐기 자동 처리 + 포트 슬롯 비우기
    if (body.txType === "불출" && body.barcodeId) {
      const bc = await db.barcode.findUnique({
        where: { id: Number(body.barcodeId) },
        include: {
          item: { include: { category: true } },
          targetUnit: true,
        },
      });
      if (bc?.item?.category?.name === "ALD Canister" && bc.targetUnitId) {
        const fromStatus = bc.targetUnit?.status ?? "";
        // 상태 → 폐기
        await db.targetUnit.update({
          where: { id: bc.targetUnitId },
          data: { status: "폐기", disposedAt: kstTodayDbDate() },
        });
        // 바코드 비활성화
        await db.barcode.update({
          where: { id: Number(body.barcodeId) },
          data: { isActive: "N" },
        });
        // 포트 슬롯 자동 비우기
        await db.aldPortSlot.updateMany({
          where: { targetUnitId: bc.targetUnitId },
          data: { targetUnitId: null, loadedAt: null },
        });
        pending.push({
          targetUnitId: bc.targetUnitId,
          from: fromStatus, to: "폐기",
          extra: {
            barcodeDeactivated: true,
            barcodeId: Number(body.barcodeId),
            portSlotCleared: true,
          },
        });
      }
    }

    // 폐기 시: 연결된 타겟유닛 폐기 처리 + 바코드 비활성화 + 슬롯 비우기
    if (body.txType === "폐기" && body.barcodeId) {
      const bc = await db.barcode.findUnique({
        where: { id: Number(body.barcodeId) },
        include: { targetUnit: true },
      });
      if (bc?.targetUnitId && bc.targetUnit) {
        const tuId = bc.targetUnitId;
        const fromStatus = bc.targetUnit.status;
        // 이미 폐기 상태면 상태/일시는 건드리지 않는다 (최초 폐기 시각 보존)
        const statusChanged = fromStatus !== "폐기";
        if (statusChanged) {
          await db.targetUnit.update({
            where: { id: tuId },
            data: { status: "폐기", disposedAt: kstTodayDbDate() },
          });
        }
        await db.barcode.update({
          where: { id: Number(body.barcodeId) },
          data: { isActive: "N" },
        });

        let chamberSlotCleared = false;
        if (bc.targetUnit.category === "ald") {
          await db.aldPortSlot.updateMany({
            where: { targetUnitId: tuId },
            data: { targetUnitId: null, loadedAt: null },
          });
        } else {
          // 스퍼터 타겟: 챔버에 장착돼 있었다면 비우고 unload 이력 기록
          const disposedSlots = await db.chamberSlot.findMany({
            where: { targetUnitId: tuId },
            select: { locationId: true },
          });
          if (disposedSlots.length > 0) {
            await db.chamberSlot.updateMany({
              where: { targetUnitId: tuId },
              data: { targetUnitId: null, loadedAt: null },
            });
            for (const s of disposedSlots) {
              await db.chamberSlotLog.create({
                data: {
                  locationId: s.locationId,
                  targetUnitId: null,
                  previousTargetUnitId: tuId,
                  action: "unload",
                  changedById: sessionUserId ?? null,
                  note: "폐기 처리로 자동 비움",
                },
              });
            }
            chamberSlotCleared = true;
          }
        }

        // 상태가 실제로 바뀐 경우에만 전이로 기록한다 (이미 폐기였다면 되돌릴 것이 없음)
        if (statusChanged) {
          pending.push({
            targetUnitId: tuId,
            from: fromStatus, to: "폐기",
            extra: {
              barcodeDeactivated: true,
              barcodeId: Number(body.barcodeId),
              portSlotCleared: bc.targetUnit.category === "ald",
              chamberSlotCleared,
            },
          });
        }
      }
    }

      return { tx: created, pending, moveOut: null as typeof created | null };
    });

    // 전이 기록은 커밋이 확정된 뒤에 남긴다 (롤백된 전이를 기록하지 않기 위함)
    for (const p of pending) {
      await recordAutoTransition({
        userId:       sessionUserId,
        targetUnitId: p.targetUnitId,
        from:         p.from,
        to:           p.to,
        byTxNo:       newTxNo,
        byTxType:     body.txType,
        extra:        p.extra,
      });
    }

    // activity_log 기록 (등록 시점 내용을 detail에 스냅샷) — 이동은 두 행 각각 남긴다
    if (moveOut) {
      await logActivity(sessionUserId, "CREATE", "inventory_tx", moveOut.id, await buildInventoryTxDetail(moveOut.id));
    }
    await logActivity(sessionUserId, "CREATE", "inventory_tx", tx.id, await buildInventoryTxDetail(tx.id));

    if (moveOut) {
      // 응답은 이동입고 행 기준 + 쌍 전표번호를 함께 반환
      return NextResponse.json(
        { ...tx, moveOutTxNo, moveInTxNo },
        { status: 201 }
      );
    }

    return NextResponse.json(tx, { status: 201 });
  } catch (error) {
    console.error("POST /api/inventory error:", error);
    return NextResponse.json({ error: "저장 실패" }, { status: 500 });
  }
}

// PUT /api/inventory?id=123 — 트랜잭션 수정
export async function PUT(request: NextRequest) {
  const authResult = await requireAuth();
  if ("error" in authResult) {
    return NextResponse.json({ error: authResult.error }, { status: authResult.status });
  }
  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id");
    if (!id || isNaN(Number(id))) {
      return NextResponse.json({ error: "유효한 id 파라미터가 필요합니다." }, { status: 400 });
    }

    const body = await request.json();

    // VALID_TYPES가 "이동"을 허용하게 되었으므로 PUT에서는 별도로 막는다.
    // (이동은 쌍 전표 구조라 단건 수정으로 구분을 바꿀 수 없다)
    if (body.txType === "이동" || body.txType === MOVE_OUT || body.txType === MOVE_IN) {
      return NextResponse.json({ error: "이동 건으로 구분을 변경할 수 없습니다." }, { status: 400 });
    }
    if (body.txType !== undefined && !VALID_TYPES.includes(body.txType)) {
      return NextResponse.json({ error: "구분은 입고/출고/불출/사용중/폐기 중 하나여야 합니다." }, { status: 400 });
    }
    if (body.qty !== undefined && Number(body.qty) <= 0) {
      return NextResponse.json({ error: "수량은 1 이상이어야 합니다." }, { status: 400 });
    }
    if (body.txDate !== undefined && isNaN(new Date(body.txDate).getTime())) {
      return NextResponse.json({ error: "유효한 날짜를 입력해주세요." }, { status: 400 });
    }
    if (body.locationId !== undefined && !VALID_LOCATION_IDS.includes(Number(body.locationId))) {
      return NextResponse.json({ error: "위치는 본사 또는 공덕만 선택할 수 있습니다." }, { status: 400 });
    }

    const sessionUserId = await getSessionUserId();
    // employee 는 단가·금액을 볼 수 없으므로(GET 이 null 로 준다) 수정도 받지 않는다
    const sessionUser = await getSessionUser();
    const isEmployee = !("error" in sessionUser) && sessionUser.role === "employee";

    const before = await prisma.inventoryTx.findUnique({
      where: { id: Number(id) },
      include: {
        item: { include: { category: true } }, partner: true, location: true, txReason: true,
        barcode: { include: { targetUnit: { select: { purity: true } } } },
        targetUnit: { select: { purity: true } },
      },
    });

    if (!before) {
      return NextResponse.json(
        { error: "수정할 거래를 찾을 수 없습니다." },
        { status: 404 }
      );
    }

    // ⓪ 이동 쌍 전표는 수정 불가 — 한쪽만 바뀌면 쌍 정합성이 깨진다
    if (before.txType === MOVE_OUT || before.txType === MOVE_IN) {
      return NextResponse.json(
        { error: "이동 건은 수정할 수 없습니다. 삭제 후 다시 등록해 주세요." },
        { status: 400 }
      );
    }

    // ① 자기 자신을 참조 입고건으로 선택하는 것 차단
    if (body.refTxNo && body.refTxNo === before.txNo) {
      return NextResponse.json(
        { error: "자기 자신의 입고건을 참조할 수 없습니다." },
        { status: 400 }
      );
    }

    // ── 정합성 가드 ⑤~⑨ ─────────────────────────────────
    // 수정 후 실제로 적용될 값들 (body에 없으면 기존 값 유지)
    const nextTxType     = body.txType     ?? before.txType;
    const nextItemId     = body.itemId     !== undefined ? Number(body.itemId)     : before.itemId;
    const nextLocationId = body.locationId !== undefined ? Number(body.locationId) : before.locationId;
    const nextQty        = body.qty        !== undefined ? Number(body.qty)        : before.qty;
    const nextRefTxNo    = body.refTxNo    !== undefined ? (body.refTxNo || null)  : before.refTxNo;
    const isInboundType  = nextTxType === "입고" || nextTxType === "충진 입고";

    // 수정 모달은 qty·refTxNo·locationId·txType 을 항상 보낸다 — 키 유무가 아니라
    // 기존 값과 실제로 달라졌는지로 판정해야 메모만 고친 저장이 검사에 걸리지 않는다.
    const qtyChanged  = nextQty !== before.qty;
    const refChanged  = (nextRefTxNo ?? null) !== (before.refTxNo ?? null);
    const itemChanged = nextItemId !== before.itemId;
    const locChanged  = nextLocationId !== before.locationId;

    // 단가: employee 는 무시. 그 외에는 키가 있고 실제로 다를 때만 저장 (null = 비움)
    const beforeUnitPrice = before.unitPrice != null ? Number(before.unitPrice) : null;
    const beforeAmount    = before.amount    != null ? Number(before.amount)    : null;
    const bodyUnitPrice = !isEmployee && "unitPrice" in body ? moneyOrNull(body.unitPrice) : beforeUnitPrice;
    if (bodyUnitPrice === undefined) {
      return NextResponse.json({ error: "단가는 숫자여야 합니다." }, { status: 400 });
    }
    const unitPriceChanged = bodyUnitPrice !== beforeUnitPrice;

    // 금액: body.amount 는 쓰지 않는다 — 서버가 POST 와 같은 식(수량 × 단가, 통화 무관)으로 정한다.
    // 수량·단가가 실제로 바뀐 경우에만 다시 계산한다 (옛 데이터의 금액을 조용히 바꾸지 않기 위함).
    // 단가가 원래 null 이고 수량만 바뀐 경우는 금액을 그대로 둔다.
    let nextAmount = beforeAmount;
    if (qtyChanged || unitPriceChanged) {
      if (bodyUnitPrice != null) {
        nextAmount = Math.round(nextQty * bodyUnitPrice * 100) / 100; // amount 는 Decimal(15,2)
      } else if (unitPriceChanged) {
        nextAmount = null;
      }
    }
    const amountChanged = nextAmount !== beforeAmount;
    const nextCurrency: string | undefined = isEmployee ? undefined : (body.currency ?? undefined);
    const currencyChanged = nextCurrency !== undefined && nextCurrency !== (before.currency ?? "");

    // 거래처·불출유형: 키가 있으면 null 포함 그대로 저장 (없으면 기존 값 유지)
    //   구분이 바뀌면 body 값보다 우선해 정리한다 — 사용중·불출은 거래처 없음, 사용중·출고는 불출유형 없음
    const typeChanged = nextTxType !== before.txType;
    const nextPartnerId =
      typeChanged && (nextTxType === "사용중" || nextTxType === "불출") ? null
      : "partnerId" in body ? idOrNull(body.partnerId) : before.partnerId;
    const nextTxReasonId =
      typeChanged && (nextTxType === "사용중" || nextTxType === "출고") ? null
      : "txReasonId" in body ? idOrNull(body.txReasonId) : before.txReasonId;
    const partnerChanged  = (nextPartnerId  ?? null) !== (before.partnerId  ?? null);
    const txReasonChanged = (nextTxReasonId ?? null) !== (before.txReasonId ?? null);

    // ②③④ 구분 변경 — 출고·불출·사용중 사이, 실물(타겟·캐니스터)이 연결되지 않은 건만 허용
    if (typeChanged) {
      if (!SWAPPABLE_TYPES.includes(before.txType) || !SWAPPABLE_TYPES.includes(nextTxType)) {
        return NextResponse.json(
          { error: "이 구분은 변경할 수 없습니다. 삭제 후 새로 등록해 주세요." },
          { status: 400 }
        );
      }
      // 등록(POST) 때는 실물 상태가 함께 바뀌지만 수정에는 그 처리가 없다 — 어긋나지 않게 막는다
      if (txUnitId(before)) {
        return NextResponse.json(
          { error: "타겟·캐니스터가 연결된 건은 구분을 변경할 수 없습니다. 삭제 후 새로 등록해 주세요." },
          { status: 400 }
        );
      }
      // 사용중을 참조한 폐기가 남아 있으면 그 폐기의 기준점이 사라진다
      if (before.txType === "사용중" && before.txNo) {
        const childCount = await prisma.inventoryTx.count({
          where: { refTxNo: before.txNo, NOT: { id: Number(id) } },
        });
        if (childCount > 0) {
          return NextResponse.json(
            { error: `이 사용중 건을 참조한 폐기가 ${childCount}건 있습니다. 먼저 해당 폐기를 삭제해 주세요.` },
            { status: 400 }
          );
        }
      }
      if (!nextRefTxNo) {
        return NextResponse.json({ error: "참조 입고건을 선택해주세요." }, { status: 400 });
      }
    }

    // ⑤ 이미 소비된 수량 아래로 입고 수량을 줄이면 원장이 음수가 된다
    if (isInboundType && qtyChanged && before.txNo) {
      const consumedAgg = await prisma.inventoryTx.aggregate({
        where: { refTxNo: before.txNo, txType: { in: LOT_CONSUME_TYPES } },
        _sum:  { qty: true },
      });
      const consumed = consumedAgg._sum.qty ?? 0;
      if (nextQty < consumed) {
        return NextResponse.json(
          { error: `이 입고건은 이미 ${consumed}개가 사용되었습니다. 수량을 ${consumed}개 미만으로 줄일 수 없습니다. 먼저 연결된 출고/불출/사용중/폐기 건을 삭제해 주세요.` },
          { status: 400 }
        );
      }
    }

    // ⑥ 자식(참조 건)이 있는 입고건의 위치를 바꾸면 참조 건과 위치가 어긋난다.
    //    자식이 0건이면 자유롭게 변경 가능 — 기존 보정 작업을 막지 않는다.
    if (
      isInboundType && locChanged && before.txNo
    ) {
      const childCount = await prisma.inventoryTx.count({
        where: { refTxNo: before.txNo, NOT: { id: Number(id) } },
      });
      if (childCount > 0) {
        return NextResponse.json(
          { error: `이 입고건을 참조하는 거래가 ${childCount}건 있습니다. 위치를 변경하면 참조 건과 불일치가 발생합니다. 먼저 참조 거래를 정리해 주세요.` },
          { status: 400 }
        );
      }
    }

    // ⑦⑧⑨ 는 수량·참조·품목·위치 중 하나라도 실제로 바뀐 경우에만 검사한다.
    //     구분만 바뀌는 것은 잔여 점유가 변하지 않으므로 대상이 아니다.
    const refAffecting = qtyChanged || refChanged || itemChanged || locChanged;

    // ⑦ 출고/불출/사용중/폐기의 위치는 참조 건과 반드시 같아야 한다
    if (
      REF_REQUIRED_TYPES.includes(nextTxType) && nextRefTxNo &&
      refAffecting && nextLocationId != null
    ) {
      const refLoc = await prisma.inventoryTx.findUnique({
        where:  { txNo: nextRefTxNo },
        select: { locationId: true, location: { select: { name: true } } },
      });
      if (refLoc && refLoc.locationId !== nextLocationId) {
        return NextResponse.json(
          { error: `참조 건의 위치(${refLoc.location?.name ?? refLoc.locationId})와 달라집니다. 같은 위치에서만 처리할 수 있습니다.` },
          { status: 400 }
        );
      }
    }

    // ⑧⑨ 수량 증가 / 참조 전표 변경 / 품목·위치 변경 시 POST와 동일한 무결성 검증.
    //     자기 자신의 기존 qty 는 소비량에서 제외한다(excludeTxId).
    if (REF_REQUIRED_TYPES.includes(nextTxType) && nextRefTxNo && refAffecting && nextLocationId != null) {
      const refError = await validateRefIntegrity({
        txType:      nextTxType,
        itemId:      nextItemId,
        locationId:  nextLocationId,
        qty:         nextQty,
        refTxNo:     nextRefTxNo,
        excludeTxId: Number(id),
      });
      if (refError) return NextResponse.json({ error: refError }, { status: 400 });
    }

    // 타겟 입고 전표의 순도 수정 — 칸이 비어 있으면 순도는 바꾸지 않는다
    // 대상 실물: before.targetUnitId, 없으면 바코드의 실물 (옛 전표)
    const purityUnitId = txUnitId(before);
    let nextPurity: number | null = null;
    if (
      !isPurityEmpty(body.purity) && before.txType === "입고" &&
      before.item.category.name === TARGET_CATEGORY && purityUnitId
    ) {
      const purity = validateTargetPurity(body.purity);
      if (!purity.ok) {
        return NextResponse.json({ error: purity.error }, { status: 400 });
      }
      nextPurity = purity.value;
    }
    const beforePurity = txUnitPurity(before);
    const purityChanged = nextPurity !== null && nextPurity !== beforePurity;

    const tx = await prisma.$transaction(async (db) => {
      if (purityChanged && purityUnitId) {
        await db.targetUnit.update({
          where: { id: purityUnitId },
          data:  { purity: nextPurity },
        });
      }
      return db.inventoryTx.update({
        where: { id: Number(id) },
        data: {
          txDate:     body.txDate ? new Date(body.txDate) : undefined,
          txType:     typeChanged ? nextTxType : undefined,
          itemId:     body.itemId     ?? undefined,
          qty:        body.qty        ?? undefined,
          unitPrice:  unitPriceChanged ? bodyUnitPrice : undefined,
          amount:     amountChanged    ? nextAmount    : undefined,
          partnerId:  partnerChanged   ? nextPartnerId : undefined,
          memo:       body.memo       ?? undefined,
          locationId: body.locationId ?? undefined,
          barcodeId:  body.barcodeId  ?? undefined,
          refTxNo:    refChanged ? nextRefTxNo : undefined,
          txReasonId: txReasonChanged ? nextTxReasonId : undefined,
          currency:   nextCurrency,
          exchangeRateAtEntry: isEmployee ? undefined : (body.exchangeRateAtEntry ?? undefined),
        },
      });
    });

    // activity_log 기록
    const _changes: string[] = [];
    if (before) {
      if (body.txDate !== undefined) {
        const bd = before.txDate.toISOString().split("T")[0];
        const ad = body.txDate;
        if (bd !== ad) _changes.push(`날짜: ${bd} → ${ad}`);
      }
      if (body.qty !== undefined && String(before.qty) !== String(body.qty))
        _changes.push(`수량: ${before.qty} → ${body.qty}`);
      if (typeChanged)
        _changes.push(`구분: ${before.txType} → ${nextTxType}`);
      if (body.locationId !== undefined && String(before.locationId ?? "") !== String(body.locationId)) {
        const afterLoc = await prisma.location.findUnique({ where: { id: Number(body.locationId) } });
        _changes.push(`위치: ${before.location?.name ?? "-"} → ${afterLoc?.name ?? String(body.locationId)}`);
      }
      if (body.memo !== undefined && (before.memo ?? "") !== (body.memo ?? ""))
        _changes.push(`비고: ${before.memo || "-"} → ${body.memo || "-"}`);
      if (unitPriceChanged)
        _changes.push(`단가: ${beforeUnitPrice ?? "-"} → ${bodyUnitPrice ?? "-"}`);
      // employee 가 수정한 경우 금액 줄은 남기지 않는다 (가려진 값이 로그로 드러나지 않게)
      if (amountChanged && !isEmployee)
        _changes.push(`금액: ${beforeAmount ?? "-"} → ${nextAmount ?? "-"}`);
      if (currencyChanged)
        _changes.push(`통화: ${before.currency ?? "-"} → ${nextCurrency ?? "-"}`);
      if (refChanged)
        _changes.push(`참조입고: ${before.refTxNo ?? "-"} → ${nextRefTxNo ?? "-"}`);
      if (partnerChanged) {
        const afterPartner = nextPartnerId
          ? await prisma.partner.findUnique({ where: { id: nextPartnerId } })
          : null;
        _changes.push(`거래처: ${before.partner?.name ?? "-"} → ${afterPartner?.name ?? (nextPartnerId ? String(nextPartnerId) : "-")}`);
      }
      if (txReasonChanged) {
        const afterReason = nextTxReasonId
          ? await prisma.txReason.findUnique({ where: { id: nextTxReasonId } })
          : null;
        _changes.push(`불출유형: ${before.txReason?.name ?? "-"} → ${afterReason?.name ?? (nextTxReasonId ? String(nextTxReasonId) : "-")}`);
      }
      if (body.barcodeId !== undefined && String(before.barcodeId ?? "") !== String(body.barcodeId)) {
        const afterBarcode = await prisma.barcode.findUnique({ where: { id: Number(body.barcodeId) } });
        _changes.push(`바코드: ${before.barcode?.code ?? "-"} → ${afterBarcode?.code ?? String(body.barcodeId)}`);
      }
      if (purityChanged && nextPurity != null)
        _changes.push(`순도: ${beforePurity != null ? purityToText(beforePurity) : "-"} → ${purityToText(nextPurity)}`);
    }
    const _detail = _changes.length > 0
      ? `${inventoryTxHeader(before)} ${_changes.join(" | ")}`
      : undefined;
    if (_detail) {
      // ⑩ 변경 전 행 전체를 snapshot으로 굳혀 둔다
      await logActivity(
        sessionUserId, "UPDATE", "inventory_tx", Number(id), _detail,
        txRowSnapshot(before)
      );
    }

    return NextResponse.json(tx);
  } catch (error) {
    console.error("PUT /api/inventory error:", error);
    return NextResponse.json({ error: "수정 실패" }, { status: 500 });
  }
}

// DELETE /api/inventory?id=123 — 트랜잭션 삭제
export async function DELETE(request: NextRequest) {
  const authResult = await requireAuth();
  if ("error" in authResult) {
    return NextResponse.json({ error: authResult.error }, { status: authResult.status });
  }
  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id");
    if (!id || isNaN(Number(id))) {
      return NextResponse.json({ error: "유효한 id 파라미터가 필요합니다." }, { status: 400 });
    }

    const sessionUserId = await getSessionUserId();

    // 삭제 전 거래 정보 조회 (삭제되면 복원 불가 → 로그 스냅샷용 관계까지 함께 로드)
    const beforeDelete = await prisma.inventoryTx.findUnique({
      where: { id: Number(id) },
      include: {
        barcode:  { select: { id: true, code: true, targetUnitId: true } },
        item:     true,
        partner:  true,
        location: true,
        user:     true,
      },
    });

    if (!beforeDelete) {
      return NextResponse.json(
        { error: "삭제할 거래를 찾을 수 없습니다." },
        { status: 404 }
      );
    }

    // ⓪ 이동 쌍 전표: 어느 쪽을 지우든 짝을 함께 지운다.
    //    한쪽만 남으면 출발지/도착지 한쪽에만 반영된 유령 재고가 된다.
    if (beforeDelete.txType === MOVE_IN || beforeDelete.txType === MOVE_OUT) {
      const txInclude = {
        barcode:  { select: { id: true, code: true, targetUnitId: true } },
        item:     true,
        partner:  true,
        location: true,
        user:     true,
      } as const;

      // 쌍의 양쪽을 확정한다 (이동출고 → 이동입고 방향으로 refTxNo가 걸려 있다)
      let moveInRow = beforeDelete.txType === MOVE_IN ? beforeDelete : null;
      let moveOutRow = beforeDelete.txType === MOVE_OUT ? beforeDelete : null;

      if (beforeDelete.txType === MOVE_IN) {
        moveOutRow = beforeDelete.refTxNo
          ? await prisma.inventoryTx.findFirst({
              where:   { txNo: beforeDelete.refTxNo, txType: MOVE_OUT },
              include: txInclude,
            })
          : null;
      } else {
        moveInRow = beforeDelete.txNo
          ? await prisma.inventoryTx.findFirst({
              where:   { refTxNo: beforeDelete.txNo, txType: MOVE_IN },
              include: txInclude,
            })
          : null;
      }

      // 이동입고분에서 이미 출고/사용된 건이 있으면 삭제 불가
      if (moveInRow?.txNo) {
        const childCount = await prisma.inventoryTx.count({
          where: { refTxNo: moveInRow.txNo, NOT: { id: moveInRow.id } },
        });
        if (childCount > 0) {
          return NextResponse.json(
            { error: `이동입고분에서 이미 ${childCount}건이 출고/사용되었습니다. 먼저 해당 거래를 삭제해 주세요.` },
            { status: 400 }
          );
        }
      }

      const rowsToDelete = [moveOutRow, moveInRow].filter(
        (r): r is NonNullable<typeof beforeDelete> => r !== null
      );
      const missingPair =
        beforeDelete.txType === MOVE_IN ? moveOutRow === null : moveInRow === null;

      // 스냅샷은 삭제 전에 굳혀 둔다
      const snapshots = rowsToDelete.map(r => {
        let detail: string | undefined;
        try { detail = formatInventoryTxDetail(r); } catch { detail = undefined; }
        return { id: r.id, detail, row: txRowSnapshot(r) };
      });

      await prisma.$transaction(async (db) => {
        for (const r of rowsToDelete) {
          await db.inventoryTx.delete({ where: { id: r.id } });
        }
      });

      const missingNote =
        beforeDelete.txType === MOVE_IN ? "짝 이동출고 없음" : "짝 이동입고 없음";
      for (const s of snapshots) {
        await logActivity(
          sessionUserId, "DELETE", "inventory_tx", s.id,
          [s.detail, "이동 쌍 전표 삭제", missingPair ? missingNote : null]
            .filter(Boolean).join(" | "),
          s.row
        );
      }

      return NextResponse.json({
        message: missingPair ? "삭제 완료 (짝 전표를 찾지 못해 이 건만 삭제됨)" : "삭제 완료 (이동 쌍 전표)",
      });
    }

    // ① 입고/충진 입고/사용중 건이면: 이를 참조하는 거래가 있는지 확인
    //    (사용중을 참조한 폐기가 남아 있으면 사용중 삭제를 막는다)
    if (
      beforeDelete.txType === "입고" ||
      beforeDelete.txType === "충진 입고" ||
      beforeDelete.txType === "사용중"
    ) {
      const refCount = await prisma.inventoryTx.count({
        where: {
          refTxNo: beforeDelete.txNo,
          NOT: { id: Number(id) },
        },
      });
      if (refCount > 0) {
        return NextResponse.json(
          {
            error: `이 거래를 참조하는 거래가 ${refCount}건 있습니다. 먼저 해당 거래를 삭제해 주세요.`,
          },
          { status: 400 }
        );
      }

      // ② 입고건과 연결된 target_unit에 측정/사용 이력이 있는지 확인
      //    (사용중 건은 측정 이력에서 파생된 것이므로 이 검사 대상이 아니다)
      if (beforeDelete.txType !== "사용중" && beforeDelete.barcode?.targetUnitId) {
        const logCount = await prisma.targetLog.count({
          where: { targetUnitId: beforeDelete.barcode.targetUnitId },
        });
        if (logCount > 0) {
          return NextResponse.json(
            {
              error: `이 거래에 연결된 측정/사용 이력이 ${logCount}건 있습니다. 측정 이력을 먼저 삭제할 수 없으므로, 이 거래는 삭제할 수 없습니다.`,
            },
            { status: 400 }
          );
        }
      }
    }

    // 삭제 전에 스냅샷 문자열을 굳혀 둔다 (구성 실패해도 로그 기록은 진행)
    let deleteDetail: string | undefined;
    try {
      deleteDetail = formatInventoryTxDetail(beforeDelete);
    } catch { deleteDetail = undefined; }

    const rowSnapshot = txRowSnapshot(beforeDelete);

    // ③ 이 거래가 타겟/캐니스터 상태를 자동 전이시켰다면, 안전하게 되돌릴 수 있을 때만 삭제한다.
    //    틀린 복원을 하느니 차단한다 — 판정이 애매하면 409.
    const TRANSITION_TYPES = ["출고", "불출", "충진 입고", "폐기"];
    const transitionTuId =
      beforeDelete.targetUnitId ?? beforeDelete.barcode?.targetUnitId ?? null;

    if (TRANSITION_TYPES.includes(beforeDelete.txType) && transitionTuId) {
      const resolved = beforeDelete.txNo
        ? await resolveAutoTransitionRevert({
            targetUnitId: transitionTuId,
            txNo:         beforeDelete.txNo,
            byTxType:     beforeDelete.txType,
          })
        : ({ ok: false, reason: "전표번호가 없어 전이 기록을 찾을 수 없습니다" } as const);

      if (!resolved.ok) {
        const cur = await prisma.targetUnit.findUnique({
          where:  { id: transitionTuId },
          select: { status: true },
        });
        return NextResponse.json(
          {
            error:   "이 거래는 타겟/캐니스터 상태를 변경했으나 안전하게 되돌릴 수 없습니다.",
            blocked: true,
            reason:  resolved.reason,
            currentStatus: cur?.status ?? null,
            suggestion: "타겟 상태를 직접 확인하고 필요하면 수동으로 변경한 뒤 다시 시도해 주세요.",
          },
          { status: 409 }
        );
      }

      // 전이가 애초에 없었던 거래 — 상태를 건드리지 않고 거래만 삭제한다
      if ("noTransition" in resolved) {
        await prisma.inventoryTx.delete({ where: { id: Number(id) } });
        await logActivity(
          sessionUserId, "DELETE", "inventory_tx", Number(id),
          [deleteDetail, "상태 전이 없음 확인"].filter(Boolean).join(" | "),
          rowSnapshot
        );
        return NextResponse.json({ message: "삭제 완료" });
      }

      const revertTo = resolved.revertTo;
      const revertBarcodeId =
        resolved.extra.barcodeDeactivated === true
          ? (typeof resolved.extra.barcodeId === "number" ? resolved.extra.barcodeId : beforeDelete.barcodeId)
          : null;

      await prisma.$transaction(async (db) => {
        await db.inventoryTx.delete({ where: { id: Number(id) } });
        await db.targetUnit.update({
          where: { id: transitionTuId },
          data: {
            status: revertTo,
            // 폐기로 되돌아가는 경우가 아니면 폐기 일시를 지운다
            disposedAt: revertTo === "폐기" ? undefined : null,
          },
        });
        if (revertBarcodeId) {
          await db.barcode.update({
            where: { id: revertBarcodeId },
            data:  { isActive: "Y" },
          });
        }
      });

      await logActivity(
        sessionUserId, "DELETE", "inventory_tx", Number(id),
        [deleteDetail, `상태 복원: ${resolved.extra.to ?? "-"} → ${revertTo}`]
          .filter(Boolean).join(" | "),
        { ...rowSnapshot, _reverted: true, _revertedTo: revertTo }
      );

      // 챔버/포트 슬롯은 물리적 장착 상태이므로 소프트웨어가 임의로 되돌리지 않는다
      const notices = ["삭제 완료 (상태 복원됨)"];
      if (resolved.extra.portSlotCleared === true) {
        notices.push("포트 슬롯은 자동 복원되지 않습니다. ALD 탭에서 직접 확인해 주세요.");
      }
      if (resolved.extra.chamberSlotCleared === true) {
        notices.push("챔버 슬롯은 자동 복원되지 않습니다. 타겟 사용현황 탭에서 직접 확인해 주세요.");
      }
      return NextResponse.json({
        message: notices.join(" "),
        revertedTo: revertTo,
      });
    }

    await prisma.inventoryTx.delete({ where: { id: Number(id) } });

    // activity_log 기록 (삭제 원문 전체를 snapshot으로 보존)
    await logActivity(
      sessionUserId, "DELETE", "inventory_tx", Number(id), deleteDetail, rowSnapshot
    );

    return NextResponse.json({ message: "삭제 완료" });
  } catch (error) {
    console.error("DELETE /api/inventory error:", error);
    return NextResponse.json({ error: "삭제 실패" }, { status: 500 });
  }
}
