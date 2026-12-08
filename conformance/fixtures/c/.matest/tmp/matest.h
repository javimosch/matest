/* matest.h — C test API for matest (PROTOCOL Part B). Include in ONE test .c file;
 * it provides main(). Link the code under test via the suite's "srcs".
 *
 *   #include "matest.h"
 *   MT_TEST(adds) { MT_EXPECT_EQ_INT(1 + 1, 2); }
 *
 * EXPECT_* record a failure and continue; ASSERT_* record and stop the test.
 */
#ifndef MATEST_H
#define MATEST_H
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <setjmp.h>

typedef void (*mt_fn)(void);
typedef struct { const char *name; mt_fn fn; const char *file; int line; } mt_case;
static mt_case mt_cases[4096];
static int mt_ncases;
static int mt_cur_failed;
static char mt_fmsg[512], mt_fexp[256], mt_fact[256], mt_floc[160];
static jmp_buf mt_jb;

static void mt_register(const char *name, mt_fn fn, const char *file, int line) {
    if (mt_ncases < 4096) { mt_cases[mt_ncases].name = name; mt_cases[mt_ncases].fn = fn; mt_cases[mt_ncases].file = file; mt_cases[mt_ncases].line = line; mt_ncases++; }
}
#define MT_TEST(name) \
    static void name(void); \
    static void __attribute__((constructor)) mt_reg_##name(void) { mt_register(#name, name, __FILE__, __LINE__); } \
    static void name(void)

static void mt_json(const char *s) {
    putchar('"');
    for (; *s; s++) {
        unsigned char c = (unsigned char)*s;
        if (c == '"' || c == '\\') { putchar('\\'); putchar(c); }
        else if (c == '\n') fputs("\\n", stdout);
        else if (c < 32) printf("\\u%04x", c);
        else putchar(c);
    }
    putchar('"');
}
static void mt_fail(const char *file, int line, const char *msg, const char *exp, const char *act, int fatal) {
    if (!mt_cur_failed) {
        mt_cur_failed = 1;
        snprintf(mt_fmsg, sizeof mt_fmsg, "%s", msg);
        snprintf(mt_fexp, sizeof mt_fexp, "%s", exp);
        snprintf(mt_fact, sizeof mt_fact, "%s", act);
        snprintf(mt_floc, sizeof mt_floc, "%s:%d", file, line);
    }
    if (fatal) longjmp(mt_jb, 1);
}
static void mt_event(const char *name, const char *status) {
    printf("\n@@matest {\"event\":\"test_end\",\"name\":"); mt_json(name);
    printf(",\"status\":\"%s\"", status);
    if (strcmp(status, "failed") == 0) {
        printf(",\"message\":"); mt_json(mt_fmsg);
        printf(",\"expected\":"); mt_json(mt_fexp);
        printf(",\"actual\":"); mt_json(mt_fact);
        printf(",\"location\":"); mt_json(mt_floc);
    }
    printf("}\n"); fflush(stdout);
}

#define MT_EXPECT(c) do { if (!(c)) mt_fail(__FILE__, __LINE__, "expectation failed: " #c, "true", "false", 0); } while (0)
#define MT_ASSERT(c) do { if (!(c)) mt_fail(__FILE__, __LINE__, "assertion failed: " #c, "true", "false", 1); } while (0)
#define MT__EQI(a, b, fatal) do { long long _a = (long long)(a), _b = (long long)(b); if (_a != _b) { char _e[64], _g[64]; snprintf(_e, 64, "%lld", _b); snprintf(_g, 64, "%lld", _a); mt_fail(__FILE__, __LINE__, "expected " #a " == " #b, _e, _g, fatal); } } while (0)
#define MT_EXPECT_EQ_INT(a, b) MT__EQI(a, b, 0)
#define MT_ASSERT_EQ_INT(a, b) MT__EQI(a, b, 1)
#define MT__EQS(a, b, fatal) do { const char *_a = (a), *_b = (b); if (strcmp(_a, _b) != 0) mt_fail(__FILE__, __LINE__, "expected " #a " == " #b, _b, _a, fatal); } while (0)
#define MT_EXPECT_EQ_STR(a, b) MT__EQS(a, b, 0)
#define MT_ASSERT_EQ_STR(a, b) MT__EQS(a, b, 1)

int main(void) {
    int passed = 0, failed = 0;
    for (int i = 0; i < mt_ncases; i++) {
        mt_cur_failed = 0;
        if (setjmp(mt_jb) == 0) mt_cases[i].fn();
        mt_event(mt_cases[i].name, mt_cur_failed ? "failed" : "passed");
        if (mt_cur_failed) failed++; else passed++;
    }
    printf("\n@@matest {\"event\":\"summary\",\"passed\":%d,\"failed\":%d}\n", passed, failed);
    return 0;
}
#endif
