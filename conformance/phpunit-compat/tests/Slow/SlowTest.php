<?php
class SlowTest extends PHPUnit_Framework_TestCase
{
    public function testSlowSuiteOnly() { $this->assertSame(2, add(1, 1)); }
}
