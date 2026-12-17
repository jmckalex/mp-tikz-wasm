/* nopopen.c — popen() and pclose() for dvips.wasm: they never start a process.
 * dvips opens a pipe for `-o |command` (output to a command) and for a figure
 * file named "`command"; neither has a process to talk to in a module. Linked
 * ahead of libc, like nosystem.c, so that the module imports nothing that could
 * spawn one (scripts/check-nosystem.sh); dvips reports the failure as it does
 * for any pipe that cannot be opened. */
#include <errno.h>
#include <stdio.h>

FILE *popen(const char *command, const char *mode) {
  (void)command; (void)mode;
  errno = ENOSYS;
  return NULL;
}

int pclose(FILE *stream) {
  (void)stream;
  errno = ECHILD;
  return -1;
}
