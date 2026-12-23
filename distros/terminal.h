// Display state for the shell PTY. ASCII cells and a small subset of VT100.
enum { ROWS = 24, COLS = 80 };
typedef struct {
    unsigned char ch, ink;
} Cell;
static Cell cells[ROWS][COLS];
static unsigned dirty;
static int row, col, ink;
static const unsigned palette[] = {0xd4e5ef, 0xff807b, 0xa2de9f, 0xffd790,
                                   0x7dbaff, 0xf3a4da, 0x57dbcc, 0xffffff};

static int bounded(int n, int max) { return n < 0 ? 0 : n > max ? max : n; }

static void newline(void) {
    if (++row == ROWS) {
        row--;
        memmove(cells, cells + 1, sizeof(cells) - sizeof(cells[0]));
        memset(cells[row], 0, sizeof(cells[row]));
        dirty = ~0u;
    }
}

static void control(unsigned char c, int *args, int count) {
    int n = args[0] ? args[0] : 1;
    switch (c) {
    case 'm':
        for (int i = 0; i < count; i++) {
            int v = args[i];
            if (v == 0 || v == 39)
                ink = 0;
            if (v >= 30 && v <= 37)
                ink = v - 30;
        }
        break;
    case 'J':
        if (args[0] == 2)
            memset(cells, 0, sizeof(cells));
        else {
            memset(&cells[row][col], 0, (COLS - col) * sizeof(Cell));
            if (row + 1 < ROWS)
                memset(cells[row + 1], 0, (ROWS - row - 1) * sizeof(cells[0]));
        }
        dirty = ~0u;
        break;
    case 'K':
        if (args[0] == 2)
            memset(cells[row], 0, sizeof(cells[row]));
        else
            memset(&cells[row][col], 0, (COLS - col) * sizeof(Cell));
        break;
    case 'H':
    case 'f':
        row = bounded(n - 1, ROWS - 1);
        col = bounded(args[1] - 1, COLS - 1);
        break;
    case 'A':
        row = bounded(row - n, ROWS - 1);
        break;
    case 'B':
        row = bounded(row + n, ROWS - 1);
        break;
    case 'C':
        col = bounded(col + n, COLS - 1);
        break;
    case 'D':
        col = bounded(col - n, COLS - 1);
        break;
    case 'G':
        col = bounded(n - 1, COLS - 1);
        break;
    }
}

static void terminal_byte(unsigned char c) {
    static int escape, args[8], idx;
    dirty |= 1u << row;
    if (c == 27) {
        escape = 1;
        return;
    }
    if (escape == 1) {
        escape = c == '[' ? 2 : 0;
        memset(args, 0, sizeof(args));
        idx = 0;
        return;
    }
    if (escape == 2) {
        if (c >= '0' && c <= '9')
            args[idx] = bounded(args[idx] * 10 + c - '0', 9999);
        else if (c == ';' && idx < 7)
            idx++;
        else if (c >= '@' && c <= '~') {
            control(c, args, idx + 1);
            escape = 0;
        }
    } else if (c == '\r')
        col = 0;
    else if (c == '\n')
        newline();
    else if (c == '\b' && col)
        col--;
    else if (c == '\t')
        col = bounded((col + 8) & ~7, COLS - 1);
    else if (c >= ' ') {
        if (col == COLS) {
            col = 0;
            newline();
        }
        cells[row][col++] = (Cell){c, ink};
    }
    dirty |= 1u << row;
}

static void draw_terminal(int focused) {
    for (int y = 0; y < ROWS; y++) {
        if (!(dirty & (1u << y)))
            continue;
        rect(40, 250 + y * 16, COLS * 8, 16, DARK);
        for (int x = 0; x < COLS; x++) {
            Cell cell = cells[y][x];
            if (cell.ch > ' ')
                glyph(40 + x * 8, 250 + y * 16, cell.ch, palette[cell.ink]);
        }
    }
    if (focused)
        rect(40 + bounded(col, COLS - 1) * 8, 264 + row * 16, 8, 2, MINT);
    dirty = 0;
}
