#define _GNU_SOURCE
#include <errno.h>
#include <stddef.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <unistd.h>

/*
 * Minimal LD_PRELOAD compatibility shim for single-UID user namespaces
 * (e.g. `unshare -Urm` under gVisor / Cloud Run).
 *
 * When only UID/GID 0 is mapped, dpkg/apt calls to chown/lchown/fchown/fchownat
 * for secondary system accounts (such as _apt, shadow, adm, messagebus) fail
 * with EINVAL/EPERM. Using direct syscall() keeps the only external glibc
 * symbols at GLIBC_2.2.5 so the compiled .so works on Ubuntu 20.04, 22.04,
 * and Debian 12 alike.
 */

static int is_userns_unmapped_err(int err) {
  return err == EINVAL || err == EPERM;
}

int chown(const char *path, uid_t owner, gid_t group) {
  long r = syscall(SYS_chown, path, owner, group);
  if (r < 0 && is_userns_unmapped_err(errno)) {
    errno = 0;
    return 0;
  }
  return (int)r;
}

int lchown(const char *path, uid_t owner, gid_t group) {
  long r = syscall(SYS_lchown, path, owner, group);
  if (r < 0 && is_userns_unmapped_err(errno)) {
    errno = 0;
    return 0;
  }
  return (int)r;
}

int fchown(int fd, uid_t owner, gid_t group) {
  long r = syscall(SYS_fchown, fd, owner, group);
  if (r < 0 && is_userns_unmapped_err(errno)) {
    errno = 0;
    return 0;
  }
  return (int)r;
}

int fchownat(int dirfd, const char *path, uid_t owner, gid_t group, int flags) {
  long r = syscall(SYS_fchownat, dirfd, path, owner, group, flags);
  if (r < 0 && is_userns_unmapped_err(errno)) {
    errno = 0;
    return 0;
  }
  return (int)r;
}

int setgroups(size_t size, const gid_t *list) {
  long r = syscall(SYS_setgroups, size, list);
  if (r < 0 && is_userns_unmapped_err(errno)) {
    errno = 0;
    return 0;
  }
  return (int)r;
}

int setgid(gid_t gid) {
  long r = syscall(SYS_setgid, gid);
  if (r < 0 && is_userns_unmapped_err(errno)) {
    errno = 0;
    return 0;
  }
  return (int)r;
}

int setegid(gid_t gid) {
  long r = syscall(SYS_setresgid, (gid_t)-1, gid, (gid_t)-1);
  if (r < 0 && is_userns_unmapped_err(errno)) {
    errno = 0;
    return 0;
  }
  return (int)r;
}

int setuid(uid_t uid) {
  long r = syscall(SYS_setuid, uid);
  if (r < 0 && is_userns_unmapped_err(errno)) {
    errno = 0;
    return 0;
  }
  return (int)r;
}

int seteuid(uid_t uid) {
  long r = syscall(SYS_setresuid, (uid_t)-1, uid, (uid_t)-1);
  if (r < 0 && is_userns_unmapped_err(errno)) {
    errno = 0;
    return 0;
  }
  return (int)r;
}

int setregid(gid_t rgid, gid_t egid) {
  long r = syscall(SYS_setregid, rgid, egid);
  if (r < 0 && is_userns_unmapped_err(errno)) {
    errno = 0;
    return 0;
  }
  return (int)r;
}

int setreuid(uid_t ruid, uid_t euid) {
  long r = syscall(SYS_setreuid, ruid, euid);
  if (r < 0 && is_userns_unmapped_err(errno)) {
    errno = 0;
    return 0;
  }
  return (int)r;
}

int setresgid(gid_t rgid, gid_t egid, gid_t sgid) {
  long r = syscall(SYS_setresgid, rgid, egid, sgid);
  if (r < 0 && is_userns_unmapped_err(errno)) {
    errno = 0;
    return 0;
  }
  return (int)r;
}

int setresuid(uid_t ruid, uid_t euid, uid_t suid) {
  long r = syscall(SYS_setresuid, ruid, euid, suid);
  if (r < 0 && is_userns_unmapped_err(errno)) {
    errno = 0;
    return 0;
  }
  return (int)r;
}
