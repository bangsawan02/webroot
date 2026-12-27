# Native backup-tool builds (see build.sh for the VM-based build used
# for the committed binaries in assets/native/).
#
#   make amd64   x86_64 static binary (host gcc + libsqlite3)
#   make arm64   aarch64 static binary (aarch64-linux-gnu-gcc +
#                arm64 libsqlite3 from the multiarch sysroot)
#   make both    both of the above
#   make clean
#
# SQLITE_LIBS can be overridden, e.g. a sysroot layout:
#   make arm64 SQLITE_LIBS="/path/to/arm64/libsqlite3.a -lpthread -ldl -lm"
CC ?= gcc
CROSS_CC ?= aarch64-linux-gnu-gcc
CFLAGS ?= -O2 -std=c11 -Wall -Wextra -D_FILE_OFFSET_BITS=64
SQLITE_LIBS ?= -lsqlite3 -lpthread -ldl -lm
ARM64_SQLITE_LIBS ?= -L/usr/lib/aarch64-linux-gnu -lsqlite3 -lpthread -ldl -lm
OUT_DIR ?= ../assets/native
SRC := backup-tool.c

.PHONY: all amd64 arm64 clean
all: amd64 arm64

amd64:
	mkdir -p $(OUT_DIR)
	$(CC) $(CFLAGS) -DHAVE_SQLITE3 -static -o $(OUT_DIR)/backup-tool-amd64 $(SRC) $(SQLITE_LIBS)

arm64:
	mkdir -p $(OUT_DIR)
	$(CROSS_CC) $(CFLAGS) -DHAVE_SQLITE3 -static -o $(OUT_DIR)/backup-tool-arm64 $(SRC) $(ARM64_SQLITE_LIBS)

clean:
	rm -f $(OUT_DIR)/backup-tool-amd64 $(OUT_DIR)/backup-tool-arm64
