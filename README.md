# webroot

Applet Freeroot (React + Vite + Express + TypeScript) dengan VM FreeRoot,
terminal, dan desktop KasmVNC/Firefox.

## Secret: `SYNC_REPO_URL`

URL repo ini sendiri, dipakai `scripts/sync-repo.sh` (berjalan di
`prestart`/`predev`, lihat `package.json`) untuk bootstrap checkout bila
`.git` hilang di worktree — tanpa URL ini sync hanya bekerja bila sudah
ada git checkout dengan upstream.

| Item | Nilai |
|---|---|
| Nama secret | `SYNC_REPO_URL` |
| Level | GitHub **organization secret** (organisasi `telokuh2`) |
| Visibilitas | `all` (semua repo di org `telokuh2`) |
| Nilai | `https://github.com/bangsawan02/webroot.git` |
| Di-set pada | 2026-12-27 |

Set / perbarui secret-nya:

```sh
gh secret set SYNC_REPO_URL --org telokuh2 --visibility all \
  --body "https://github.com/bangsawan02/webroot.git"
gh secret list --org telokuh2   # verifikasi
```

Catatan:

- Nilai secret ini hanya URL repo, bukan kredensial. Repo bersifat
  private; aksesnya memakai `GH_TOKEN`/`GITHUB_TOKEN` dari environment
  yang disuplai on-the-fly (credential helper di `scripts/sync-repo.sh`),
  tidak pernah di-commit.
- Organization secret di atas dipakai GitHub Actions/Dependabot/
  Codespaces di repo-repo `telokuh2`. Runtime container applet ini
  terpisah: di sana `SYNC_REPO_URL` perlu tersedia sebagai env hosting
  (Secrets panel / `.env`, lihat `.env.example`).
