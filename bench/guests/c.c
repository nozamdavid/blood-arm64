// Compiler-generated kernels, built with clang -O2 for aarch64.
// Each takes (iterations, data) and returns a checksum. data has 128 KiB of
// deterministic input that a kernel may overwrite.
#include <stdint.h>

// Sieve of Eratosthenes: byte stores, byte loads and data-dependent branches.
uint64_t bench_sieve(uint64_t n, uint8_t *data) {
    uint64_t total = 0;
    enum { N = 65536 };
    for (uint64_t r = 0; r < n; r++) {
        for (int i = 0; i < N; i++) data[i] = 1;
        for (int i = 2; i * i < N; i++)
            if (data[i])
                for (int j = i * i; j < N; j += i) data[j] = 0;
        for (int i = 2; i < N; i++) total += data[i];
    }
    return total;
}

// Insertion sort: compare-and-shift with unpredictable exits.
uint64_t bench_sort(uint64_t n, uint8_t *data) {
    uint32_t *a = (uint32_t *)data;
    uint64_t acc = 0;
    for (uint64_t r = 0; r < n; r++) {
        uint32_t x = (uint32_t)r * 2654435761u + 1;
        for (int i = 0; i < 512; i++) {
            x ^= x << 13, x ^= x >> 17, x ^= x << 5;
            a[i] = x;
        }
        for (int i = 1; i < 512; i++) {
            uint32_t v = a[i];
            int j = i;
            while (j > 0 && a[j - 1] > v) a[j] = a[j - 1], j--;
            a[j] = v;
        }
        acc = acc * 31 + a[256];
    }
    return acc;
}

// Recursive Fibonacci: calls, returns and stack frames.
__attribute__((noinline)) static uint64_t fib(uint64_t k) {
    volatile uint64_t keep = k;
    return keep < 2 ? keep : fib(keep - 1) + fib(keep - 2);
}
uint64_t bench_calls(uint64_t n, uint8_t *data) {
    uint64_t acc = 0;
    for (uint64_t r = 0; r < n; r++) acc += fib(18);
    return acc + data[0];
}

// SHA-256 compression: 32-bit rotates and logic with a message schedule.
static inline uint32_t ror(uint32_t x, int s) { return x >> s | x << (32 - s); }
uint64_t bench_sha(uint64_t n, uint8_t *data) {
    static const uint32_t k[8] = {0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5,
                                  0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5};
    uint32_t h[8] = {0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                     0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19};
    for (uint64_t r = 0; r < n; r++) {
        for (uint64_t block = 0; block < 64; block++) {
            const uint32_t *in = (const uint32_t *)(data + block * 64);
            uint32_t w[64];
            for (int i = 0; i < 16; i++) w[i] = __builtin_bswap32(in[i]);
            for (int i = 16; i < 64; i++) {
                uint32_t s0 = ror(w[i - 15], 7) ^ ror(w[i - 15], 18) ^ (w[i - 15] >> 3);
                uint32_t s1 = ror(w[i - 2], 17) ^ ror(w[i - 2], 19) ^ (w[i - 2] >> 10);
                w[i] = w[i - 16] + s0 + w[i - 7] + s1;
            }
            uint32_t a = h[0], b = h[1], c = h[2], d = h[3];
            uint32_t e = h[4], f = h[5], g = h[6], z = h[7];
            for (int i = 0; i < 64; i++) {
                uint32_t t1 = z + (ror(e, 6) ^ ror(e, 11) ^ ror(e, 25)) +
                              ((e & f) ^ (~e & g)) + k[i & 7] + w[i];
                uint32_t t2 = (ror(a, 2) ^ ror(a, 13) ^ ror(a, 22)) +
                              ((a & b) ^ (a & c) ^ (b & c));
                z = g, g = f, f = e, e = d + t1, d = c, c = b, b = a, a = t1 + t2;
            }
            h[0] += a, h[1] += b, h[2] += c, h[3] += d;
            h[4] += e, h[5] += f, h[6] += g, h[7] += z;
        }
    }
    return (uint64_t)h[0] << 32 | h[7];
}

// Double-precision matrix multiply: scalar FP loads and arithmetic.
uint64_t bench_fp(uint64_t n, uint8_t *data) {
    enum { N = 32 };
    double *a = (double *)data, *b = a + N * N, *c = b + N * N;
    for (int i = 0; i < N * N; i++) a[i] = (i % 17) * 0.25, b[i] = (i % 13) * 0.5;
    double trace = 0;
    for (uint64_t r = 0; r < n; r++) {
        for (int i = 0; i < N; i++)
            for (int j = 0; j < N; j++) {
                double s = 0;
                for (int k = 0; k < N; k++) s += a[i * N + k] * b[k * N + j];
                c[i * N + j] = s;
            }
        for (int i = 0; i < N; i++) trace += c[i * N + i];
    }
    return (uint64_t)trace;
}
