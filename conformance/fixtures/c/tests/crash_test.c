#include "matest.h"
MT_TEST(ok) { MT_EXPECT(1); }
MT_TEST(boom) { int *p = 0; *p = 1; }
