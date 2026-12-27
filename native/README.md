# backup-tool (native C)

Single-file C helper used by the backup scripts (`scripts/backup-db.sh`,
`scripts/restore-db.sh`, `scripts/backup-firefox.sh`,
`scripts/restore-firefox.sh`) so SQLite online backup / integrity
checks and optional archive encryption do **not** depend on python3
(or Node's `node:sqlite`) at runtime. The scripts pick a bundled
binary by architecture and fall back to python3/node when none runs:

- `assets/native/backup-tool-amd64` — x86_64, static
- `assets/native/backup-tool-arm64` — aarch64 (ARM64), static, cross-compiled

## Subcommands

| Command | Purpose |
|---|---|
| `backup-tool version` | print version |
| `backup-tool hash <file>` | SHA-256 hex digest |
| `backup-tool check-hash <file> <hex>` | exit 0 iff digest matches (binary integrity check) |
| `backup-tool integrity <db>` | SQLite `integrity_check` must return `ok` |
| `backup-tool sqlite-backup <src> <dst>` | SQLite online backup API, dst integrity-checked, mode 0600 |
| `backup-tool encrypt <in> <out>` | encrypt with env `BACKUP_PASSPHRASE` |
| `backup-tool decrypt <in> <out>` | verify MAC first, then decrypt |
| `backup-tool is-encrypted <file>` | exit 0 iff file has the encrypted header |

## Encrypted format (custom, see `backup-tool.c` header)

`header(38B: magic "FNBK1" + version + salt[16] + nonce[16]) || ciphertext || HMAC tag(32B)`

Keys are SHA-256 derivations of the passphrase + salt; the keystream
is HMAC-SHA256 in counter mode and the whole file is
encrypt-then-MAC. This is a small custom construction over SHA-256
implemented in the same file — **not an audited format**. Treat it as
defense-in-depth (tamper evidence + confidentiality against casual
reads) and still keep the GitHub repo private. Passphrase comes from
the `BACKUP_PASSPHRASE` environment variable only (never argv), and
encryption is opt-in via `BACKUP_ENCRYPTION=1` in the backup scripts.

## Building

On a Debian/Ubuntu x86_64 machine (in this project: inside the
FreeRoot VM as root):

```sh
sh native/build.sh          # apt-installs gcc + ARM64 cross gcc + sqlite3 dev, builds both
# or, with the toolchain already installed:
SKIP_APT=1 sh native/build.sh
make -C native amd64        # just the native binary
make -C native arm64        # just the cross binary
```

The committed binaries in `assets/native/` were produced this way.
Rebuild and commit them whenever `backup-tool.c` changes. In this
repo the binaries are normally rebuilt by GitHub Actions
(`.github/workflows/build-native.yml` on any `native/**` change,
which smoke-tests the amd64 binary and auto-commits the rebuilt
binaries back with `[skip ci]`) — compiling locally in the prod
container is intentionally avoided (RAM).
