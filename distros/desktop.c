// Linux guest desktop. Only the framebuffer and PL011 cross the machine boundary.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pty.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/sysinfo.h>
#include <sys/utsname.h>
#include <termios.h>
#include <unistd.h>

enum {
    WIDTH = 1024,
    HEIGHT = 768,
    DARK = 0x0d1d32,
    MINT = 0x66e8d1,
    WHITE = 0xf5f9fa,
    INK = 0x203950,
    MUTED = 0xabc8de
};
static const char *system_name;
static uint32_t *fb;
static unsigned char font[128][16];

static void rect(int x, int y, int w, int h, unsigned color) {
    for (int j = y; j < y + h; j++)
        for (int i = x; i < x + w; i++)
            fb[j * WIDTH + i] = color;
}

static void glyph(int x, int y, unsigned char c, unsigned color) {
    const unsigned char *bits = font[c < 128 ? c : '?'];
    for (int j = 0; j < 16; j++)
        for (int i = 0; i < 8; i++)
            if (bits[j] & (128 >> i))
                fb[(y + j) * WIDTH + x + i] = color;
}

static void text(int x, int y, const char *s, unsigned color, int max) {
    for (int i = 0; i < max && s[i]; i++)
        glyph(x + i * 8, y, s[i], color);
}

#include "terminal.h"

enum App { TERMINAL, FILES, ABOUT, MENU };
static enum App focus;
static int pty, menu_row, selected, total, first;
static struct dirent **entries;
static char path[4096], status[64], preview[4097];
static int viewing, hidden, creating;
static char newname[24];
enum { LIST_Y = 287, ITEM_H = 28, VISIBLE = 11 };

static void wallpaper(void) {
    for (int y = 0; y < HEIGHT; y++) {
        int n = bounded(y - 40, 300);
        rect(0, y, WIDTH, 1, (0x19 + n / 3) * 65536 + (0x4a + n / 3) * 256 + 0x73 + n / 3);
    }
    for (int y = -32; y <= 32; y++)
        for (int x = -32; x <= 32; x++)
            if (x * x + y * y <= 1024)
                fb[(y + 114) * WIDTH + x + 813] = 0xffedbe;
    // Layered ridgelines with snow caps and a shaded face.
    static const int peaks[][3] = {{45, 122, 1}, {205, 73, 2},  {313, 138, 1}, {706, 121, 1}, {932, 91, 2},
                                   {544, 65, 2}, {400, 108, 2}, {850, 158, 1}, {125, 153, 1}};
    for (unsigned j = 0; j < sizeof(peaks) / sizeof(*peaks); j++) {
        int px = peaks[j][0], py = peaks[j][1], slope = peaks[j][2];
        for (int x = 0; x < WIDTH; x++) {
            int dx = x - px, top = py + abs(dx) * slope / 3;
            if (top >= 390)
                continue;
            int edge = py + 22 + abs(dx) / 4 + abs((x % 37) - 18) / 2;
            rect(x, top, 1, 390 - top, dx < 0 ? 0x285377 : 0x356c91);
            if (top < edge)
                rect(x, top, 1, edge - top, dx < 0 ? 0xa4c6dc : 0xe9f4f7);
        }
    }
    for (int x = 0; x < WIDTH; x++) {
        int y = 255 + abs((x + 180) % 550 - 275) / 2;
        rect(x, y, 1, HEIGHT - y, 0x1c4866);
        y = 505 + abs((x + 40) % 900 - 450) / 3;
        rect(x, y, 1, HEIGHT - y, 0x153753);
        y = 656 + abs((x + 200) % 780 - 390) / 5;
        rect(x, y, 1, HEIGHT - y, 0x102944);
    }
    text(24, 723, "Ctrl+L  Launcher     Ctrl+T  Terminal     Ctrl+F  Files", MUTED, 75);
    text(792, 723, system_name, MINT, 16);
    text(928, 723, "/  arm64", MINT, 8);
}

static void folder(int x, int y, unsigned color) {
    rect(x, y, 7, 3, color);
    rect(x, y + 2, 16, 10, color);
    rect(x, y + 3, 16, 1, WHITE);
}

static void panel(void) {
    rect(0, 0, WIDTH, 42, DARK);
    for (int i = 0; i < 3; i++)
        for (int j = 0; j < 3; j++)
            rect(23 + i * 6, 13 + j * 6, 4, 4, MINT);
    text(52, 13, "Applications", focus == MENU ? MINT : WHITE, 12);
    text(190, 13, ">_  Terminal", focus == TERMINAL ? MINT : MUTED, 12);
    folder(342, 15, focus == FILES ? MINT : MUTED);
    text(368, 13, "Files", focus == FILES ? MINT : MUTED, 5);
    text(860, 13, "root @ blood-arm64", WHITE, 18);
}

static void window(int x, int w, unsigned color, int active, const char *label) {
    rect(x + 5, 200, w, 466, 0x0b243c);
    rect(x, 194, w, 466, color);
    rect(x, 194, w, 40, active ? 0x155f70 : INK);
    rect(x, 194, w, 2, active ? MINT : 0x5b7c98);
    text(x + 16, 207, label, WHITE, 28);
}

static int visible(const struct dirent *e) {
    if (!strcmp(e->d_name, ".."))
        return strcmp(path, "/") != 0;
    return strcmp(e->d_name, ".") && (hidden || e->d_name[0] != '.');
}

static void list(const char *dir) {
    if (chdir(dir) || !getcwd(path, sizeof(path))) {
        snprintf(status, sizeof(status), "%s", strerror(errno));
        return;
    }
    for (int i = 0; i < total; i++)
        free(entries[i]);
    free(entries);
    entries = NULL;
    total = scandir(".", &entries, visible, alphasort);
    selected = first = viewing = creating = 0;
    if (total < 0) {
        total = 0;
        snprintf(status, sizeof(status), "%s", strerror(errno));
    } else
        snprintf(status, sizeof(status), "Enter  Open     Backspace  Up");
}

static void open_entry(void) {
    if (selected >= total)
        return;
    const char *name = entries[selected]->d_name;
    struct stat st;
    if (stat(name, &st))
        goto fail;
    if (S_ISDIR(st.st_mode)) {
        list(name);
        return;
    }
    if (!S_ISREG(st.st_mode)) {
        strcpy(status, "Not a regular file");
        return;
    }
    int fd = open(name, O_RDONLY | O_NONBLOCK);
    if (fd < 0)
        goto fail;
    ssize_t n = read(fd, preview, sizeof(preview) - 1);
    close(fd);
    if (n < 0)
        goto fail;
    preview[n] = 0;
    viewing = 1;
    return;
fail:
    snprintf(status, sizeof(status), "%s", strerror(errno));
}

static void draw_files(void) {
    window(714, 286, WHITE, focus == FILES, "Files");
    rect(726, 245, 262, 30, 0xdce9ee);
    text(735, 252, "^", INK, 1);
    size_t len = strlen(path);
    text(755, 252, path + (len > 28 ? len - 28 : 0), INK, 28);
    if (viewing) {
        text(729, 285, entries[selected]->d_name, INK, 31);
        int x = 0, y = 0;
        for (int i = 0; preview[i] && y < 19; i++) {
            unsigned char c = preview[i];
            if (c == '\n') {
                y++;
                x = 0;
                continue;
            }
            glyph(729 + 8 * x, 309 + 16 * y, c < ' ' ? ' ' : c, INK);
            if (++x >= 31) {
                x = 0;
                y++;
            }
        }
        text(729, 630, "Backspace  Return to listing", INK, 31);
        return;
    }
    if (selected < first)
        first = selected;
    if (selected >= first + VISIBLE)
        first = selected - VISIBLE + 1;
    for (int i = first; i < first + VISIBLE && i < total; i++) {
        int y = LIST_Y + (i - first) * ITEM_H;
        if (i == selected)
            rect(726, y, 262, ITEM_H, focus == FILES ? 0xadeade : 0xdce9ee);
        if (entries[i]->d_type == DT_DIR)
            folder(735, y + 8, 0x287fa1);
        else {
            rect(738, y + 7, 11, 14, 0x648594);
            rect(740, y + 11, 7, 1, WHITE);
            rect(740, y + 14, 7, 1, WHITE);
        }
        text(761, y + 6, entries[i]->d_name, INK, 27);
    }
    if (total > VISIBLE)
        rect(991, LIST_Y + first * ITEM_H * VISIBLE / total, 3, ITEM_H * VISIBLE * VISIBLE / total + 1, INK);
    if (creating) {
        text(729, 630, "Folder:", INK, 7);
        text(793, 630, newname, INK, 23);
        rect(793 + 8 * strlen(newname), 644, 7, 2, INK);
    } else
        text(729, 630, status, INK, 32);
}

static void draw(void) {
    // Preserve the wallpaper beneath the drop-down without redrawing the whole screen.
    static uint32_t saved[130][242];
    static int menu_open;
    if (menu_open != (focus == MENU)) {
        menu_open = focus == MENU;
        for (int i = 0; i < 130; i++) {
            uint32_t *line = fb + (42 + i) * WIDTH + 12;
            if (menu_open)
                memcpy(saved[i], line, sizeof(saved[i]));
            else
                memcpy(line, saved[i], sizeof(saved[i]));
        }
    }
    panel();
    window(24, 672, DARK, focus == TERMINAL, ">_  Terminal");
    dirty = ~0u;
    draw_terminal(focus == TERMINAL);
    draw_files();
    if (focus == MENU) {
        const char *items[] = {"Terminal          Ctrl+T", "Files             Ctrl+F", "System information"};
        rect(12, 42, 242, 130, DARK);
        for (int i = 0; i < 3; i++) {
            if (menu_row == i)
                rect(20, 50 + i * 38, 226, 38, 0x155f70);
            text(32, 61 + i * 38, items[i], WHITE, 25);
        }
    } else if (focus == ABOUT) {
        struct utsname os;
        struct sysinfo info;
        uname(&os);
        sysinfo(&info);
        char buf[64];
        rect(236, 294, 468, 144, INK);
        text(262, 316, system_name, MINT, 16);
        text(402, 316, "/     System information", MINT, 26);
        snprintf(buf, sizeof(buf), "%.16s %.20s  %.12s", os.sysname, os.release, os.machine);
        text(262, 350, buf, WHITE, 51);
        snprintf(buf, sizeof(buf), "%lu MiB free     %ld s uptime", info.freeram * info.mem_unit >> 20,
                 info.uptime);
        text(262, 371, buf, WHITE, 51);
        text(262, 405, "Press any key to return", MUTED, 30);
    }
}

static void choose(int app) {
    focus = app;
    if (app == FILES)
        list(".");
    if (app == MENU)
        menu_row = 0;
    draw();
}

static void click(int x, int y) {
    if (y < 42) {
        if (x < 165)
            choose(MENU);
        else if (x < 325)
            choose(TERMINAL);
        else if (x < 425)
            choose(FILES);
        else
            choose(ABOUT);
    } else if (focus == MENU && x >= 20 && x < 246 && y >= 50 && y < 164)
        choose((y - 50) / 38);
    else if (x >= 714 && x < 1000 && y >= 194 && y < 660) {
        focus = FILES;
        creating = 0;
        if (y >= 245 && y < 275)
            list(viewing ? "." : "..");
        else if (!viewing && y >= LIST_Y && y < LIST_Y + ITEM_H * VISIBLE) {
            int target = first + (y - LIST_Y) / ITEM_H;
            if (target < total) {
                selected = target;
                open_entry();
            }
        } else
            list(".");
        draw();
    } else
        choose(TERMINAL);
}

static void folder_key(int c) {
    size_t len = strlen(newname);
    if (c == 27)
        creating = 0;
    else if (c == 127 || c == 8) {
        if (len)
            newname[len - 1] = 0;
    } else if (c == '\n' || c == '\r') {
        creating = 0;
        if (mkdir(newname, 0755))
            snprintf(status, sizeof(status), "%s", strerror(errno));
        else
            list(".");
    } else if (c >= ' ' && c < 127 && c != '/' && len + 1 < sizeof(newname)) {
        newname[len] = c;
        newname[len + 1] = 0;
    }
    draw_files();
}

static void key(char *s, int n) {
    int x, y;
    if (n > 5 && !strncmp(s, "\033[<", 3)) {
        if (s[n - 1] == 'M' && sscanf(s, "\033[<0;%d;%dM", &x, &y) == 2 && x > 0 && x <= WIDTH && y > 0 &&
            y <= HEIGHT)
            click(x - 1, y - 1);
        return;
    }
    int c = (unsigned char)s[0];
    if (c == 20)
        choose(TERMINAL);
    else if (c == 6)
        choose(FILES);
    else if (c == 12)
        choose(MENU);
    else if (focus == TERMINAL)
        write(pty, s, n);
    else if (focus == FILES && creating)
        folder_key(c);
    else if (focus == ABOUT || (c == 27 && n == 1))
        choose(TERMINAL);
    else {
        int delta = (!strcmp(s, "\033[A") || c == 'k') ? -1 : (!strcmp(s, "\033[B") || c == 'j') ? 1 : 0;
        if (focus == MENU) {
            if (c == '\r' || c == '\n')
                choose(menu_row);
            else {
                menu_row = bounded(menu_row + delta, 2);
                draw();
            }
        } else {
            if (c == 127 || c == 8 || !strcmp(s, "\033[D")) {
                if (viewing)
                    viewing = 0;
                else
                    list("..");
            } else if (c == 'h')
                list("/root");
            else if (c == 'r')
                list(".");
            else if (c == '.') {
                hidden = !hidden;
                list(".");
            } else if (c == 'n' && !viewing) {
                creating = 1;
                newname[0] = 0;
            } else if (!viewing && total) {
                if (c == '\r' || c == '\n' || !strcmp(s, "\033[C"))
                    open_entry();
                else
                    selected = bounded(selected + delta, total - 1);
            }
            draw_files();
        }
    }
}

int main(void) {
    system_name = getenv("NAME");
    if (!system_name)
        system_name = "Linux";
    int fd = open("/dev/fb0", O_RDWR | O_CLOEXEC);
    fb = mmap(NULL, WIDTH * HEIGHT * 4, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (fb == MAP_FAILED) {
        perror("framebuffer");
        return 1;
    }
    close(fd);
    fd = open("/usr/local/share/font.bin", O_RDONLY);
    if (read(fd, font, sizeof font) != sizeof font) {
        perror("font");
        return 1;
    }
    close(fd);
    struct winsize size = {.ws_row = ROWS, .ws_col = COLS};
    pid_t pid = forkpty(&pty, NULL, NULL, &size);
    if (pid < 0) {
        perror("forkpty");
        return 1;
    }
    if (!pid) {
        execl("/bin/sh", "sh", "-c",
              "printf '\\033[36m%s\\033[0m\\n' \"$NAME ${VERSION_ID:-}\"; uname -smr; "
              "echo; exec /bin/sh -i",
              NULL);
        _exit(127);
    }
    struct termios saved, raw;
    tcgetattr(0, &saved);
    raw = saved;
    cfmakeraw(&raw);
    tcsetattr(0, TCSANOW, &raw);
    list("/root");
    wallpaper();
    draw();
    dprintf(1, "Blood desktop ready\r\n");
    struct pollfd fds[] = {{0, POLLIN, 0}, {pty, POLLIN, 0}};
    char buf[2048], sequence[64];
    int n = 0;
    for (;;) {
        int ready = poll(fds, 2, n ? 150 : -1);
        if (ready < 0) {
            if (errno == EINTR)
                continue;
            break;
        }
        if (!ready) {
            sequence[n] = 0;
            key(sequence, n);
            n = 0;
        }
        if (fds[1].revents) {
            int count = read(pty, buf, sizeof(buf));
            if (count <= 0)
                break;
            for (int i = 0; i < count; i++)
                terminal_byte(buf[i]);
            if (focus != ABOUT)
                draw_terminal(focus == TERMINAL);
            write(1, buf, count);
        }
        if (fds[0].revents) {
            int count = read(0, buf, sizeof(buf));
            if (count <= 0)
                break;
            for (int i = 0; i < count; i++) {
                sequence[n++] = buf[i];
                if (sequence[0] == 27 && n < 63 &&
                    (n == 1 || (sequence[1] == '[' && (n == 2 || buf[i] < '@'))))
                    continue;
                sequence[n] = 0;
                key(sequence, n);
                n = 0;
            }
        }
    }
    tcsetattr(0, TCSANOW, &saved);
    return 0;
}
