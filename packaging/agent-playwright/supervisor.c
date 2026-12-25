#define _XOPEN_SOURCE 700
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

int supervise_qualification_process(int argc, char **argv, int (*prepare)(void),
    int timeout_ms, int *drained, int *timed_out);

#ifndef PONDEROSA_PLAYWRIGHT_DEADLINE_MS
#define PONDEROSA_PLAYWRIGHT_DEADLINE_MS 60000
#endif

static char profile[PATH_MAX];
static const char *name;
static int parent_fd = -1;
static struct stat identity;
static int owned;

static int prepare_profile(void) {
    const char *tmp = getenv("TMPDIR");
    char parent[PATH_MAX];
    if (realpath(tmp && *tmp ? tmp : "/tmp", parent)) {
        int length = snprintf(profile, sizeof profile, "%s/pwp.XXXXXXXX", parent);
        if (length > 0 && (size_t)length < sizeof profile) {
            parent_fd = open(parent, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
            if (parent_fd >= 0 && mkdtemp(profile)) {
                name = strrchr(profile, '/') + 1;
                if (!fstatat(parent_fd, name, &identity, AT_SYMLINK_NOFOLLOW) &&
                    S_ISDIR(identity.st_mode) && identity.st_uid == geteuid()) {
                    owned = 1;
                    if (!setenv("TMPDIR", profile, 1) && !setenv("TMP", profile, 1) &&
                        !setenv("TEMP", profile, 1)) return 0;
                }
            }
        }
    }
    fputs("Agent Playwright temporary storage is unavailable in this harness.\n", stderr);
    return 1;
}

static int remove_profile(void) {
    struct stat current;
    if (fstatat(parent_fd, name, &current, AT_SYMLINK_NOFOLLOW)) return -1;
    if (!S_ISDIR(current.st_mode) || current.st_dev != identity.st_dev || current.st_ino != identity.st_ino) return -1;
    pid_t child = fork();
    if (child < 0) return -1;
    if (!child) {
        if (!fchdir(parent_fd)) execl("/bin/rm", "rm", "-r", "--one-file-system", "--", name, (char *)NULL);
        _exit(1);
    }
    int status;
    pid_t exited;
    do {
        exited = waitpid(child, &status, 0);
    } while (exited < 0 && errno == EINTR);
    return exited == child && WIFEXITED(status) && !WEXITSTATUS(status) ? 0 : -1;
}

int main(int argc, char **argv) {
    int drained, timed_out;
    int status = supervise_qualification_process(argc, argv, prepare_profile,
        PONDEROSA_PLAYWRIGHT_DEADLINE_MS, &drained, &timed_out);
    if (!drained) {
        fputs("Agent Playwright could not verify process teardown. Any temporary state was retained.\n", stderr);
        status = 125;
    } else if (owned && remove_profile()) {
        fputs("Agent Playwright could not remove its temporary directory. Temporary profile custody is unresolved.\n", stderr);
        status = 125;
    }
    if (parent_fd >= 0) close(parent_fd);
    if (timed_out && status == 124) {
        fputs("Agent Playwright reached its task deadline and verified process teardown.\n", stderr);
    }
    // Reserve shell signal statuses for the loss of this supervisor itself.
    if (status >= 128) {
        fprintf(stderr, "Agent Playwright worker exited with status %d. Process teardown was verified.\n", status);
        return 126;
    }
    return status;
}
