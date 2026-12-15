import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireInternalAuth } from "@/lib/internal-auth";
import { todayKST } from "@/lib/businessDays";
import { getHrHolidays } from "@/lib/hrHolidays";
import { sendLn2Webhook } from "@/lib/ln2Webhook";
import { runLn2Check, type Ln2Target } from "@/lib/ln2Check";

const DEFAULT_BUSINESS_DAYS = 7;

/** 감시 대상(monitor_volume_days 설정 + 사용 중) 품목마다 '가장 최근 입고' 1건
 *  → 새 입고가 들어오면 그 품목의 기한이 자동 리셋됨 */
async function loadTargets(): Promise<Ln2Target[]> {
  const items = await prisma.item.findMany({
    where: { monitorVolumeDays: { not: null }, isActive: true },
    orderBy: { code: "asc" },
    select: {
      code: true,
      name: true,
      monitorVolumeDays: true,
      inventoryTxs: {
        where: { txType: "입고" },
        orderBy: [{ txDate: "desc" }, { id: "desc" }],
        take: 1,
        select: { txDate: true },
      },
    },
  });
  return items.map((i) => ({
    code: i.code,
    name: i.name,
    days: i.monitorVolumeDays ?? DEFAULT_BUSINESS_DAYS,
    latestInbound: i.inventoryTxs[0]?.txDate ?? null,
  }));
}

export async function POST(request: Request) {
  const auth = await requireInternalAuth(request);
  if (!auth.ok) return auth.response;

  const today = todayKST();
  const results = await runLn2Check(
    await loadTargets(),
    {
      getHolidays: getHrHolidays,
      send: sendLn2Webhook,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      today,
    },
    process.env.LN2_ALERT_WEBHOOK_URL,
  );

  // 기한 도달/경과 품목마다 웹훅 발사 (새 입고 전까지 매일 1회 반복). 하나라도 실패하면 500 → 예약 작업 실패로 기록
  const failed = results.some((r) => r.failed);
  return NextResponse.json(
    { ok: !failed, today, sent: results.filter((r) => r.sent).length, results },
    { status: failed ? 500 : 200 },
  );
}
