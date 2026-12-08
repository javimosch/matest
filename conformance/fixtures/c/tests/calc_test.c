#include "matest.h"
int add(int, int);
MT_TEST(adds) { MT_EXPECT_EQ_INT(add(1, 2), 3); }
MT_TEST(adds_wrong) { MT_EXPECT_EQ_INT(add(1, 2), 4); MT_EXPECT_EQ_STR("a", "a"); }
MT_TEST(fatal_stops) { MT_ASSERT(add(1, 1) == 3); printf("never\n"); }
MT_TEST(noisy) { printf("hello from test"); MT_EXPECT(1); }
