# Self-Hosted Kaneo (Build từ Fork + GitHub PR Sync + MinIO)

Thư mục này chứa toàn bộ cấu hình chạy Kaneo trực tiếp từ mã nguồn của nhánh `self-hosted` (build qua `Dockerfile.kaneo`), kèm service `gh-sync` (đồng bộ GitHub PR 1 chiều chỉ đọc) và tùy chọn `minio` (lưu ảnh/file đính kèm ngay trên máy bằng S3-compatible storage).

> **Lưu ý bảo mật:** Vì đây là fork công khai, các file cấu hình thật (`.env`, `minio.env`, `gh-sync/config.json`, `gh-sync/kaneo.env`) đều nằm trong `.gitignore` và **không bao giờ được commit lên Git**.

---

## 1. Dựng trên máy mới

```bash
git clone -b self-hosted git@github.com:kiguri/kaneo.git
cd kaneo/deploy/self-hosted
```

### Bước 1: Tạo các file cấu hình cục bộ
```bash
(
  umask 077
  cp .env.example .env
  cp gh-sync/kaneo.env.example gh-sync/kaneo.env
)
cp gh-sync/config.example.json gh-sync/config.json
```
Điền đầy đủ giá trị vào:
- `.env`: `KANEO_CLIENT_URL` (MagicDNS Tailscale của máy mới), `POSTGRES_PASSWORD` (`openssl rand -hex 32`), `AUTH_SECRET` (`openssl rand -hex 48`).
- `gh-sync/config.json`: `workspaceId`, `projects`, `repos`, `authorAssignees`.
- `gh-sync/kaneo.env`: `KANEO_API_KEY` và `GITHUB_TOKEN`.

### Bước 2: Build từ mã nguồn fork & khởi động stack
```bash
kiri compose up -d --build
# hoặc: docker compose up -d --build
```

### Bước 3: Bật HTTPS nội bộ qua Tailscale Serve
```bash
sudo tailscale set --operator="$USER"
tailscale serve --bg --https=443 http://127.0.0.1:15173
tailscale serve status
```

---

## 2. Bật lưu trữ ảnh trực tiếp trên máy (MinIO / Silo)

Kaneo hỗ trợ lưu ảnh & file đính kèm qua S3-compatible API (`S3_*` trong `.env`). Stack này có sẵn profile `minio` (dùng PGSTY Silo — bản fork MinIO duy trì ổn định, tương thích hoàn toàn biến `MINIO_*` và cổng S3).

1. **Tạo `minio.env`:**
   ```bash
   (umask 077; cp minio.env.example minio.env)
   # Điền MINIO_ROOT_PASSWORD và MINIO_API_CORS_ALLOW_ORIGIN=https://<host>.<tailnet>.ts.net
   ```
2. **Khởi động kèm profile `minio`:**
   ```bash
   kiri compose --profile minio up -d
   ```
3. **Mở cổng S3 API qua Tailscale Serve HTTPS** (để cả trình duyệt của team khi upload presigned URL lẫn container `kaneo` đều gọi được):
   ```bash
   tailscale serve --bg --https=9443 http://127.0.0.1:19000
   ```
4. **Tạo bucket & user riêng trên MinIO Console** (`http://127.0.0.1:19001`):
   - Tạo private bucket tên `kaneo-uploads`.
   - Tạo access key / user có quyền `s3:GetBucketLocation`, `s3:ListBucket` trên `kaneo-uploads` và `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` trên `kaneo-uploads/*` (xem chi tiết tại `apps/docs/core/installation/silo.mdx`).
5. **Bật các biến `S3_*` trong `.env`** (trỏ `S3_ENDPOINT=https://<host>.<tailnet>.ts.net:9443`, `S3_BUCKET=kaneo-uploads`, `S3_FORCE_PATH_STYLE=true`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`), sau đó recreate `kaneo`:
   ```bash
   kiri compose --profile minio up -d --force-recreate kaneo
   ```

---

## 3. Chuyển dữ liệu DB từ máy cũ sang máy mới

**Trên máy cũ:**
```bash
kiri compose exec -T postgres pg_dump -U kaneo -d kaneo --clean --if-exists > kaneo-backup.sql
```
**Trên máy mới (trong `deploy/self-hosted`):**
```bash
kiri compose up -d postgres
kiri compose exec -T postgres psql -U kaneo -d kaneo < kaneo-backup.sql
kiri compose up -d --build
rm -f kaneo-backup.sql
```

---

## 4. Kết nối MCP (`@kaneo/mcp`) cho AI agent
```bash
chmod +x gh-sync/kaneo-mcp.sh
```
Khai báo đường dẫn tuyệt đối `<path>/kaneo/deploy/self-hosted/gh-sync/kaneo-mcp.sh` làm stdio MCP server trong T3 Code / Cursor / Claude.

---

## 5. Quy trình Update

### Kéo bản mới từ upstream `usekaneo/kaneo` và rebuild
```bash
# Backup DB trước khi nâng cấp
cd deploy/self-hosted
kiri compose exec -T postgres pg_dump -U kaneo -d kaneo --clean --if-exists > "kaneo-pre-upgrade-$(date +%F).sql"

# Đồng bộ main từ upstream rồi merge vào self-hosted
cd ../..
git fetch upstream
git checkout main
git merge --ff-only upstream/main
git push origin main

git checkout self-hosted
git merge main
git push origin self-hosted

# Rebuild & khởi động lại
cd deploy/self-hosted
kiri compose up -d --build
kiri compose logs -f --tail=50 kaneo
```

### Chỉ sửa `gh-sync/config.json` hoặc `gh-sync/sync.mjs`
```bash
cd deploy/self-hosted
kiri compose restart gh-sync
kiri compose logs --tail=20 gh-sync
```
