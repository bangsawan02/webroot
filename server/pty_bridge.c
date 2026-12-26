#define _GNU_SOURCE
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <pty.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/select.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

/*
 * Tiny, zero-dependency native PTY bridge for Freeroot Terminal WebUI.
 * Uses the same simple line protocol on stdin:
 *   D <base64>\n     -> write decoded bytes to PTY master
 *   R <cols> <rows>\n -> update PTY window size (TIOCSWINSZ)
 *   S <SIGNAME>\n    -> send signal to child process group
 * Raw PTY output is written directly to stdout.
 */

static volatile sig_atomic_t g_stopping = 0;
static pid_t g_child_pid = -1;

static void on_term_signal(int _sig) {
  (void)_sig;
  g_stopping = 1;
  if (g_child_pid > 0) {
    killpg(g_child_pid, SIGHUP);
  }
}

static void set_winsize(int fd, int rows, int cols) {
  if (rows < 4) rows = 4;
  if (rows > 500) rows = 500;
  if (cols < 10) cols = 10;
  if (cols > 500) cols = 500;
  struct winsize ws;
  memset(&ws, 0, sizeof(ws));
  ws.ws_row = (unsigned short)rows;
  ws.ws_col = (unsigned short)cols;
  ioctl(fd, TIOCSWINSZ, &ws);
}

static int b64_val(unsigned char c) {
  if (c >= 'A' && c <= 'Z') return c - 'A';
  if (c >= 'a' && c <= 'z') return c - 'a' + 26;
  if (c >= '0' && c <= '9') return c - '0' + 52;
  if (c == '+') return 62;
  if (c == '/') return 63;
  return -1;
}

static size_t b64_decode(const char *src, size_t len, unsigned char *dst, size_t dst_cap) {
  size_t out = 0;
  unsigned int val = 0;
  int valb = -8;
  for (size_t i = 0; i < len; i++) {
    unsigned char c = (unsigned char)src[i];
    if (c == '=') break;
    int d = b64_val(c);
    if (d < 0) continue;
    val = (val << 6) | (unsigned int)d;
    valb += 6;
    if (valb >= 0) {
      if (out >= dst_cap) break;
      dst[out++] = (unsigned char)((val >> valb) & 0xFF);
      valb -= 8;
    }
  }
  return out;
}

static int write_all(int fd, const unsigned char *buf, size_t len) {
  size_t off = 0;
  while (off < len) {
    ssize_t n = write(fd, buf + off, len - off);
    if (n > 0) {
      off += (size_t)n;
    } else if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
      fd_set wfds;
      FD_ZERO(&wfds);
      FD_SET(fd, &wfds);
      struct timeval tv = {0, 200000};
      select(fd + 1, NULL, &wfds, NULL, &tv);
    } else if (n < 0 && errno == EINTR) {
      continue;
    } else {
      return -1;
    }
  }
  return 0;
}

static void handle_line(int master_fd, const char *line, size_t len) {
  if (len < 2) return;
  if (line[0] == 'D' && line[1] == ' ') {
    size_t b64_len = len - 2;
    size_t cap = (b64_len * 3) / 4 + 8;
    unsigned char stack_buf[4096];
    unsigned char *out_buf = cap <= sizeof(stack_buf) ? stack_buf : (unsigned char *)malloc(cap);
    if (!out_buf) return;
    size_t n = b64_decode(line + 2, b64_len, out_buf, cap);
    if (n > 0) {
      if (write_all(master_fd, out_buf, n) < 0) {
        g_stopping = 1;
      }
    }
    if (out_buf != stack_buf) free(out_buf);
  } else if (line[0] == 'R' && line[1] == ' ') {
    int cols = 80, rows = 24;
    if (sscanf(line + 2, "%d %d", &cols, &rows) == 2) {
      set_winsize(master_fd, rows, cols);
    }
  } else if (line[0] == 'S' && line[1] == ' ') {
    const char *s = line + 2;
    int sig = 0;
    if (strcmp(s, "SIGINT") == 0) sig = SIGINT;
    else if (strcmp(s, "SIGTERM") == 0) sig = SIGTERM;
    else if (strcmp(s, "SIGHUP") == 0) sig = SIGHUP;
    else if (strcmp(s, "SIGQUIT") == 0) sig = SIGQUIT;
    else if (strcmp(s, "SIGKILL") == 0) sig = SIGKILL;
    if (sig > 0 && g_child_pid > 0) {
      if (killpg(g_child_pid, sig) < 0) {
        kill(g_child_pid, sig);
      }
    }
  }
}

static void set_nonblock(int fd) {
  int flags = fcntl(fd, F_GETFL, 0);
  if (flags >= 0) {
    fcntl(fd, F_SETFL, flags | O_NONBLOCK);
  }
}

static int status_to_code(int status) {
  if (WIFEXITED(status)) return WEXITSTATUS(status);
  if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
  return 0;
}

int main(int argc, char **argv) {
  if (argc < 4) {
    fprintf(stderr, "Usage: pty_bridge <cols> <rows> <cmd> [args...]\n");
    return 2;
  }

  int cols = atoi(argv[1]);
  int rows = atoi(argv[2]);
  if (cols < 10) cols = 80;
  if (rows < 4) rows = 24;

  struct winsize ws;
  memset(&ws, 0, sizeof(ws));
  ws.ws_col = (unsigned short)cols;
  ws.ws_row = (unsigned short)rows;

  int master_fd = -1;
  pid_t pid = forkpty(&master_fd, NULL, NULL, &ws);
  if (pid < 0) {
    perror("forkpty");
    return 1;
  }
  if (pid == 0) {
    setenv("TERM", "xterm-256color", 0);
    setenv("COLORTERM", "truecolor", 0);
    execvp(argv[3], &argv[3]);
    perror("execvp");
    _exit(127);
  }

  g_child_pid = pid;
  signal(SIGTERM, on_term_signal);
  signal(SIGINT, on_term_signal);
  signal(SIGHUP, on_term_signal);
  signal(SIGPIPE, SIG_IGN);

  set_nonblock(STDIN_FILENO);
  set_nonblock(master_fd);

  char *in_buf = NULL;
  size_t in_len = 0;
  size_t in_cap = 0;
  int stdin_closed = 0;
  int child_exited = 0;
  int exit_code = 0;
  unsigned char out_buf[65536];

  while (!g_stopping) {
    fd_set rfds;
    FD_ZERO(&rfds);
    FD_SET(master_fd, &rfds);
    int maxfd = master_fd;
    if (!stdin_closed) {
      FD_SET(STDIN_FILENO, &rfds);
      if (STDIN_FILENO > maxfd) maxfd = STDIN_FILENO;
    }

    struct timeval tv = {0, 200000};
    int ready = select(maxfd + 1, &rfds, NULL, NULL, &tv);
    if (ready < 0) {
      if (errno == EINTR) continue;
      break;
    }

    if (FD_ISSET(master_fd, &rfds)) {
      ssize_t n = read(master_fd, out_buf, sizeof(out_buf));
      if (n > 0) {
        if (write_all(STDOUT_FILENO, out_buf, (size_t)n) < 0) {
          g_stopping = 1;
          break;
        }
      } else if (n == 0 || (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK)) {
        break;
      }
    }

    if (!stdin_closed && FD_ISSET(STDIN_FILENO, &rfds)) {
      unsigned char tmp[16384];
      ssize_t n = read(STDIN_FILENO, tmp, sizeof(tmp));
      if (n == 0) {
        stdin_closed = 1;
      } else if (n > 0) {
        if (in_len + (size_t)n + 1 > in_cap) {
          size_t new_cap = (in_len + (size_t)n + 1) * 2;
          if (new_cap > 4 * 1024 * 1024) {
            in_len = 0;
          } else {
            char *next = (char *)realloc(in_buf, new_cap);
            if (!next) {
              g_stopping = 1;
              break;
            }
            in_buf = next;
            in_cap = new_cap;
          }
        }
        memcpy(in_buf + in_len, tmp, (size_t)n);
        in_len += (size_t)n;
        in_buf[in_len] = '\0';

        char *start = in_buf;
        char *nl;
        while ((nl = (char *)memchr(start, '\n', in_len - (size_t)(start - in_buf))) != NULL) {
          size_t line_len = (size_t)(nl - start);
          if (line_len > 0 && start[line_len - 1] == '\r') line_len--;
          start[line_len] = '\0';
          if (line_len > 0) {
            handle_line(master_fd, start, line_len);
          }
          start = nl + 1;
        }
        size_t rem = in_len - (size_t)(start - in_buf);
        if (rem > 0 && start != in_buf) {
          memmove(in_buf, start, rem);
        }
        in_len = rem;
      } else if (errno != EAGAIN && errno != EWOULDBLOCK) {
        stdin_closed = 1;
      }
    }

    int status = 0;
    pid_t w = waitpid(pid, &status, WNOHANG);
    if (w == pid) {
      child_exited = 1;
      exit_code = status_to_code(status);
      for (int i = 0; i < 15; i++) {
        fd_set dr;
        FD_ZERO(&dr);
        FD_SET(master_fd, &dr);
        struct timeval dtv = {0, 20000};
        if (select(master_fd + 1, &dr, NULL, NULL, &dtv) <= 0) break;
        ssize_t n = read(master_fd, out_buf, sizeof(out_buf));
        if (n <= 0) break;
        write_all(STDOUT_FILENO, out_buf, (size_t)n);
      }
      break;
    }
  }

  free(in_buf);
  close(master_fd);

  if (!child_exited) {
    int status = 0;
    pid_t w = waitpid(pid, &status, WNOHANG);
    if (w == pid) {
      exit_code = status_to_code(status);
    } else {
      killpg(pid, SIGTERM);
      if (waitpid(pid, &status, 0) == pid) {
        exit_code = status_to_code(status);
      }
    }
  }

  return exit_code;
}
