// Linux per-file supervisor. A subreaper adopts descendants even after setsid.
#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/prctl.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static volatile sig_atomic_t stop_requested;
static void request_stop(int signal_number) {
    (void)signal_number;
    stop_requested = 1;
}

static int fail(const char *operation) {
    perror(operation);
    return 125; // The caller must retain fixture state and stop the shard.
}

int supervise_qualification_process(int argc, char **argv, int (*prepare)(void)) {
    struct sigaction handler = {.sa_handler = request_stop};
    sigemptyset(&handler.sa_mask);
    if (argc < 3) return 125;
    if (sigaction(SIGTERM, &handler, NULL) || sigaction(SIGINT, &handler, NULL) ||
        prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) ||
        prctl(PR_SET_PDEATHSIG, SIGTERM, 0, 0, 0)) return fail("process ownership setup");
    if (getppid() != strtol(argv[1], NULL, 10) || stop_requested) return 125;

    char children_path[100];
    snprintf(children_path, sizeof children_path, "/proc/self/task/%ld/children", (long)getpid());
    if (access(children_path, R_OK)) return fail("direct child inventory");
    // Optional caller-owned resources are created after parent-death supervision is armed.
    if (prepare) {
        if (prepare()) return 1;
        if (stop_requested) return 128 + SIGTERM;
    }
    pid_t root = fork();
    if (root < 0) return fail("fork test");
    if (root == 0) {
        execv(argv[2], argv + 2);
        perror("exec test");
        _exit(126);
    }

    int status, result = 125, root_finished = 0;
    struct timespec cleanup_started = {0}, now, pause = {.tv_nsec = 20000000};
    int cleaning = 0;
    for (;;) {
        pid_t pid;
        while ((pid = waitpid(-1, &status, WNOHANG)) > 0) {
            if (pid != root || root_finished) continue;
            root_finished = 1;
            result = WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
        }
        if (pid < 0 && errno == ECHILD) return result;
        if (pid < 0 && errno != EINTR) return fail("wait for owned children");

        if (stop_requested || root_finished) {
            if (clock_gettime(CLOCK_MONOTONIC, &now)) return fail("cleanup clock");
            if (!cleaning) {
                cleanup_started = now;
                cleaning = 1;
            }
            if (now.tv_sec - cleanup_started.tv_sec >= 5) {
                fputs("Owned child exit could not be verified within cleanup deadline\n", stderr);
                return 125;
            }
            // Only unreaped direct children are signaled. Their PIDs cannot
            // be recycled before waitpid, and orphans are adopted here.
            FILE *children = fopen(children_path, "r");
            if (!children) return fail("read direct child inventory");
            int child;
            while (fscanf(children, "%d", &child) == 1) {
                if (child > 0 && kill(child, SIGKILL) && errno != ESRCH) {
                    fclose(children);
                    return fail("stop owned child");
                }
            }
            if (ferror(children)) {
                fclose(children);
                return fail("read direct child inventory");
            }
            fclose(children);
        }
        nanosleep(&pause, NULL);
    }
}

#ifndef PONDEROSA_QUALIFICATION_EMBEDDED
int main(int argc, char **argv) {
    return supervise_qualification_process(argc, argv, NULL);
}
#endif
