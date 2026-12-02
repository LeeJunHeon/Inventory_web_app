-- ============================================================
-- 타겟 순도 (target_unit.purity) 소수 자릿수 확대: numeric(6,3) → numeric(13,10)
--   실행: DBeaver 에서 직접 실행 (prisma migrate 금지)
--   적용: 2026-12-02 운영 DB 적용 완료 (확인 쿼리 결과 13, 10)
--   반영: schema.prisma TargetUnit.purity @db.Decimal(13, 10) → `npx prisma generate`
-- ============================================================

-- ── 1. 컬럼 형식 변경 ────────────────────────────────────
-- 정수부 3자리(100) + 소수 10자리 = 13자리. 앱은 순도를 JS Number 로 다루므로
-- 유효숫자 15자리 안에 들도록 소수 10자리로 정했다.
-- 기존 값(소수 3자리)은 그대로 남고 뒤에 0 만 채워진다 (99.990 → 99.9900000000).
ALTER TABLE target_unit ALTER COLUMN purity TYPE numeric(13,10);

-- ── 2. 결과 확인 ─────────────────────────────────────────
-- numeric_precision = 13, numeric_scale = 10 이면 정상
SELECT column_name, data_type, numeric_precision, numeric_scale, is_nullable
FROM information_schema.columns
WHERE table_name = 'target_unit' AND column_name = 'purity';
