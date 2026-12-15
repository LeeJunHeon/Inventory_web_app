// LN2(용량 확인) 알림 점검: 감시 품목마다 가장 최근 입고 1건으로 기한을 계산하고, 기한이 지난 품목마다 알림을 보낸다.
// DB·공휴일·발송·대기는 인자로 받아(route 에서 실제 구현을 넘김) 가짜로 바꿔 시험할 수 있게 한다.
import { addBusinessDays } from "@/lib/businessDays";

const DAY_MS = 24 * 60 * 60 * 1000;
// 공휴일 조회 범위(입고일부터 달력 일수): 기준 일수의 3배와 30일 중 큰 쪽
const MIN_HOLIDAY_RANGE_DAYS = 30;
const HOLIDAY_RANGE_FACTOR = 3;
// 구글챗은 스페이스당 초당 1건 제한 → 여러 건을 보낼 때 건 사이 간격
export const SEND_INTERVAL_MS = 1100;

/** 점검 대상 품목 하나와 그 품목의 가장 최근 입고일(없으면 null) */
export interface Ln2Target {
  code: string;
  name: string;
  days: number;
  latestInbound: Date | null;
}

/** 품목별 점검 결과(응답 JSON 에 그대로 들어간다) */
export interface Ln2ItemResult {
  code: string;
  name: string;
  inboundDate: string | null;
  dueDate: string | null;
  sent: boolean;
  holidayReadFailed?: boolean;
  /** 건너뛴 이유 또는 발송 실패 사유 */
  reason?: string;
  failed?: boolean;
}

/** 점검에 필요한 바깥 기능 */
export interface Ln2Deps {
  getHolidays: (fromYmd: string, toYmd: string) => Promise<string[]>;
  send: (args: { itemName: string; inboundDate: string; dueDate: string; days: number }) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  today: string;
}

/** 오류 문구(웹훅 주소가 섞여 있으면 가린다). */
export function safeErrorMessage(e: unknown, secret?: string): string {
  const msg = e instanceof Error ? e.message : String(e);
  return secret ? msg.split(secret).join("(웹훅 주소)") : msg;
}

/** 입고일 기준 기한을 계산한다(공휴일 조회 실패 시 주말만 반영). */
async function dueDateOf(t: Ln2Target & { latestInbound: Date }, deps: Ln2Deps): Promise<{ inboundDate: string; dueDate: string; holidayReadFailed: boolean }> {
  const inboundDate = t.latestInbound.toISOString().slice(0, 10);
  const rangeDays = Math.max(MIN_HOLIDAY_RANGE_DAYS, t.days * HOLIDAY_RANGE_FACTOR);
  const toYmd = new Date(Date.parse(inboundDate) + rangeDays * DAY_MS).toISOString().slice(0, 10);
  let holidays: string[] = [];
  let holidayReadFailed = false;
  try {
    holidays = await deps.getHolidays(inboundDate, toYmd);
  } catch (e) {
    holidayReadFailed = true;
    console.error(`hr.holidays 조회 실패(${t.code}), 주말만 반영:`, safeErrorMessage(e));
  }
  return { inboundDate, dueDate: addBusinessDays(t.latestInbound, t.days, holidays), holidayReadFailed };
}

/** 감시 품목 전체를 점검한다. 한 품목 발송이 실패해도 나머지는 계속한다. */
export async function runLn2Check(targets: Ln2Target[], deps: Ln2Deps, secret?: string): Promise<Ln2ItemResult[]> {
  const results: Ln2ItemResult[] = [];
  let sentAny = false;
  for (const t of targets) {
    const base = { code: t.code, name: t.name };
    if (!t.latestInbound) {
      results.push({ ...base, inboundDate: null, dueDate: null, sent: false, reason: "입고 기록 없음" });
      continue;
    }
    const { inboundDate, dueDate, holidayReadFailed } = await dueDateOf({ ...t, latestInbound: t.latestInbound }, deps);
    const row = { ...base, inboundDate, dueDate, holidayReadFailed };
    if (deps.today < dueDate) {
      results.push({ ...row, sent: false, reason: "기한 전" });
      continue;
    }
    if (sentAny) await deps.sleep(SEND_INTERVAL_MS);
    sentAny = true;
    try {
      await deps.send({ itemName: t.name, inboundDate, dueDate, days: t.days });
      results.push({ ...row, sent: true });
    } catch (e) {
      const reason = safeErrorMessage(e, secret);
      console.error(`LN2 알림 발송 실패(${t.code}):`, reason);
      results.push({ ...row, sent: false, failed: true, reason });
    }
  }
  return results;
}
