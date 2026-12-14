// API 사용법 안내의 세션 확인 — 앱마다 다른 유일한 파일(재고 관리).
// requireAuth() 는 로그인만 보므로 역할·활성까지 확인하는 getSessionUser() 를 쓴다.
import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth-helpers";

/** 로그인한 등록·활성 사용자가 아니면 거절 응답(미로그인 401, 미등록·비활성 403), 맞으면 null. */
export async function checkCatalogSession(): Promise<NextResponse | null> {
  const user = await getSessionUser();
  if ("error" in user) return NextResponse.json({ error: user.error }, { status: user.status });
  return null;
}
