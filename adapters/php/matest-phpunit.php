<?php
// matest-phpunit — runs a project's own PHPUnit for matest (PHP 5.6+; PHPUnit 5.7 .. 11).
//   php matest-phpunit.php --discover   -> JSON {ok, files, phpunit, config, testsuites}
//   php matest-phpunit.php --batch      -> every file in $MATEST_FILES through one phpunit process, as @@matest frames
// The project's PHPUnit does all the testing; this only selects files (a copy of the project's config whose
// testsuite lists this worker's files) and turns its JUnit log into matest's protocol.

function mt_out($o) { fwrite(STDOUT, "\n@@matest " . json_encode($o) . "\n"); }
function mt_cwd() { return getcwd(); }
function mt_config() {
    $c = getenv('MATEST_PHPUNIT_CONFIG');
    if ($c !== false && $c !== '') return realpath($c) ?: $c;
    foreach (array('phpunit.xml', 'phpunit.xml.dist', 'phpunit.dist.xml') as $n) if (is_file(mt_cwd() . '/' . $n)) return mt_cwd() . '/' . $n;
    return null;
}
function mt_phpunit() {
    $p = getenv('MATEST_PHPUNIT_BIN');
    if ($p !== false && $p !== '') return $p;
    foreach (array('vendor/bin/phpunit', 'vendor/phpunit/phpunit/phpunit', 'phpunit.phar') as $n) if (is_file(mt_cwd() . '/' . $n)) return mt_cwd() . '/' . $n;
    return 'phpunit';
}
function mt_rel($p) { $c = mt_cwd() . '/'; return strpos($p, $c) === 0 ? substr($p, strlen($c)) : $p; }
// files of the selected testsuites, as PHPUnit would collect them (directory + suffix/prefix, file, exclude)
function mt_discover($cfgPath, $only) {
    $dom = new DOMDocument();
    $dom->load($cfgPath);
    $base = dirname($cfgPath);
    $abs = function ($p) use ($base) { $p = trim($p); if ($p === '') return $p; return $p[0] === '/' ? $p : $base . '/' . $p; };
    $files = array(); $names = array();
    foreach ($dom->getElementsByTagName('testsuite') as $ts) {
        $name = $ts->getAttribute('name');
        $names[] = $name;
        if ($only && !in_array($name, $only, true)) continue;
        $exclude = array();
        foreach ($ts->getElementsByTagName('exclude') as $e) { $x = realpath($abs($e->textContent)); if ($x) $exclude[] = $x; }
        foreach ($ts->getElementsByTagName('directory') as $d) {
            $dir = realpath($abs($d->textContent));
            if (!$dir) continue;
            $suffix = $d->hasAttribute('suffix') ? $d->getAttribute('suffix') : 'Test.php';
            $prefix = $d->hasAttribute('prefix') ? $d->getAttribute('prefix') : '';
            $it = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($dir, FilesystemIterator::SKIP_DOTS | FilesystemIterator::FOLLOW_SYMLINKS));
            foreach ($it as $f) {
                $p = $f->getPathname();
                $bn = basename($p);
                if (substr($bn, -strlen($suffix)) !== $suffix || ($prefix !== '' && strpos($bn, $prefix) !== 0)) continue;
                $skip = false;
                foreach ($exclude as $x) if ($p === $x || strpos($p, rtrim($x, '/') . '/') === 0) { $skip = true; break; }
                if (!$skip) $files[realpath($p)] = true;
            }
        }
        foreach ($ts->getElementsByTagName('file') as $f) { $p = realpath($abs($f->textContent)); if ($p) $files[$p] = true; }
    }
    $list = array_keys($files);
    sort($list);
    return array('files' => array_map('mt_rel', $list), 'testsuites' => $names);
}
// a copy of the project's config: same settings and bootstrap, one testsuite with exactly these files
function mt_batch_config($cfgPath, $files, $out) {
    $dom = new DOMDocument();
    $dom->load($cfgPath);
    $root = $dom->documentElement;
    $base = dirname($cfgPath);
    // relative paths in the copy would resolve against its own (scratch) location: make them absolute
    foreach (array('bootstrap', 'cacheResultFile', 'cacheDirectory') as $a) if ($root->hasAttribute($a)) { $v = $root->getAttribute($a); if ($v !== '' && $v[0] !== '/') $root->setAttribute($a, $base . '/' . $v); }
    foreach (array('directory', 'file') as $tag) foreach ($dom->getElementsByTagName($tag) as $n) { $v = trim($n->textContent); if ($v !== '' && $v[0] !== '/' && !($n->parentNode && $n->parentNode->nodeName === 'testsuite')) $n->nodeValue = $base . '/' . $v; }
    $old = $dom->getElementsByTagName('testsuites');
    while ($old->length) { $old->item(0)->parentNode->removeChild($old->item(0)); }
    $tss = $dom->createElement('testsuites');
    $ts = $dom->createElement('testsuite');
    $ts->setAttribute('name', 'matest');
    foreach ($files as $f) $ts->appendChild($dom->createElement('file', htmlspecialchars(realpath($f) ?: $f)));
    $tss->appendChild($ts);
    $root->appendChild($tss);
    $dom->save($out);
}
function mt_cases($xmlPath) {
    $cases = array();
    if (!is_file($xmlPath) || filesize($xmlPath) === 0) return $cases;
    $dom = new DOMDocument();
    if (!@$dom->load($xmlPath)) return $cases;
    foreach ($dom->getElementsByTagName('testcase') as $tc) {
        $file = $tc->getAttribute('file');
        // data-provider cases: the enclosing <testsuite> carries the file (PHPUnit 5.7 JUnit)
        for ($p = $tc->parentNode; $file === '' && $p instanceof DOMElement; $p = $p->parentNode) $file = $p->getAttribute('file');
        $class = $tc->getAttribute('class');
        if ($class === '' && $tc->hasAttribute('classname')) $class = str_replace('.', '\\', $tc->getAttribute('classname'));
        $name = $tc->getAttribute('name');
        $ms = (int) round(1000 * (float) $tc->getAttribute('time'));
        $status = 'passed'; $msg = ''; $loc = '';
        foreach ($tc->childNodes as $ch) {
            if (!($ch instanceof DOMElement)) continue;
            if ($ch->nodeName === 'failure') { $status = 'failed'; $msg = trim($ch->textContent); }
            elseif ($ch->nodeName === 'error') { $status = 'errored'; $msg = trim($ch->textContent); }
            elseif ($ch->nodeName === 'skipped') { $status = 'skipped'; }
            elseif ($ch->nodeName === 'warning' && $status === 'passed') { $status = 'errored'; $msg = trim($ch->textContent); }
        }
        if ($msg !== '' && preg_match('~(/[^\s:]+\.php):(\d+)\s*$~m', $msg, $m)) $loc = basename($m[1]) . ':' . $m[2];
        $cases[] = array('file' => $file, 'name' => ($class !== '' ? $class . '::' : '') . $name, 'status' => $status, 'ms' => $ms, 'message' => substr($msg, 0, 4000), 'location' => $loc);
    }
    return $cases;
}

// TeamCity log (PHPUnit's --log-teamcity): unlike JUnit it also lists tests skipped before they start
// (e.g. in setUpBeforeClass), so its totals are PHPUnit's own
function mt_tc_unescape($s) { return strtr($s, array("|'" => "'", '|n' => "\n", '|r' => "\r", '|[' => '[', '|]' => ']', '||' => '|')); }
function mt_tc_attrs($line) {
    $a = array();
    if (preg_match_all("/(\w+)='((?:[^'|]|\|.)*)'/", $line, $m, PREG_SET_ORDER)) foreach ($m as $x) $a[$x[1]] = mt_tc_unescape($x[2]);
    return $a;
}
function mt_tc_cases($path) {
    $cases = array(); $cur = null; $suiteFile = ''; $suiteClass = '';
    if (!is_file($path)) return null;
    foreach (file($path) as $line) {
        if (!preg_match('/^##teamcity\[(\w+)\s/', $line, $m)) continue;
        $ev = $m[1]; $a = mt_tc_attrs($line);
        if ($ev === 'testSuiteStarted' && isset($a['locationHint']) && preg_match('~^php_qn://(.*?)::\\\\?([^:]+)$~', $a['locationHint'], $h)) { $suiteFile = $h[1]; $suiteClass = $h[2]; continue; }
        if ($ev === 'testStarted') {
            $file = $suiteFile; $class = $suiteClass;
            if (isset($a['locationHint']) && preg_match('~^php_qn://(.*?)::\\\\?([^:]+)::~', $a['locationHint'], $h)) { $file = $h[1]; $class = $h[2]; }
            $cur = array('file' => $file, 'name' => ($class !== '' ? $class . '::' : '') . $a['name'], 'status' => 'passed', 'ms' => 0, 'message' => '', 'location' => '');
        } elseif ($ev === 'testFailed' && $cur) {
            $cur['status'] = (isset($a['type']) && $a['type'] === 'comparisonFailure') || stripos($a['message'], 'Failed asserting') !== false ? 'failed' : 'errored';
            $cur['message'] = trim($a['message'] . "\n" . (isset($a['details']) ? $a['details'] : ''));
            if (preg_match('~(/[^\s:]+\.php):(\d+)~', isset($a['details']) ? $a['details'] : '', $l)) $cur['location'] = basename($l[1]) . ':' . $l[2];
        } elseif ($ev === 'testIgnored') {
            if (!$cur || (isset($a['name']) && $cur['name'] !== '' && substr($cur['name'], -strlen($a['name'])) !== $a['name'])) {
                $file = $suiteFile; $class = $suiteClass;
                if ($file === '' && isset($a['details']) && preg_match('~(/[^\s:]+\.php):~', $a['details'], $l)) $file = $l[1];
                $cases[] = array('file' => $file, 'name' => ($class !== '' ? $class . '::' : '') . $a['name'], 'status' => 'skipped', 'ms' => 0, 'message' => '', 'location' => '');
                $cur = null;
            } else { $cur['status'] = 'skipped'; }
        } elseif ($ev === 'testFinished' && $cur) {
            if (isset($a['duration'])) $cur['ms'] = (int) $a['duration'];
            $cases[] = $cur; $cur = null;
        }
    }
    return $cases;
}
$mode = isset($argv[1]) ? $argv[1] : '';
$cfg = mt_config();
if ($mode === '--discover') {
    if (!$cfg) { echo json_encode(array('ok' => false, 'error' => 'no phpunit.xml / phpunit.xml.dist (or MATEST_PHPUNIT_CONFIG)')) . "\n"; exit(0); }
    $only = getenv('MATEST_PHPUNIT_TESTSUITE') ? explode(',', getenv('MATEST_PHPUNIT_TESTSUITE')) : null;
    $d = mt_discover($cfg, $only);
    echo json_encode(array('ok' => true, 'from' => mt_rel($cfg), 'files' => $d['files'], 'jobs' => 0, 'timeout_ms' => 0, 'collect_coverage' => false, 'unsupported' => array(), 'phpunit' => mt_phpunit(), 'testsuites' => $d['testsuites'])) . "\n";
    exit(0);
}
if ($mode === '--batch') {
    $files = array_values(array_filter(explode("\n", (string) getenv('MATEST_FILES'))));
    $sd = getenv('MATEST_SCRATCH') ?: '.matest';
    @mkdir($sd . '/tmp', 0777, true);
    $tag = substr(sha1(implode("\n", $files) . getmypid()), 0, 10);
    $cfgOut = $sd . '/tmp/phpunit-' . $tag . '.xml';
    $junit = $sd . '/tmp/junit-' . $tag . '.xml';
    $tc = $sd . '/tmp/teamcity-' . $tag . '.txt';
    mt_batch_config($cfg, $files, $cfgOut);
    @unlink($junit); @unlink($tc);
    $extra = trim((string) getenv('MATEST_PHPUNIT_ARGS'));
    $php = getenv('PHP') ?: PHP_BINARY;
    $covDir = getenv('MATEST_COVERAGE_DIR');
    $covArg = ($covDir !== false && $covDir !== '') ? ' --coverage-php ' . escapeshellarg($covDir . '/' . getenv('MATEST_COV_RUN') . '-' . preg_replace('~[^A-Za-z0-9._-]~', '_', $files[0]) . '.cov') : '';
    $cmd = escapeshellarg($php) . ' ' . escapeshellarg(mt_phpunit()) . ' -c ' . escapeshellarg($cfgOut) . $covArg . ' --log-junit ' . escapeshellarg($junit) . ' --log-teamcity ' . escapeshellarg($tc) . ($extra !== '' ? ' ' . $extra : '') . ' 2>&1';
    $t0 = microtime(true);
    $output = array(); $code = 0;
    exec($cmd, $output, $code);
    $ms = (int) round(1000 * (microtime(true) - $t0));
    $byFile = array();
    $cases = mt_tc_cases($tc);
    if ($cases === null || (!$cases && is_file($junit))) $cases = mt_cases($junit);
    foreach ($cases as $c) { $k = realpath($c['file']) ?: $c['file']; $byFile[$k][] = $c; }
    foreach ($files as $f) {
        $k = realpath($f) ?: $f;
        mt_out(array('event' => 'file_begin', 'name' => $f));
        if (isset($byFile[$k])) {
            foreach ($byFile[$k] as $c) mt_out(array('event' => 'test_end', 'name' => $c['name'], 'status' => $c['status'], 'ms' => $c['ms'], 'message' => $c['message'], 'expected' => '', 'actual' => '', 'location' => $c['location']));
        } elseif (!is_file($junit) || $code === 255) {
            mt_out(array('event' => 'suite_error', 'status' => 'errored', 'message' => 'phpunit exited ' . $code . ': ' . substr(implode("\n", array_slice($output, -15)), 0, 2000)));
        }
        mt_out(array('event' => 'summary', 'passed' => 0, 'failed' => 0));
        mt_out(array('event' => 'file_end', 'name' => $f, 'ms' => $ms));
    }
    @unlink($cfgOut); @unlink($junit); @unlink($tc);
    exit(0);
}
if ($mode === '--coverage-report') {
    // merge the workers' CodeCoverage objects (the project's own sebastian/code-coverage) and write the reports PHPUnit would
    $auto = mt_cwd() . '/vendor/autoload.php';
    if (!is_file($auto)) { echo json_encode(array('ok' => false, 'error' => 'no vendor/autoload.php')) . "\n"; exit(1); }
    require $auto;
    $dir = getenv('MATEST_COVERAGE_DIR'); $run = getenv('MATEST_COV_RUN');
    $merged = null; $n = 0;
    $covs = glob($dir . '/' . $run . '-*.cov'); sort($covs);   // named by each batch's first file: merge in file order, as one phpunit process would
    foreach ($covs as $f) {
        $c = include $f; $n++;
        if ($merged === null) $merged = $c; else $merged->merge($c);
        @unlink($f);
    }
    if ($merged === null) { echo json_encode(array('ok' => false, 'error' => 'no coverage data (is a coverage driver loaded: pcov, xdebug or phpdbg?)')) . "\n"; exit(1); }
    // workers' tests arrive interleaved: restore PHPUnit's order (file order ~ class name, stable within a class)
    try {
        $tests = $merged->getTests(); $keys = array_keys($tests);
        $cls = function ($k) { $p = strpos($k, '::'); return $p === false ? $k : substr($k, 0, $p); };
        usort($keys, function ($x, $y) use ($cls) { return strcmp($cls($x), $cls($y)); });   // PHP 8 sort is stable
        $re = array(); foreach ($keys as $k) $re[$k] = $tests[$k];
        $merged->setTests($re);
    } catch (Exception $e) {} catch (Error $e) {}
    $ns = 'SebastianBergmann\\CodeCoverage\\Report\\';
    $outs = array_filter(explode(';', (string) getenv('MATEST_PHPUNIT_COV_OUT')));
    foreach ($outs as $o) {
        $kv = explode('=', $o, 2); $kind = $kv[0]; $path = isset($kv[1]) ? $kv[1] : '';
        if ($path !== '' && $kind !== 'html') @mkdir(dirname($path), 0777, true);
        if ($kind === 'clover') {
            $r = $ns . 'Clover'; $x = new $r();
            $maj = class_exists('PHPUnit\\Runner\\Version') ? (int) call_user_func(array('PHPUnit\\Runner\\Version', 'id')) : 0;
            if ($maj >= 11) $x->process($merged, $path, 'Clover Coverage'); else $x->process($merged, $path);   // PHPUnit 11 names the report
        }
        elseif ($kind === 'php') { $r = $ns . 'PHP'; $x = new $r(); $x->process($merged, $path); }
        elseif ($kind === 'cobertura') { $r = $ns . 'Cobertura'; $x = new $r(); $x->process($merged, $path); }
        elseif ($kind === 'crap4j') { $r = $ns . 'Crap4j'; $x = new $r(); $x->process($merged, $path); }
        elseif ($kind === 'xml') {
            $r = $ns . 'Xml\\Facade'; $ver = class_exists('PHPUnit\\Runner\\Version') ? call_user_func(array('PHPUnit\\Runner\\Version', 'id')) : '';
            $x = new $r($ver); $x->process($merged, $path);
        }
        elseif ($kind === 'html') { $r = $ns . 'Html\\Facade'; $x = new $r(); $x->process($merged, $path); }
        elseif ($kind === 'text') {
            $r = $ns . 'Text';
            if (class_exists('SebastianBergmann\\CodeCoverage\\Report\\Thresholds')) { $t = 'SebastianBergmann\\CodeCoverage\\Report\\Thresholds'; $x = new $r(call_user_func(array($t, 'default')), false, false); }
            else $x = new $r(50, 90, false, false);
            fwrite(STDERR, $x->process($merged, false));
        }
    }
    $pct = null;
    try { $rep = $merged->getReport(); $p = method_exists($rep, 'percentageOfExecutedLines') ? $rep->percentageOfExecutedLines() : null; $pct = $p === null ? $rep->getLineExecutedPercent() : $p->asFloat(); } catch (Exception $e) {} catch (Error $e) {}
    echo json_encode(array('ok' => true, 'thresholds_ok' => true, 'files_merged' => $n, 'lines_pct' => is_numeric($pct) ? round($pct, 2) : null)) . "\n";
    exit(0);
}
fwrite(STDERR, "usage: php matest-phpunit.php --discover | --batch | --coverage-report\n");
exit(80);
