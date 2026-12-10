#!/usr/bin/env python3
"""Generate a PHPUnit (10+) project-shaped corpus: src/ classes + tests/ with setUp, data providers,
exceptions, temp-file fixtures and some CPU work per test. usage: gen-php.py OUTDIR [files=200]"""
import os, sys
out = sys.argv[1]; n = int(sys.argv[2]) if len(sys.argv) > 2 else 200
ver = sys.argv[3] if len(sys.argv) > 3 else '10.5'   # PHPUnit constraint: 9.6, 10.5, 11.5 (annotations work on all three)
major = int(ver.split('.')[0])
os.makedirs(out + '/src', exist_ok=True); os.makedirs(out + '/tests', exist_ok=True)
pt = ',"brianium/paratest":"^7"' if major >= 10 else ''
open(out + '/composer.json', 'w').write('{"require-dev":{"phpunit/phpunit":"^%s"' % ver + pt + '},"autoload":{"psr-4":{"App\\\\":"src/"}}}\n')
open(out + '/phpunit.xml', 'w').write('''<?xml version="1.0" encoding="UTF-8"?>
<phpunit bootstrap="vendor/autoload.php" cacheResult="false">
  <testsuites><testsuite name="unit"><directory>tests</directory></testsuite></testsuites>
  %s
</phpunit>
''' % ('<source><include><directory>src</directory></include></source>' if major >= 10 else '<coverage processUncoveredFiles="true"><include><directory suffix=".php">src</directory></include></coverage>'))
for i in range(n):
    open(f'{out}/src/Service{i}.php', 'w').write(f'''<?php
namespace App;
final class Service{i}
{{
    private array $items = [];
    public function add(string $k, int $v): void {{ if ($v < 0) throw new \\InvalidArgumentException("negative"); $this->items[$k] = $v; }}
    public function total(): int {{ return array_sum($this->items); }}
    public function digest(int $rounds): string {{ $h = 'seed{i}'; for ($r = 0; $r < $rounds; $r++) $h = hash('sha256', $h . $r); return $h; }}
    public function sortDesc(array $xs): array {{ rsort($xs); return $xs; }}
    public function neverCalled(int $x): int {{ if ($x > 0) {{ return $x * 2; }} return -$x; }}
}}
''')
    open(f'{out}/tests/Service{i}Test.php', 'w').write(f'''<?php
use App\\Service{i};
use PHPUnit\\Framework\\TestCase;
final class Service{i}Test extends TestCase
{{
    private Service{i} $s;
    private string $tmp;
    protected function setUp(): void {{ $this->s = new Service{i}(); $this->tmp = tempnam(sys_get_temp_dir(), 'mt'); }}
    protected function tearDown(): void {{ @unlink($this->tmp); }}
    public function testTotal(): void {{ $this->s->add('a', 2); $this->s->add('b', 3); $this->assertSame(5, $this->s->total()); }}
    public function testRejectsNegative(): void {{ $this->expectException(\\InvalidArgumentException::class); $this->s->add('x', -1); }}
    public function testDigestIsStable(): void {{ $this->assertSame($this->s->digest(4000), (new Service{i}())->digest(4000)); }}
    public function testFixtureRoundTrip(): void {{ file_put_contents($this->tmp, json_encode(['n' => {i}])); $this->assertSame({i}, json_decode(file_get_contents($this->tmp), true)['n']); }}
    public static function lists(): array {{ return ['empty' => [[], []], 'one' => [[1], [1]], 'many' => [[3, 1, 2], [3, 2, 1]], 'dupes' => [[2, 2, 1], [2, 2, 1]], 'neg' => [[-1, 5, 0], [5, 0, -1]]]; }}
    /** @dataProvider lists */
    public function testSortDesc(array $in, array $want): void {{ $this->assertSame($want, $this->s->sortDesc($in)); }}
}}
''')
open(out + '/src/Orphan.php', 'w').write('<?php\nnamespace App;\nfinal class Orphan { public function f(int $x): int { return $x + 1; } }\n')
print(f'{n} files, {n * 9} tests in {out}')
