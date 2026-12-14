This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## 배포 (NAS)

이미지는 NAS 에서 빌드하지 않는다. main 에 push 하면 GitHub Actions(`.github/workflows/docker-publish.yml`)가 이미지를 빌드해
`ghcr.io/leejunheon/inventory-web:<커밋 SHA>`·`:latest`(빌드 인자 `NEXT_PUBLIC_BASE_PATH=/inventory`) 로 올리고, NAS 는 그 이미지를 받아 재시작만 한다.

1. push 뒤 Actions 가 성공했는지 본다: https://github.com/LeeJunHeon/Inventory_web_app/actions
2. NAS `/volume1/docker/inventory-web` 에서 `sudo ./deploy.sh` — git pull → 그 커밋 이미지 받기 → `:deployed` 로 바꾸기 → `docker compose up -d` → 실행 확인(옛 이미지는 지우지 않는다).
   그 커밋 이미지가 아직 없으면(빌드 중·실패·로그인 안 됨) Actions 주소를 안내하고 아무것도 바꾸지 않은 채 멈춘다.
3. 문제가 있으면 `rollback` 인자 — 바로 전 이미지(`:previous`)와 맞바꾼다(git pull 하지 않음).
4. GitHub 을 쓸 수 없을 때만 `--build` 인자(비상용) — 예전처럼 NAS 에서 직접 빌드해 `:deployed` 로 쓴다.
5. **한 번에 한 앱씩 배포한다**(다른 앱 배포 중이면 멈춘다). NAS 1분 평균 부하가 6 초과이거나 여유 메모리가 500MB 미만이면
   시작하지 않는다 — 확인하고 꼭 해야 할 때만 `sudo GHCR_FORCE=1 ./deploy.sh`(rollback·--build 와 같이 쓸 수 있다). 옛 이미지는 새벽 야간 정리 작업이 지운다.
- 같은 compose 의 운영 DB(`postgres`, `inventory-web-postgres`)는 건드리지 않는다(`up -d --no-deps nextjs`, 이미지 정리도 이 앱 이미지만).
  `docker-compose.yml` 의 postgres 설정을 바꿨을 때는 배포 뒤 따로 `sudo docker compose up -d --no-deps postgres` 로 다시 만든다(DB 가 잠깐 끊긴다).

- 처음 한 번: NAS 에서 `sudo git pull`(새 배포 스크립트 받기) → `sudo docker login ghcr.io`(GitHub 사용자 이름 + `read:packages` 권한
  토큰. 공개 저장소 이미지는 로그인 없이도 받을 수 있다) → 배포. 처음에는 `:previous` 가 없어 되돌리기는 `--build` 로 한다.
- 배포 기록은 앱 폴더의 `.deploy-state`(git 에 넣지 않음)에 이미지마다 현재·이전 커밋 SHA 와 시각으로 남는다. 공용 함수는 `scripts/ghcr-deploy.sh`.
- 예전에 NAS 에서 빌드한 이미지(compose 기본 이름)는 자동으로 지우지 않는다. `sudo docker images` 로 확인해 쓰지 않는 것만 지운다.

### DB 접속
- DB 포트는 NAS 내부 `127.0.0.1:5433` 에만 열린다(사내망에 열지 않음). 앱은 컨테이너 이름(`inventory-web-postgres:5432`)으로 붙는다.
  5433 을 쓰는 곳은 NAS 안쪽의 hr-poller(`network_mode: host`)와 관리자 SSH 터널뿐이다.
- 관리자 DB 조회는 DBeaver 의 SSH 터널로 한다: 기본 탭 호스트 `localhost`, 포트 `5433` / SSH 탭 `192.168.0.210`, 포트 `22222`, NAS 관리자 계정.
- NAS `/etc/ssh/sshd_config` 끝에 아래 규칙이 있어야 터널이 된다. DSM 업데이트로 사라질 수 있으니 터널이 안 되면 다시 넣고 sshd 를 재시작한다.
  ```
  Match User jhlee
      AllowTcpForwarding local
      PermitOpen 127.0.0.1:5433 localhost:5433
  ```

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

> 운영(NAS): 사내 접속은 http://192.168.0.210:8080/inventory 또는 https://vanam.synology.me/inventory 로 한다. NAS 의 3000 포트는 127.0.0.1 에만 열려 있어 NAS 내부에서만 localhost:3000 으로 접속된다.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.
