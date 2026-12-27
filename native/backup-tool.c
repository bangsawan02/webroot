/*
 * backup-tool — native helper for the OpenCode DB / Firefox profile
 * backup scripts (scripts/backup-db.sh, scripts/restore-db.sh,
 * scripts/backup-firefox.sh, scripts/restore-firefox.sh).
 *
 * Why this exists: the backup scripts originally relied on python3
 * (SQLite online backup API + integrity checks) with a Node
 * (node:sqlite) fallback. On the slim host image python3 may be
 * absent, and on ARM64 deployments the bundled x86_64 helpers do not
 * run at all. This single-file C program removes the interpreter
 * dependency: built once per architecture (native amd64 + cross
 * aarch64, both static), invoked by the shell scripts when present.
 *
 * Subcommands:
 *   version                             print version, exit 0
 *   hash <file>                         SHA-256 hex digest of file
 *   check-hash <file> <expected-hex>    exit 0 iff digest matches
 *   integrity <db>                      SQLite integrity_check == ok
 *   sqlite-backup <src> <dst>           SQLite online backup src->dst
 *                                       (dst integrity-checked, 0600)
 *   encrypt <in> <out>                  encrypt-then-MAC stream format
 *   decrypt <in> <out>                  verify MAC first, then decrypt
 *   is-encrypted <file>                 exit 0 iff file has our header
 *
 * Crypto format (custom construction over SHA-256/HMAC, NOT an
 * audited format — treat as defense-in-depth, keep the repo private):
 *   header  = "FNBK1" || 0x01 || salt[16] || nonce[16]     (38 bytes)
 *   master  = SHA256(passphrase from env BACKUP_PASSPHRASE)
 *   encKey  = SHA256(master || "enc" || salt)
 *   macKey  = SHA256(master || "mac" || salt)
 *   keystream block i = HMAC-SHA256(encKey, nonce || BE64(i)), XORed
 *   trailer = HMAC-SHA256(macKey, header || ciphertext)   (32 bytes)
 * Salt/nonce are fresh randomness from /dev/urandom per encryption,
 * so identical plaintext never produces identical ciphertext (the
 * scripts' cmp-based "unchanged" shortcut therefore does not apply
 * when encryption is enabled — every run produces a new commit).
 *
 * Build: see Makefile / build.sh. Without -DHAVE_SQLITE3 the SQLite
 * subcommands report unavailable (hash/crypto still work).
 */
#define _POSIX_C_SOURCE 200809L
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <sys/stat.h>
#include <unistd.h>
#ifdef HAVE_SQLITE3
#include <sqlite3.h>
#endif

#define TOOL_VERSION "1.0.0"
#define IO_CHUNK 8192
#define ENC_MAGIC "FNBK1"
#define ENC_MAGIC_LEN 5
#define ENC_VERSION 1
#define ENC_SALT_LEN 16
#define ENC_NONCE_LEN 16
#define ENC_HEADER_LEN (ENC_MAGIC_LEN + 1 + ENC_SALT_LEN + ENC_NONCE_LEN)
#define ENC_TAG_LEN 32

static void die_io(const char *what, const char *path) {
    fprintf(stderr, "[backup-tool] %s %s: %s\n", what, path, strerror(errno));
}

/* ------------------------------------------------------------------ */
/* SHA-256 (FIPS 180-4)                                                */
/* ------------------------------------------------------------------ */
typedef struct {
    uint32_t state[8];
    uint64_t bitlen;
    unsigned char data[64];
    uint32_t datalen;
} sha256_ctx;

static const uint32_t k_sha256[64] = {
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
};

#define ROTR(x, n) (((x) >> (n)) | ((x) << (32 - (n))))

static void sha256_transform(sha256_ctx *ctx, const unsigned char data[]) {
    uint32_t m[64];
    uint32_t a, b, c, d, e, f, g, h, t1, t2;
    int i;
    for (i = 0; i < 16; i++) {
        m[i] = ((uint32_t)data[i * 4] << 24) | ((uint32_t)data[i * 4 + 1] << 16) |
               ((uint32_t)data[i * 4 + 2] << 8) | ((uint32_t)data[i * 4 + 3]);
    }
    for (i = 16; i < 64; i++) {
        uint32_t s0 = ROTR(m[i - 15], 7) ^ ROTR(m[i - 15], 18) ^ (m[i - 15] >> 3);
        uint32_t s1 = ROTR(m[i - 2], 17) ^ ROTR(m[i - 2], 19) ^ (m[i - 2] >> 10);
        m[i] = m[i - 16] + s0 + m[i - 7] + s1;
    }
    a = ctx->state[0]; b = ctx->state[1]; c = ctx->state[2]; d = ctx->state[3];
    e = ctx->state[4]; f = ctx->state[5]; g = ctx->state[6]; h = ctx->state[7];
    for (i = 0; i < 64; i++) {
        uint32_t s1 = ROTR(e, 6) ^ ROTR(e, 11) ^ ROTR(e, 25);
        uint32_t ch = (e & f) ^ (~e & g);
        t1 = h + s1 + ch + k_sha256[i] + m[i];
        {
            uint32_t s0 = ROTR(a, 2) ^ ROTR(a, 13) ^ ROTR(a, 22);
            uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
            t2 = s0 + maj;
        }
        h = g; g = f; f = e; e = d + t1; d = c; c = b; b = a; a = t1 + t2;
    }
    ctx->state[0] += a; ctx->state[1] += b; ctx->state[2] += c; ctx->state[3] += d;
    ctx->state[4] += e; ctx->state[5] += f; ctx->state[6] += g; ctx->state[7] += h;
}

static void sha256_init(sha256_ctx *ctx) {
    ctx->datalen = 0;
    ctx->bitlen = 0;
    ctx->state[0] = 0x6a09e667; ctx->state[1] = 0xbb67ae85;
    ctx->state[2] = 0x3c6ef372; ctx->state[3] = 0xa54ff53a;
    ctx->state[4] = 0x510e527f; ctx->state[5] = 0x9b05688c;
    ctx->state[6] = 0x1f83d9ab; ctx->state[7] = 0x5be0cd19;
}

static void sha256_update(sha256_ctx *ctx, const unsigned char data[], size_t len) {
    uint32_t i;
    for (i = 0; i < len; ++i) {
        ctx->data[ctx->datalen] = data[i];
        ctx->datalen++;
        if (ctx->datalen == 64) {
            sha256_transform(ctx, ctx->data);
            ctx->bitlen += 512;
            ctx->datalen = 0;
        }
    }
}

static void sha256_final(sha256_ctx *ctx, unsigned char hash[]) {
    uint32_t i = ctx->datalen;
    if (ctx->datalen < 56) {
        ctx->data[i++] = 0x80;
        while (i < 56) ctx->data[i++] = 0x00;
    } else {
        ctx->data[i++] = 0x80;
        while (i < 64) ctx->data[i++] = 0x00;
        sha256_transform(ctx, ctx->data);
        memset(ctx->data, 0, 56);
    }
    ctx->bitlen += (uint64_t)ctx->datalen * 8;
    ctx->data[63] = (unsigned char)(ctx->bitlen);
    ctx->data[62] = (unsigned char)(ctx->bitlen >> 8);
    ctx->data[61] = (unsigned char)(ctx->bitlen >> 16);
    ctx->data[60] = (unsigned char)(ctx->bitlen >> 24);
    ctx->data[59] = (unsigned char)(ctx->bitlen >> 32);
    ctx->data[58] = (unsigned char)(ctx->bitlen >> 40);
    ctx->data[57] = (unsigned char)(ctx->bitlen >> 48);
    ctx->data[56] = (unsigned char)(ctx->bitlen >> 56);
    sha256_transform(ctx, ctx->data);
    for (i = 0; i < 4; ++i) {
        int j;
        for (j = 0; j < 8; ++j) {
            hash[i + (j * 4)] = (unsigned char)((ctx->state[j] >> (24 - i * 8)) & 0x000000ff);
        }
    }
}

static void sha256(const unsigned char *data, size_t len, unsigned char out[32]) {
    sha256_ctx ctx;
    sha256_init(&ctx);
    sha256_update(&ctx, data, len);
    sha256_final(&ctx, out);
}

static void hmac_sha256(const unsigned char key[32], const unsigned char *data,
                        size_t data_len, unsigned char out[32]) {
    unsigned char pad[64];
    unsigned char inner[32];
    sha256_ctx ctx;
    size_t i;
    /* inner = H(key^ipad || data) */
    for (i = 0; i < 64; i++) pad[i] = (unsigned char)((i < 32 ? key[i] : 0) ^ 0x36);
    sha256_init(&ctx);
    sha256_update(&ctx, pad, 64);
    if (data_len > 0) sha256_update(&ctx, data, data_len);
    sha256_final(&ctx, inner);
    /* out = H(key^opad || inner) */
    for (i = 0; i < 64; i++) pad[i] = (unsigned char)((i < 32 ? key[i] : 0) ^ 0x5c);
    sha256_init(&ctx);
    sha256_update(&ctx, pad, 64);
    sha256_update(&ctx, inner, 32);
    sha256_final(&ctx, out);
}

/* Streaming HMAC for the MAC over header||ciphertext. */
typedef struct {
    unsigned char key[32];
    sha256_ctx inner_ctx;
} hmac_stream;

static void hmac_stream_init(hmac_stream *hs, const unsigned char key[32]) {
    unsigned char pad[64];
    size_t i;
    memcpy(hs->key, key, 32);
    for (i = 0; i < 64; i++) pad[i] = (unsigned char)((i < 32 ? key[i] : 0) ^ 0x36);
    sha256_init(&hs->inner_ctx);
    sha256_update(&hs->inner_ctx, pad, 64);
}

static void hmac_stream_update(hmac_stream *hs, const unsigned char *data, size_t len) {
    sha256_update(&hs->inner_ctx, data, len);
}

static void hmac_stream_final(hmac_stream *hs, unsigned char out[32]) {
    unsigned char pad[64];
    unsigned char inner[32];
    sha256_ctx ctx;
    size_t i;
    sha256_final(&hs->inner_ctx, inner);
    for (i = 0; i < 64; i++) pad[i] = (unsigned char)((i < 32 ? hs->key[i] : 0) ^ 0x5c);
    sha256_init(&ctx);
    sha256_update(&ctx, pad, 64);
    sha256_update(&ctx, inner, 32);
    sha256_final(&ctx, out);
}

static int const_time_eq(const unsigned char *a, const unsigned char *b, size_t len) {
    unsigned char diff = 0;
    size_t i;
    for (i = 0; i < len; i++) diff = (unsigned char)(diff | (unsigned char)(a[i] ^ b[i]));
    return diff == 0;
}

static int read_random(unsigned char *buf, size_t len) {
    FILE *f = fopen("/dev/urandom", "rb");
    size_t got = 0;
    if (!f) return -1;
    while (got < len) {
        size_t n = fread(buf + got, 1, len - got, f);
        if (n == 0) { fclose(f); return -1; }
        got += n;
    }
    fclose(f);
    return 0;
}

static void hex_encode(const unsigned char *bytes, size_t len, char *out) {
    static const char hexd[] = "0123456789abcdef";
    size_t i;
    for (i = 0; i < len; i++) {
        out[i * 2] = hexd[(bytes[i] >> 4) & 0xf];
        out[i * 2 + 1] = hexd[bytes[i] & 0xf];
    }
    out[len * 2] = '\0';
}

static int hash_file(const char *path, unsigned char digest[32]) {
    FILE *f = fopen(path, "rb");
    sha256_ctx ctx;
    unsigned char buf[IO_CHUNK];
    size_t n;
    if (!f) { die_io("cannot open", path); return -1; }
    sha256_init(&ctx);
    while ((n = fread(buf, 1, sizeof(buf), f)) > 0) sha256_update(&ctx, buf, n);
    if (ferror(f)) { die_io("cannot read", path); fclose(f); return -1; }
    fclose(f);
    sha256_final(&ctx, digest);
    return 0;
}

static int cmd_hash(const char *path) {
    unsigned char digest[32];
    char hex[65];
    if (hash_file(path, digest) != 0) return 1;
    hex_encode(digest, 32, hex);
    printf("%s\n", hex);
    return 0;
}

static int cmd_check_hash(const char *path, const char *expected) {
    unsigned char digest[32];
    char hex[65];
    size_t i;
    if (hash_file(path, digest) != 0) return 1;
    hex_encode(digest, 32, hex);
    if (strlen(expected) != 64) {
        fprintf(stderr, "[backup-tool] expected hash must be 64 hex chars\n");
        return 1;
    }
    for (i = 0; i < 64; i++) {
        char c = expected[i];
        if (c >= 'A' && c <= 'F') c = (char)(c + ('a' - 'A'));
        if (c != hex[i]) {
            fprintf(stderr, "[backup-tool] hash mismatch for %s\n", path);
            return 1;
        }
    }
    return 0;
}

/* ------------------------------------------------------------------ */
/* SQLite: integrity check + online backup                             */
/* ------------------------------------------------------------------ */
#ifdef HAVE_SQLITE3
static int sqlite_integrity_ok(const char *path) {
    char uri[4096];
    sqlite3 *db = NULL;
    int ok = 0;
    snprintf(uri, sizeof(uri), "file:%s?mode=ro", path);
    if (sqlite3_open_v2(uri, &db, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI, NULL) != SQLITE_OK) {
        if (db) sqlite3_close(db);
        return 0;
    }
    {
        sqlite3_stmt *stmt = NULL;
        if (sqlite3_prepare_v2(db, "PRAGMA integrity_check", -1, &stmt, NULL) == SQLITE_OK) {
            if (sqlite3_step(stmt) == SQLITE_ROW) {
                const unsigned char *txt = sqlite3_column_text(stmt, 0);
                ok = txt && strcmp((const char *)txt, "ok") == 0;
            }
            sqlite3_finalize(stmt);
        }
        if (ok) {
            /* schema must be readable, like restore-db.sh's check */
            sqlite3_stmt *s2 = NULL;
            if (sqlite3_prepare_v2(db, "SELECT count(*) FROM sqlite_master", -1, &s2, NULL) == SQLITE_OK) {
                ok = sqlite3_step(s2) == SQLITE_ROW;
                sqlite3_finalize(s2);
            } else {
                ok = 0;
            }
        }
    }
    sqlite3_close(db);
    return ok;
}

static int cmd_integrity(const char *path) {
    if (!sqlite_integrity_ok(path)) {
        fprintf(stderr, "[backup-tool] integrity_check failed: %s\n", path);
        return 1;
    }
    return 0;
}

static int cmd_sqlite_backup(const char *src_path, const char *dst_path) {
    char src_uri[4096];
    /* Refuse src == dst before any unlink: the dst cleanup below
       would otherwise delete the source DB itself. */
    {
        char *src_real = realpath(src_path, NULL);
        char *dst_real = realpath(dst_path, NULL);
        int same = strcmp(src_path, dst_path) == 0 ||
                   (src_real && dst_real && strcmp(src_real, dst_real) == 0);
        free(src_real);
        free(dst_real);
        if (same) {
            fprintf(stderr, "[backup-tool] source and destination are the same file, refusing: %s\n", src_path);
            return 1;
        }
    }
    sqlite3 *src = NULL;
    sqlite3 *dst = NULL;
    sqlite3_backup *backup = NULL;
    int rc;
    snprintf(src_uri, sizeof(src_uri), "file:%s?mode=ro", src_path);
    /* remove any previous dst + sidecars so the backup is fresh */
    {
        char side[4096];
        unlink(dst_path);
        snprintf(side, sizeof(side), "%s-wal", dst_path); unlink(side);
        snprintf(side, sizeof(side), "%s-shm", dst_path); unlink(side);
        snprintf(side, sizeof(side), "%s-journal", dst_path); unlink(side);
    }
    if (sqlite3_open_v2(src_uri, &src, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI, NULL) != SQLITE_OK) {
        fprintf(stderr, "[backup-tool] cannot open source DB: %s\n", src_path);
        if (src) sqlite3_close(src);
        return 1;
    }
    if (sqlite3_open(dst_path, &dst) != SQLITE_OK) {
        fprintf(stderr, "[backup-tool] cannot open destination DB: %s\n", dst_path);
        sqlite3_close(src);
        return 1;
    }
    backup = sqlite3_backup_init(dst, "main", src, "main");
    if (!backup) {
        fprintf(stderr, "[backup-tool] sqlite3_backup_init failed\n");
        sqlite3_close(dst);
        sqlite3_close(src);
        unlink(dst_path);
        return 1;
    }
    rc = sqlite3_backup_step(backup, -1);
    sqlite3_backup_finish(backup);
    sqlite3_close(dst);
    sqlite3_close(src);
    if (rc != SQLITE_DONE) {
        fprintf(stderr, "[backup-tool] sqlite backup step failed (rc=%d)\n", rc);
        unlink(dst_path);
        return 1;
    }
    chmod(dst_path, 0600);
    if (!sqlite_integrity_ok(dst_path)) {
        fprintf(stderr, "[backup-tool] integrity_check failed on backup: %s\n", dst_path);
        unlink(dst_path);
        return 1;
    }
    /* stale sidecars of the fresh single-file DB, if any */
    {
        char side[4096];
        snprintf(side, sizeof(side), "%s-wal", dst_path); unlink(side);
        snprintf(side, sizeof(side), "%s-shm", dst_path); unlink(side);
        snprintf(side, sizeof(side), "%s-journal", dst_path); unlink(side);
    }
    return 0;
}
#else
static int cmd_integrity(const char *path) {
    (void)path;
    fprintf(stderr, "[backup-tool] built without SQLite support\n");
    return 2;
}
static int cmd_sqlite_backup(const char *src_path, const char *dst_path) {
    (void)src_path; (void)dst_path;
    fprintf(stderr, "[backup-tool] built without SQLite support\n");
    return 2;
}
#endif

/* ------------------------------------------------------------------ */
/* Encrypt-then-MAC stream format (see header comment)                 */
/* ------------------------------------------------------------------ */
static int derive_keys(const unsigned char salt[ENC_SALT_LEN],
                       unsigned char enc_key[32], unsigned char mac_key[32]) {
    const char *pass = getenv("BACKUP_PASSPHRASE");
    unsigned char master[32];
    sha256_ctx ctx;
    if (!pass || !pass[0]) {
        fprintf(stderr, "[backup-tool] BACKUP_PASSPHRASE env is empty or unset\n");
        return -1;
    }
    sha256((const unsigned char *)pass, strlen(pass), master);
    sha256_init(&ctx);
    sha256_update(&ctx, master, 32);
    sha256_update(&ctx, (const unsigned char *)"enc", 3);
    sha256_update(&ctx, salt, ENC_SALT_LEN);
    sha256_final(&ctx, enc_key);
    sha256_init(&ctx);
    sha256_update(&ctx, master, 32);
    sha256_update(&ctx, (const unsigned char *)"mac", 3);
    sha256_update(&ctx, salt, ENC_SALT_LEN);
    sha256_final(&ctx, mac_key);
    return 0;
}

/* Expand one keystream block: HMAC(enc_key, nonce || BE64(counter)). */
static void keystream_block(const unsigned char enc_key[32],
                            const unsigned char nonce[ENC_NONCE_LEN],
                            uint64_t counter, unsigned char out[32]) {
    unsigned char msg[ENC_NONCE_LEN + 8];
    int i;
    memcpy(msg, nonce, ENC_NONCE_LEN);
    for (i = 0; i < 8; i++) {
        msg[ENC_NONCE_LEN + i] = (unsigned char)(counter >> (56 - i * 8));
    }
    hmac_sha256(enc_key, msg, sizeof(msg), out);
}

static int read_header(FILE *f, unsigned char header[ENC_HEADER_LEN]) {
    if (fread(header, 1, ENC_HEADER_LEN, f) != ENC_HEADER_LEN) return -1;
    if (memcmp(header, ENC_MAGIC, ENC_MAGIC_LEN) != 0) return -1;
    if (header[ENC_MAGIC_LEN] != ENC_VERSION) return -1;
    return 0;
}

static int file_has_header(const char *path) {
    FILE *f = fopen(path, "rb");
    unsigned char header[ENC_HEADER_LEN];
    int ok;
    if (!f) return -1;
    ok = read_header(f, header) == 0;
    fclose(f);
    return ok;
}

static int cmd_is_encrypted(const char *path) {
    int r = file_has_header(path);
    if (r < 0) { die_io("cannot open", path); return 2; }
    return r ? 0 : 1;
}

static int cmd_encrypt(const char *in_path, const char *out_path) {
    unsigned char salt[ENC_SALT_LEN];
    unsigned char nonce[ENC_NONCE_LEN];
    unsigned char header[ENC_HEADER_LEN];
    unsigned char enc_key[32], mac_key[32];
    unsigned char block[32];
    hmac_stream mac;
    FILE *in = NULL, *out = NULL;
    unsigned char buf[IO_CHUNK];
    size_t n, off = 0;
    uint64_t counter = 0;
    int failed = 0;

    if (read_random(salt, sizeof(salt)) != 0 || read_random(nonce, sizeof(nonce)) != 0) {
        fprintf(stderr, "[backup-tool] cannot read /dev/urandom\n");
        return 1;
    }
    if (derive_keys(salt, enc_key, mac_key) != 0) return 1;
    memcpy(header, ENC_MAGIC, ENC_MAGIC_LEN);
    header[ENC_MAGIC_LEN] = ENC_VERSION;
    memcpy(header + ENC_MAGIC_LEN + 1, salt, ENC_SALT_LEN);
    memcpy(header + ENC_MAGIC_LEN + 1 + ENC_SALT_LEN, nonce, ENC_NONCE_LEN);

    in = fopen(in_path, "rb");
    if (!in) { die_io("cannot open", in_path); return 1; }
    out = fopen(out_path, "wb");
    if (!out) { die_io("cannot open", out_path); fclose(in); return 1; }

    hmac_stream_init(&mac, mac_key);
    if (fwrite(header, 1, ENC_HEADER_LEN, out) != ENC_HEADER_LEN) failed = 1;
    hmac_stream_update(&mac, header, ENC_HEADER_LEN);
    keystream_block(enc_key, nonce, counter, block);
    while (!failed && (n = fread(buf, 1, sizeof(buf), in)) > 0) {
        size_t i;
        for (i = 0; i < n; i++) {
            if (off == 32) {
                counter++;
                keystream_block(enc_key, nonce, counter, block);
                off = 0;
            }
            buf[i] = (unsigned char)(buf[i] ^ block[off++]);
        }
        hmac_stream_update(&mac, buf, n);
        if (fwrite(buf, 1, n, out) != n) failed = 1;
    }
    if (ferror(in)) failed = 1;
    if (!failed) {
        unsigned char tag[ENC_TAG_LEN];
        hmac_stream_final(&mac, tag);
        if (fwrite(tag, 1, ENC_TAG_LEN, out) != ENC_TAG_LEN) failed = 1;
    }
    fclose(in);
    if (fclose(out) != 0) failed = 1;
    if (failed) {
        fprintf(stderr, "[backup-tool] encryption failed: %s -> %s\n", in_path, out_path);
        unlink(out_path);
        return 1;
    }
    chmod(out_path, 0600);
    return 0;
}

static int cmd_decrypt(const char *in_path, const char *out_path) {
    unsigned char header[ENC_HEADER_LEN];
    unsigned char enc_key[32], mac_key[32];
    unsigned char stored_tag[ENC_TAG_LEN];
    unsigned char block[32];
    FILE *in = NULL, *out = NULL;
    unsigned char buf[IO_CHUNK];
    hmac_stream mac;
    long file_size, cipher_len;
    size_t counter_off = 0;
    uint64_t counter = 0;
    size_t remaining;
    int failed = 0;

    in = fopen(in_path, "rb");
    if (!in) { die_io("cannot open", in_path); return 1; }
    if (fseek(in, 0, SEEK_END) != 0) failed = 1;
    file_size = failed ? 0 : ftell(in);
    if (file_size < (long)(ENC_HEADER_LEN + ENC_TAG_LEN)) failed = 1;
    cipher_len = file_size - ENC_HEADER_LEN - ENC_TAG_LEN;
    if (failed) {
        fprintf(stderr, "[backup-tool] file too small or unreadable: %s\n", in_path);
        fclose(in);
        return 1;
    }
    rewind(in);
    if (read_header(in, header) != 0) {
        fprintf(stderr, "[backup-tool] not an encrypted backup (bad header): %s\n", in_path);
        fclose(in);
        return 1;
    }
    if (derive_keys(header + ENC_MAGIC_LEN + 1, enc_key, mac_key) != 0) {
        fclose(in);
        return 1;
    }
    /* pass 1: verify MAC over header || ciphertext */
    hmac_stream_init(&mac, mac_key);
    hmac_stream_update(&mac, header, ENC_HEADER_LEN);
    remaining = (size_t)cipher_len;
    while (remaining > 0) {
        size_t want = remaining > IO_CHUNK ? IO_CHUNK : remaining;
        size_t n = fread(buf, 1, want, in);
        if (n != want) { failed = 1; break; }
        hmac_stream_update(&mac, buf, n);
        remaining -= n;
    }
    if (!failed && fread(stored_tag, 1, ENC_TAG_LEN, in) != ENC_TAG_LEN) failed = 1;
    if (!failed) {
        unsigned char calc[ENC_TAG_LEN];
        hmac_stream_final(&mac, calc);
        if (!const_time_eq(calc, stored_tag, ENC_TAG_LEN)) {
            fprintf(stderr, "[backup-tool] MAC verification failed (wrong passphrase or tampered file): %s\n", in_path);
            fclose(in);
            return 1;
        }
    }
    if (failed) {
        fprintf(stderr, "[backup-tool] cannot read encrypted file: %s\n", in_path);
        fclose(in);
        return 1;
    }
    /* pass 2: decrypt */
    if (fseek(in, ENC_HEADER_LEN, SEEK_SET) != 0) { fclose(in); return 1; }
    out = fopen(out_path, "wb");
    if (!out) { die_io("cannot open", out_path); fclose(in); return 1; }
    keystream_block(enc_key, header + ENC_MAGIC_LEN + 1 + ENC_SALT_LEN, counter, block);
    remaining = (size_t)cipher_len;
    while (remaining > 0 && !failed) {
        size_t want = remaining > IO_CHUNK ? IO_CHUNK : remaining;
        size_t n = fread(buf, 1, want, in);
        size_t i;
        if (n != want) { failed = 1; break; }
        for (i = 0; i < n; i++) {
            if (counter_off == 32) {
                counter++;
                keystream_block(enc_key, header + ENC_MAGIC_LEN + 1 + ENC_SALT_LEN, counter, block);
                counter_off = 0;
            }
            buf[i] = (unsigned char)(buf[i] ^ block[counter_off++]);
        }
        if (fwrite(buf, 1, n, out) != n) failed = 1;
        remaining -= n;
    }
    fclose(in);
    if (fclose(out) != 0) failed = 1;
    if (failed) {
        fprintf(stderr, "[backup-tool] decryption failed: %s -> %s\n", in_path, out_path);
        unlink(out_path);
        return 1;
    }
    chmod(out_path, 0600);
    return 0;
}

static void usage(FILE *stream) {
    fprintf(stream,
        "backup-tool " TOOL_VERSION " — native helper for DB/profile backups\n"
        "usage:\n"
        "  backup-tool version\n"
        "  backup-tool hash <file>\n"
        "  backup-tool check-hash <file> <expected-sha256-hex>\n"
        "  backup-tool integrity <db>\n"
        "  backup-tool sqlite-backup <src.db> <dst.bak>\n"
        "  backup-tool encrypt <in> <out>   (env BACKUP_PASSPHRASE)\n"
        "  backup-tool decrypt <in> <out>   (env BACKUP_PASSPHRASE)\n"
        "  backup-tool is-encrypted <file>  (exit 0 = encrypted)\n");
}

int main(int argc, char *argv[]) {
    if (argc < 2) { usage(stderr); return 2; }
    if (strcmp(argv[1], "version") == 0) {
        printf("backup-tool %s\n", TOOL_VERSION);
        return 0;
    }
    if (strcmp(argv[1], "hash") == 0 && argc == 3) return cmd_hash(argv[2]);
    if (strcmp(argv[1], "check-hash") == 0 && argc == 4) return cmd_check_hash(argv[2], argv[3]);
    if (strcmp(argv[1], "integrity") == 0 && argc == 3) return cmd_integrity(argv[2]);
    if (strcmp(argv[1], "sqlite-backup") == 0 && argc == 4) return cmd_sqlite_backup(argv[2], argv[3]);
    if (strcmp(argv[1], "encrypt") == 0 && argc == 4) return cmd_encrypt(argv[2], argv[3]);
    if (strcmp(argv[1], "decrypt") == 0 && argc == 4) return cmd_decrypt(argv[2], argv[3]);
    if (strcmp(argv[1], "is-encrypted") == 0 && argc == 3) return cmd_is_encrypted(argv[2]);
    usage(stderr);
    return 2;
}
