/*
 * lease-helper: the fleet-lock and launch helper for @androperator/emulator leases.
 *
 * Node cannot call flock(2), set close-on-exec on an inherited descriptor, or stop a
 * child between fork and exec. This helper does those few things and nothing else.
 * Every command writes one JSON object per line and exits with a documented code.
 *
 *   lease-helper version
 *   lease-helper lock   --fd N --timeout-ms T
 *   lease-helper launch --lock-fd N --report-fd R --permit-fd P --exec-error-fd E -- /abs/program [args...]
 *   lease-helper hold   --lock-fd N --report-fd R --permit-fd P --exec-error-fd E --timeout-ms T -- /abs/program [args...]
 *   lease-helper procinfo PID [PID...]
 *
 * Exit codes: 0 success, 1 lock timeout, 2 usage or setup error, 3 permission refused
 * (parent closed the permit pipe without granting), 4 held command timed out (its group
 * was terminated), 127 exec failed. `hold` otherwise exits with the program's status, or
 * 128 + signal.
 *
 * macOS on Apple silicon only; see docs in the package README.
 */

#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/proc.h>
#include <sys/proc_info.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define PROTOCOL_VERSION 2
#define EXIT_TIMEOUT 1
#define EXIT_USAGE 2
#define EXIT_REFUSED 3
#define EXIT_HOLD_TIMEOUT 4
#define EXIT_EXEC_FAILED 127

#ifdef LEASE_HELPER_TEST_HOOKS
/* Test builds wait at the point named by LEASE_HELPER_PAUSE: they create
 * $LEASE_HELPER_PAUSE_DIR/<pid>.paused and run on once <pid>.resume exists. A file
 * wait, unlike SIGSTOP, behaves like a running helper when its parent dies (a stopped
 * process in an orphaned group would get SIGHUP and SIGCONT from the kernel). */
static void pause_point(const char *name) {
    const char *wanted = getenv("LEASE_HELPER_PAUSE");
    const char *dir = getenv("LEASE_HELPER_PAUSE_DIR");
    if (wanted == NULL || dir == NULL || strcmp(wanted, name) != 0) return;
    char paused[1024], resume[1024];
    snprintf(paused, sizeof paused, "%s/%d.paused", dir, (int)getpid());
    snprintf(resume, sizeof resume, "%s/%d.resume", dir, (int)getpid());
    int fd = open(paused, O_CREAT | O_WRONLY | O_CLOEXEC, 0600);
    if (fd >= 0) close(fd);
    struct timespec wait = {0, 5 * 1000000L};
    while (access(resume, F_OK) != 0) nanosleep(&wait, NULL);
}
#else
#define pause_point(name) ((void)0)
#endif

static int write_all(int fd, const char *text) {
    size_t length = strlen(text);
    while (length > 0) {
        ssize_t written = write(fd, text, length);
        if (written < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        text += written;
        length -= (size_t)written;
    }
    return 0;
}

static void emit(int fd, const char *json) {
    char line[512];
    snprintf(line, sizeof line, "%s\n", json);
    (void)write_all(fd, line);
}

static int usage(const char *message) {
    char json[384];
    snprintf(json, sizeof json, "{\"ok\":false,\"error\":\"usage\",\"message\":\"%s\"}", message);
    emit(STDOUT_FILENO, json);
    return EXIT_USAGE;
}

static int setup_error(int fd, const char *step, int error) {
    char json[256];
    snprintf(json, sizeof json, "{\"ok\":false,\"error\":\"setup\",\"step\":\"%s\",\"errno\":%d}", step, error);
    emit(fd, json);
    return EXIT_USAGE;
}

/* Parse a non-negative decimal integer; -1 on any other input. */
static long parse_number(const char *text) {
    if (text == NULL || *text == '\0') return -1;
    long value = 0;
    for (const char *c = text; *c; c++) {
        if (*c < '0' || *c > '9' || value > 100000000L) return -1;
        value = value * 10 + (*c - '0');
    }
    return value;
}

static int fd_is_open(long fd) {
    return fd >= 0 && fd <= 1024 && fcntl((int)fd, F_GETFD) != -1;
}

static int set_cloexec(int fd, int on) {
    int flags = fcntl(fd, F_GETFD);
    if (flags == -1) return -1;
    return fcntl(fd, F_SETFD, on ? (flags | FD_CLOEXEC) : (flags & ~FD_CLOEXEC));
}

/* Mark every open descriptor above stderr close-on-exec, except `keep`. The launched
 * program then inherits only stdio (and, for `hold`, the lock). */
static int close_others_on_exec(int keep) {
    int size = proc_pidinfo(getpid(), PROC_PIDLISTFDS, 0, NULL, 0);
    if (size <= 0) return -1;
    struct proc_fdinfo *fds = malloc((size_t)size);
    if (fds == NULL) return -1;
    size = proc_pidinfo(getpid(), PROC_PIDLISTFDS, 0, fds, size);
    if (size <= 0) {
        free(fds);
        return -1;
    }
    int count = size / (int)sizeof(struct proc_fdinfo);
    int result = 0;
    for (int i = 0; i < count; i++) {
        int fd = fds[i].proc_fd;
        if (fd > STDERR_FILENO && fd != keep && set_cloexec(fd, 1) == -1 && errno != EBADF) result = -1;
    }
    free(fds);
    return result;
}

/* PID start time from the kernel, the identity Node persists with the PID. */
static int start_time(pid_t pid, unsigned long long *seconds, unsigned long long *micros) {
    struct proc_bsdinfo info;
    if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, (int)sizeof info) != (int)sizeof info) return -1;
    *seconds = info.pbi_start_tvsec;
    *micros = info.pbi_start_tvusec;
    return 0;
}

static int report_identity(int fd, const char *role) {
    unsigned long long seconds, micros;
    if (start_time(getpid(), &seconds, &micros) != 0) return -1;
    char json[256];
    snprintf(json, sizeof json,
             "{\"ok\":true,\"role\":\"%s\",\"pid\":%d,\"pgid\":%d,\"startSec\":%llu,\"startUsec\":%llu}",
             role, (int)getpid(), (int)getpgrp(), seconds, micros);
    emit(fd, json);
    return 0;
}

/* Append text to out as the inside of a JSON string. Returns -1 if it does not fit. */
static int json_escape(char *out, size_t size, const char *text) {
    size_t used = strlen(out);
    for (const unsigned char *c = (const unsigned char *)text; *c; c++) {
        char piece[8];
        if (*c == '"' || *c == '\\') snprintf(piece, sizeof piece, "\\%c", *c);
        else if (*c < 0x20) snprintf(piece, sizeof piece, "\\u%04x", *c);
        else { piece[0] = (char)*c; piece[1] = 0; }
        size_t length = strlen(piece);
        if (used + length + 1 > size) return -1;
        memcpy(out + used, piece, length + 1);
        used += length;
    }
    return 0;
}

/* One line per PID: its kernel identity (start time to the microsecond, parent,
 * process group, executable path); inspectable:false for a live process of another
 * account; alive:false when no such process exists.
 * Node cannot read the start time or the real executable of another process. */
static int command_procinfo(int argc, char **argv) {
    if (argc < 1) return usage("procinfo needs at least one PID");
    for (int i = 0; i < argc; i++) {
        long pid = parse_number(argv[i]);
        if (pid <= 0) return usage("procinfo PIDs must be positive integers");
    }
    for (int i = 0; i < argc; i++) {
        pid_t pid = (pid_t)parse_number(argv[i]);
        struct proc_bsdinfo info;
        char json[PROC_PIDPATHINFO_MAXSIZE * 6 + 256];
        if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, (int)sizeof info) != (int)sizeof info) {
            /* No identity: either no such process, or one this account cannot inspect
             * (another user's), which is alive but never one of ours. */
            int alive = kill(pid, 0) == 0 || errno == EPERM;
            snprintf(json, sizeof json, alive ? "{\"pid\":%d,\"alive\":true,\"inspectable\":false}"
                                              : "{\"pid\":%d,\"alive\":false}", (int)pid);
        } else {
            char path[PROC_PIDPATHINFO_MAXSIZE] = "";
            int has_path = proc_pidpath(pid, path, sizeof path) > 0;
            snprintf(json, sizeof json,
                     "{\"pid\":%d,\"alive\":true,\"inspectable\":true,\"ppid\":%u,\"pgid\":%u,\"startSec\":%llu,\"startUsec\":%llu,\"path\":",
                     (int)pid, info.pbi_ppid, info.pbi_pgid,
                     (unsigned long long)info.pbi_start_tvsec, (unsigned long long)info.pbi_start_tvusec);
            if (has_path) {
                strcat(json, "\"");
                if (json_escape(json, sizeof json - 3, path) != 0) return setup_error(STDOUT_FILENO, "procinfo-path", ENAMETOOLONG);
                strcat(json, "\"}");
            } else {
                strcat(json, "null}");
            }
        }
        size_t length = strlen(json);
        json[length] = '\n';
        json[length + 1] = 0;
        if (write_all(STDOUT_FILENO, json) != 0) return EXIT_USAGE;
    }
    return 0;
}

/* Block until the parent grants (one byte) or closes the pipe (refusal). */
static int await_permission(int fd) {
    char byte;
    for (;;) {
        ssize_t n = read(fd, &byte, 1);
        if (n == 1) return 1;
        if (n < 0 && errno == EINTR) continue;
        return 0;
    }
}

static void exec_or_report(int exec_error_fd, char **argv) {
    /* An ignored SIGPIPE would survive execve; the program gets the default. */
    signal(SIGPIPE, SIG_DFL);
    execv(argv[0], argv);
    char json[160];
    snprintf(json, sizeof json, "{\"ok\":false,\"error\":\"exec\",\"errno\":%d}", errno);
    emit(exec_error_fd, json);
    _exit(EXIT_EXEC_FAILED);
}

/* Every bounded wait uses the monotonic clock: counting sleeps would overrun its limit on a
 * loaded host, where a short sleep can take several times what was asked. */
static struct timespec deadline_after(long ms) {
    struct timespec deadline;
    clock_gettime(CLOCK_MONOTONIC, &deadline);
    deadline.tv_sec += ms / 1000;
    deadline.tv_nsec += (ms % 1000) * 1000000L;
    if (deadline.tv_nsec >= 1000000000L) { deadline.tv_sec++; deadline.tv_nsec -= 1000000000L; }
    return deadline;
}

static int deadline_passed(struct timespec deadline) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return now.tv_sec > deadline.tv_sec || (now.tv_sec == deadline.tv_sec && now.tv_nsec >= deadline.tv_nsec);
}

static int command_lock(int argc, char **argv) {
    long fd = -1, timeout_ms = -1;
    for (int i = 0; i < argc; i++) {
        if (strcmp(argv[i], "--fd") == 0 && i + 1 < argc) fd = parse_number(argv[++i]);
        else if (strcmp(argv[i], "--timeout-ms") == 0 && i + 1 < argc) timeout_ms = parse_number(argv[++i]);
        else return usage("lock takes --fd N --timeout-ms T");
    }
    if (!fd_is_open(fd) || timeout_ms < 0) return usage("lock needs an open --fd and a --timeout-ms");
    struct timespec deadline = deadline_after(timeout_ms);
    for (;;) {
        if (flock((int)fd, LOCK_EX | LOCK_NB) == 0) {
            pause_point("lock-acquired");
            emit(STDOUT_FILENO, "{\"ok\":true}");
            return 0;
        }
        if (errno != EWOULDBLOCK && errno != EINTR) return setup_error(STDOUT_FILENO, "flock", errno);
        if (deadline_passed(deadline)) {
            emit(STDOUT_FILENO, "{\"ok\":false,\"error\":\"timeout\"}");
            return EXIT_TIMEOUT;
        }
        struct timespec pause = {0, 10 * 1000000L};
        nanosleep(&pause, NULL);
    }
}

struct handoff {
    long lock_fd, report_fd, permit_fd, exec_error_fd, timeout_ms;
    char **program;
};

static int parse_handoff(int argc, char **argv, struct handoff *h) {
    h->lock_fd = h->report_fd = h->permit_fd = h->exec_error_fd = h->timeout_ms = -1;
    h->program = NULL;
    for (int i = 0; i < argc; i++) {
        if (strcmp(argv[i], "--") == 0) { h->program = &argv[i + 1]; break; }
        if (i + 1 >= argc) return -1;
        long *slot = strcmp(argv[i], "--lock-fd") == 0 ? &h->lock_fd
                   : strcmp(argv[i], "--report-fd") == 0 ? &h->report_fd
                   : strcmp(argv[i], "--permit-fd") == 0 ? &h->permit_fd
                   : strcmp(argv[i], "--exec-error-fd") == 0 ? &h->exec_error_fd
                   : strcmp(argv[i], "--timeout-ms") == 0 ? &h->timeout_ms : NULL;
        if (slot == NULL) return -1;
        *slot = parse_number(argv[++i]);
    }
    if (h->program == NULL || h->program[0] == NULL || h->program[0][0] != '/') return -1;
    long fds[4] = {h->lock_fd, h->report_fd, h->permit_fd, h->exec_error_fd};
    for (int i = 0; i < 4; i++) {
        if (!fd_is_open(fds[i]) || fds[i] <= STDERR_FILENO) return -1;
        for (int j = 0; j < i; j++) if (fds[i] == fds[j]) return -1;
    }
    return 0;
}

#define HANDOFF_USAGE "takes --lock-fd --report-fd --permit-fd --exec-error-fd (distinct, above 2) -- /absolute/program"

/* launch: become the program. The lock is close-on-exec, so it is held until execve
 * succeeds and never after; the program runs in a new process group led by this PID. */
static int command_launch(int argc, char **argv) {
    struct handoff h;
    if (parse_handoff(argc, argv, &h) != 0 || h.timeout_ms != -1) return usage("launch " HANDOFF_USAGE);
    int report = (int)h.report_fd, permit = (int)h.permit_fd, exec_error = (int)h.exec_error_fd;
    /* A session leader already leads its own group, and setpgid would fail with EPERM. */
    if (getpgrp() != getpid() && setpgid(0, 0) != 0) return setup_error(report, "setpgid", errno);
    if (close_others_on_exec(-1) != 0) return setup_error(report, "cloexec", errno);
    if (report_identity(report, "launch") != 0) return setup_error(report, "identity", errno);
    close(report);
    if (!await_permission(permit)) _exit(EXIT_REFUSED);
    close(permit);
    pause_point("launch-before-exec");
    exec_or_report(exec_error, h.program);
    return EXIT_EXEC_FAILED;
}

/* Waits up to `ms` for the child to exit, without reaping it: as a zombie it keeps its
 * PID and process group from being reused. 1 exited, 0 still running, -1 error. */
static int wait_for(pid_t child, long ms) {
    struct timespec deadline = deadline_after(ms);
    for (;;) {
        siginfo_t info;
        memset(&info, 0, sizeof info);
        if (waitid(P_PID, (id_t)child, &info, WEXITED | WNOHANG | WNOWAIT) == 0) {
            /* macOS can report a stopped or continued child here despite WEXITED alone. */
            if (info.si_pid == child && (info.si_code == CLD_EXITED || info.si_code == CLD_KILLED || info.si_code == CLD_DUMPED)) return 1;
        } else if (errno != EINTR) {
            return -1;
        }
        if (deadline_passed(deadline)) return 0;
        struct timespec pause = {0, 10 * 1000000L};
        nanosleep(&pause, NULL);
    }
}

/* Whether the unreaped child has exited (it is a zombie still holding its PID). */
static int child_exited(pid_t child) {
    siginfo_t info;
    memset(&info, 0, sizeof info);
    return waitid(P_PID, (id_t)child, &info, WEXITED | WNOHANG | WNOWAIT) == 0 && info.si_pid == child;
}

/* Counts live members of the child's group, or -1 if the list cannot be read. Zombies
 * hold no descriptors and are not counted: the child once it has exited, and any other
 * member that proc_pidinfo can no longer describe (it fails with ESRCH for zombies)
 * though kill(pid, 0) still finds it. */
static int live_members(pid_t child) {
    pid_t pids[256];
    /* proc_listpids returns bytes. The unreaped child keeps the group non-empty, so 0
     * means the list could not be read. */
    int bytes = proc_listpids(PROC_PGRP_ONLY, (uint32_t)child, pids, (int)sizeof pids);
    if (bytes <= 0) return -1;
    int count = 0;
    for (int i = 0; i < bytes / (int)sizeof(pid_t); i++) {
        pid_t pid = pids[i];
        if (pid == 0) continue;
        if (pid == child) {
            if (!child_exited(child)) count++;
            continue;
        }
        struct proc_bsdinfo info;
        if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, (int)sizeof info) == (int)sizeof info) {
            if (info.pbi_status != SZOMB) count++;
        } else if (kill(pid, 0) != 0) {
            /* ESRCH: gone. EPERM: alive but not ours to describe (a setuid descendant). */
            if (errno == EPERM) count++;
        }
        /* else: ours, present, but not describable, which is how a zombie looks */
    }
    return count;
}

/* Sends SIGKILL to the group until no live member remains (the child only as a zombie), for
 * up to 5 s; a process forked while an earlier signal was delivered could miss it.
 * Returns the number of members still alive at the end. */
static int clear_group(pid_t child) {
    int spare = 0;
    struct timespec pause = {0, 10 * 1000000L};
#ifdef LEASE_HELPER_TEST_HOOKS
    /* Test builds can skip the kills, standing in for members that survive SIGKILL. */
    spare = getenv("LEASE_HELPER_SPARE_GROUP") != NULL;
    /* A loaded host can stretch each short sleep well past what was asked. */
    const char *stretched = getenv("LEASE_HELPER_CLEAR_PAUSE_MS");
    if (stretched) pause.tv_nsec = atol(stretched) * 1000000L;
#endif
    struct timespec deadline = deadline_after(5000);
    for (;;) {
        if (!spare) killpg(child, SIGKILL);
        int left = live_members(child);
        if (left == 0) return 0;
        /* An unreadable list counts as one survivor, so the caller keeps its record. */
        if (deadline_passed(deadline)) return left < 0 ? 1 : left;
        nanosleep(&pause, NULL);
    }
}

/* hold: run the program as a child in its own process group. The child and all its
 * descendants inherit the lock (deliberately not close-on-exec), so the fleet lock stays
 * held while any of them lives, even after this helper and Node exit. The helper leaves
 * Node's session and ignores terminal and termination signals, so it outlives Node to
 * enforce the time limit: past --timeout-ms it sends SIGTERM to the child's group, then
 * SIGKILL after 5 s. When the child exits, any member left in its group gets SIGKILL.
 * The child is unreaped until then, so its PID and group are not reused. */
static int command_hold(int argc, char **argv) {
    struct handoff h;
    if (parse_handoff(argc, argv, &h) != 0 || h.timeout_ms <= 0) return usage("hold " HANDOFF_USAGE " --timeout-ms T (positive)");
    int lock = (int)h.lock_fd, report = (int)h.report_fd, permit = (int)h.permit_fd, exec_error = (int)h.exec_error_fd;
    if (close_others_on_exec(lock) != 0 || set_cloexec(lock, 0) != 0) return setup_error(report, "cloexec", errno);
    /* A session leader already leads its own session, and setsid would fail with EPERM. */
    if (getsid(0) != getpid() && setsid() < 0) return setup_error(report, "setsid", errno);
    signal(SIGHUP, SIG_IGN);
    signal(SIGINT, SIG_IGN);
    signal(SIGTERM, SIG_IGN);
    /* An inherited ignored SIGCHLD could let the kernel reap the child early, freeing its
     * PID and group ID while the helper may still signal them. */
    signal(SIGCHLD, SIG_DFL);
    if (report_identity(report, "helper") != 0) return setup_error(report, "identity", errno);
    pid_t child = fork();
    if (child < 0) return setup_error(report, "fork", errno);
    if (child == 0) {
        /* The program gets default dispositions back. */
        signal(SIGHUP, SIG_DFL);
        signal(SIGINT, SIG_DFL);
        signal(SIGTERM, SIG_DFL);
        if (setpgid(0, 0) != 0) { setup_error(report, "setpgid", errno); _exit(EXIT_USAGE); }
        if (report_identity(report, "child") != 0) { setup_error(report, "identity", errno); _exit(EXIT_USAGE); }
        close(report);
        if (!await_permission(permit)) _exit(EXIT_REFUSED);
        close(permit);
        pause_point("hold-before-exec");
        exec_or_report(exec_error, h.program);
    }
    /* Only the child may report an exec error or read the permission. */
    close(exec_error);
    close(permit);
    pause_point("hold-waiting");
    int status;
    char json[128];
    /* The child stays unreaped until its group has been cleared, so its PID and group ID
     * name only this group whenever the helper signals it. */
    int r = wait_for(child, h.timeout_ms);
    int timed_out = r == 0;
    if (timed_out) {
        killpg(child, SIGTERM);
        r = wait_for(child, 5000);
    }
    if (r < 0) {
        /* waitid failed, but the child has not been reaped (SIGCHLD is default and this
         * helper reaps nothing else), so its group ID is still ours: end the group rather
         * than leave it holding the lock with no limit. */
        int saved = errno;
        clear_group(child);
        while (waitpid(child, NULL, 0) < 0 && errno == EINTR) {}
        return setup_error(report, "waitid", saved);
    }
    /* Members left behind (a descendant of an exited child, or one that ignored SIGTERM)
     * would keep the inherited lock: end them before reaping. */
    int survivors = clear_group(child);
    char extra[48] = "";
    if (survivors > 0) snprintf(extra, sizeof extra, ",\"groupSurvivors\":%d", survivors);
    if (survivors > 0 && !child_exited(child)) {
        /* The child itself survived SIGKILL (an uninterruptible kernel wait): do not block
         * on it. Exit without reaping it and send no further signals. */
        snprintf(json, sizeof json, "{\"ok\":true,\"role\":\"exit\",\"timedOut\":%s%s}", timed_out ? "true" : "false", extra);
        emit(report, json);
        return EXIT_HOLD_TIMEOUT;
    }
    while (waitpid(child, &status, 0) < 0) {
        if (errno != EINTR) return setup_error(report, "waitpid", errno);
    }
    if (timed_out) {
        snprintf(json, sizeof json, "{\"ok\":true,\"role\":\"exit\",\"timedOut\":true,\"signal\":%d%s}", WIFSIGNALED(status) ? WTERMSIG(status) : 0, extra);
        emit(report, json);
        return EXIT_HOLD_TIMEOUT;
    }
    if (WIFSIGNALED(status)) {
        snprintf(json, sizeof json, "{\"ok\":true,\"role\":\"exit\",\"signal\":%d%s}", WTERMSIG(status), extra);
        emit(report, json);
        return 128 + WTERMSIG(status);
    }
    snprintf(json, sizeof json, "{\"ok\":true,\"role\":\"exit\",\"code\":%d%s}", WEXITSTATUS(status), extra);
    emit(report, json);
    return WEXITSTATUS(status);
}

int main(int argc, char **argv) {
    /* A closed report pipe must fail a write, not kill the helper mid-handoff. */
    signal(SIGPIPE, SIG_IGN);
    if (argc < 2) return usage("commands: version, lock, launch, hold, procinfo");
    if (strcmp(argv[1], "version") == 0 && argc == 2) {
        char json[96];
        snprintf(json, sizeof json, "{\"ok\":true,\"protocol\":%d}", PROTOCOL_VERSION);
        emit(STDOUT_FILENO, json);
        return 0;
    }
    if (strcmp(argv[1], "lock") == 0) return command_lock(argc - 2, argv + 2);
    if (strcmp(argv[1], "launch") == 0) return command_launch(argc - 2, argv + 2);
    if (strcmp(argv[1], "hold") == 0) return command_hold(argc - 2, argv + 2);
    if (strcmp(argv[1], "procinfo") == 0) return command_procinfo(argc - 2, argv + 2);
    return usage("commands: version, lock, launch, hold, procinfo");
}
