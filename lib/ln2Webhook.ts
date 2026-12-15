export async function sendLn2Webhook(args: {
  itemName: string;
  inboundDate: string; // YYYY-MM-DD
  dueDate: string;     // YYYY-MM-DD
  days: number;        // 확인 기한 기준 영업일 수(item.monitor_volume_days)
}): Promise<void> {
  const url = process.env.LN2_ALERT_WEBHOOK_URL;
  if (!url) throw new Error("LN2_ALERT_WEBHOOK_URL 환경변수 누락");

  const text =
    `⚠️ [재고 알림] ${args.itemName} 용량 확인 필요\n` +
    `· 입고일: ${args.inboundDate}\n` +
    `· 확인 기한(${args.days}영업일): ${args.dueDate} 경과\n` +
    `오늘 용량을 측정해 주세요.`;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }), // Slack/Dooray=={text}. Discord면 {content: text}로 바꿀 것
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    // 응답 본문은 로그·응답에 남기지 않는다(상태 코드만)
    await res.body?.cancel().catch(() => {});
    throw new Error(`웹훅 전송 실패 (HTTP ${res.status})`);
  }
}
