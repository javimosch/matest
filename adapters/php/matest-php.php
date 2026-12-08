<?php
// matest-php — PHP adapter runtime (PROTOCOL Part B). Usage: php matest-php.php <test file>
// Plain PHP test files using describe/it/test/expect (Jest-shaped). Runs on PHP 5.6+.
// NOT implemented: mocks, data providers (use test_each), per-test timeouts (file-level timeout applies).
$MT_FILE = realpath($argv[1]);
// Own JSON encoder: the json extension is a loadable module on some distros and is not visible in a jail.
function mt_json($v) {
    if (is_null($v)) return 'null';
    if (is_bool($v)) return $v ? 'true' : 'false';
    if (is_int($v) || is_float($v)) return is_finite($v) ? (string)$v : 'null';
    if (is_string($v)) {
        $o = '"';
        for ($i = 0, $n = strlen($v); $i < $n; $i++) {
            $c = $v[$i]; $b = ord($c);
            if ($c === '"') $o .= '\\"'; elseif ($c === '\\') $o .= '\\\\'; elseif ($c === "\n") $o .= '\\n'; elseif ($c === "\r") $o .= '\\r'; elseif ($c === "\t") $o .= '\\t';
            elseif ($b < 32) $o .= sprintf('\\u%04x', $b); else $o .= $c;
        }
        return $o . '"';
    }
    if (is_object($v)) $v = (array)$v;
    $list = array_keys($v) === range(0, count($v) - 1) || count($v) === 0;
    $p = array();
    foreach ($v as $k => $x) $p[] = $list ? mt_json($x) : mt_json((string)$k) . ':' . mt_json($x);
    return $list ? '[' . implode(',', $p) . ']' : '{' . implode(',', $p) . '}';
}
function mt_out($o) { fwrite(STDOUT, "\n@@matest " . mt_json($o) . "\n"); }
function mt_show($v) { if (is_string($v)) return $v; return is_scalar($v) || $v === null ? var_export($v, true) : mt_json($v); }

class MtFail extends Exception {
    public $expected; public $actual;
    function __construct($msg, $e, $a) { parent::__construct($msg); $this->expected = $e; $this->actual = $a; }
}
class MtSuite {
    public $name; public $kids = array(); public $before = array(); public $after = array(); public $beforeEach = array(); public $afterEach = array();
    function __construct($n) { $this->name = $n; }
}
$MT_ROOT = new MtSuite('');
$MT_CUR = $MT_ROOT;
function mt_add($name, $fn, $mode) { global $MT_CUR; $MT_CUR->kids[] = array('test' => true, 'name' => $name, 'fn' => $fn, 'mode' => $mode); }
function test($name, $fn) { mt_add($name, $fn, 'run'); }
function it($name, $fn) { mt_add($name, $fn, 'run'); }
function test_skip($name, $fn = null) { mt_add($name, $fn, 'skip'); }
function test_todo($name) { mt_add($name, null, 'todo'); }
function test_each($rows, $name, $fn) {
    foreach ($rows as $i => $r) {
        $a = is_array($r) ? $r : array($r);
        $n = $name . ' #' . $i;
        mt_add($n, function () use ($fn, $a) { return call_user_func_array($fn, $a); }, 'run');
    }
}
function describe($name, $fn) {
    global $MT_CUR;
    $s = new MtSuite($name);
    $MT_CUR->kids[] = $s;
    $prev = $MT_CUR; $MT_CUR = $s;
    call_user_func($fn);
    $MT_CUR = $prev;
}
function beforeAll($f) { global $MT_CUR; $MT_CUR->before[] = $f; }
function afterAll($f) { global $MT_CUR; $MT_CUR->after[] = $f; }
function beforeEach($f) { global $MT_CUR; $MT_CUR->beforeEach[] = $f; }
function afterEach($f) { global $MT_CUR; $MT_CUR->afterEach[] = $f; }

function mt_eq($a, $b) {
    if (is_array($a) && is_array($b)) {
        if (count($a) !== count($b)) return false;
        foreach ($a as $k => $v) { if (!array_key_exists($k, $b) || !mt_eq($v, $b[$k])) return false; }
        return true;
    }
    if (is_object($a) && is_object($b)) return mt_eq((array)$a, (array)$b);
    return $a === $b;
}
class MtExpect {
    private $v; private $neg; public $not;
    function __construct($v, $neg = false) { $this->v = $v; $this->neg = $neg; if (!$neg) $this->not = new MtExpect($v, true); }
    private function chk($pass, $msg, $exp) {
        if ($pass === $this->neg) throw new MtFail(($this->neg ? 'not: ' : '') . $msg, mt_show($exp), mt_show($this->v));
        return $this;
    }
    function toBe($e) { return $this->chk($this->v === $e, 'expected ' . mt_show($this->v) . ' to be ' . mt_show($e), $e); }
    function toEqual($e) { return $this->chk(mt_eq($this->v, $e), 'expected ' . mt_show($this->v) . ' to equal ' . mt_show($e), $e); }
    function toBeTruthy() { return $this->chk((bool)$this->v, 'expected ' . mt_show($this->v) . ' to be truthy', 'truthy'); }
    function toBeFalsy() { return $this->chk(!$this->v, 'expected ' . mt_show($this->v) . ' to be falsy', 'falsy'); }
    function toBeNull() { return $this->chk($this->v === null, 'expected ' . mt_show($this->v) . ' to be null', null); }
    function toBeGreaterThan($e) { return $this->chk($this->v > $e, 'expected ' . mt_show($this->v) . ' > ' . mt_show($e), '> ' . mt_show($e)); }
    function toBeLessThan($e) { return $this->chk($this->v < $e, 'expected ' . mt_show($this->v) . ' < ' . mt_show($e), '< ' . mt_show($e)); }
    function toBeCloseTo($e, $d = 2) { return $this->chk(abs($this->v - $e) < pow(10, -$d) / 2, 'expected ' . mt_show($this->v) . ' close to ' . mt_show($e), $e); }
    function toContain($e) {
        $ok = is_string($this->v) ? strpos($this->v, (string)$e) !== false : (is_array($this->v) && in_array($e, $this->v, true));
        return $this->chk($ok, 'expected ' . mt_show($this->v) . ' to contain ' . mt_show($e), $e);
    }
    function toHaveCount($n) { return $this->chk(is_array($this->v) && count($this->v) === $n, 'expected count ' . (is_array($this->v) ? count($this->v) : 'n/a') . ' to be ' . $n, $n); }
    function toHaveKey($k) { return $this->chk(is_array($this->v) && array_key_exists($k, $this->v), 'expected array to have key ' . mt_show($k), $k); }
    function toMatch($re) { return $this->chk(preg_match($re, (string)$this->v) === 1, 'expected ' . mt_show($this->v) . ' to match ' . $re, $re); }
    function toBeInstanceOf($c) { return $this->chk($this->v instanceof $c, 'expected instance of ' . $c, $c); }
    function toThrow($msg = null) {
        $thrown = null;
        try { call_user_func($this->v); } catch (Exception $x) { $thrown = $x; }
        $ok = $thrown !== null && ($msg === null || strpos($thrown->getMessage(), $msg) !== false);
        return $this->chk($ok, $thrown ? 'thrown ' . mt_show($thrown->getMessage()) . ' did not match ' . mt_show($msg) : 'expected function to throw', $msg === null ? 'a throw' : $msg);
    }
}
function expect($v) { return new MtExpect($v); }

set_error_handler(function ($no, $str, $file, $line) { throw new ErrorException($str, 0, $no, $file, $line); });
function mt_loc($e) {
    global $MT_FILE;
    if (realpath($e->getFile()) === $MT_FILE) return basename($e->getFile()) . ':' . $e->getLine();
    foreach ($e->getTrace() as $fr) { if (isset($fr['file']) && realpath($fr['file']) === $MT_FILE) return basename($fr['file']) . ':' . $fr['line']; }
    return basename($e->getFile()) . ':' . $e->getLine();
}
function mt_call($f) { return call_user_func($f); }
function mt_run($s, $path, $bef, $aft) {
    foreach ($s->before as $h) mt_call($h);
    foreach ($s->kids as $k) {
        if ($k instanceof MtSuite) {
            mt_run($k, array_merge($path, array($k->name)), array_merge($bef, $k->beforeEach), array_merge($k->afterEach, $aft));
            continue;
        }
        $parts = array(); foreach (array_merge($path, array($k['name'])) as $p) { if ($p !== '') $parts[] = $p; }
        $name = implode(' > ', $parts);
        if ($k['mode'] === 'skip' || $k['mode'] === 'todo') { mt_out(array('event' => 'test_end', 'name' => $name, 'status' => $k['mode'] === 'todo' ? 'todo' : 'skipped', 'ms' => 0)); continue; }
        $t0 = microtime(true);
        try {
            foreach ($bef as $h) mt_call($h);
            mt_call($k['fn']);
            foreach ($aft as $h) mt_call($h);
            mt_out(array('event' => 'test_end', 'name' => $name, 'status' => 'passed', 'ms' => (int)((microtime(true) - $t0) * 1000)));
        } catch (Exception $e) {
            $fail = $e instanceof MtFail;
            mt_out(array('event' => 'test_end', 'name' => $name, 'status' => $fail ? 'failed' : 'errored', 'ms' => (int)((microtime(true) - $t0) * 1000),
                'message' => $e->getMessage(), 'expected' => $fail ? $e->expected : '', 'actual' => $fail ? $e->actual : '',
                'location' => mt_loc($e)));
        }
    }
    foreach ($s->after as $h) mt_call($h);
}
try {
    require $MT_FILE;
} catch (Exception $e) {
    mt_out(array('event' => 'suite_error', 'status' => 'errored', 'message' => 'load failed: ' . $e->getMessage()));
    mt_out(array('event' => 'summary', 'passed' => 0, 'failed' => 0));
    exit(0);
}
mt_run($MT_ROOT, array(), $MT_ROOT->beforeEach, $MT_ROOT->afterEach);
mt_out(array('event' => 'summary', 'passed' => 0, 'failed' => 0));
exit(0);
