<?php
describe('math', function () {
    test('adds', function () { expect(1 + 1)->toBe(2); });
    test('wrong', function () { expect(1 + 1)->toBe(3); });
    test_each(array(array(1, 2), array(2, 4)), 'double', function ($a, $b) { expect($a * 2)->toBe($b); });
    test_skip('skipped');
    test_todo('later');
    test('notice', function () { $x = array(); echo $x['nope']; });
});
echo "noise without newline";
test('unicode é — ok', function () { expect('é')->toBe('é'); });
test('after output', function () { expect(array(1, 2))->toHaveCount(2); });
