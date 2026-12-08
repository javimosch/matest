<?php
class SkipAllTest extends PHPUnit_Framework_TestCase
{
    public static function setUpBeforeClass() { throw new PHPUnit_Framework_SkippedTestError('whole class skipped'); }
    public function testA() { $this->assertTrue(true); }
    public function testB() { $this->assertTrue(true); }
}
