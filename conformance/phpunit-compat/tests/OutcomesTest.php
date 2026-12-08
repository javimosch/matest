<?php
class OutcomesTest extends PHPUnit_Framework_TestCase
{
    public function testPasses() { $this->assertSame(3, add(1, 2)); $this->assertTrue(FIXTURE_BOOTSTRAPPED); }
    public function testFailsOnPurpose() { $this->assertSame(4, add(1, 2)); }
    public function testErrorsOnPurpose() { throw new RuntimeException('boom'); }
    public function testSkipped() { $this->markTestSkipped('not today'); }
    public function testIncomplete() { $this->markTestIncomplete('later'); }
    public function testRisky() { }
    /** @expectedException InvalidArgumentException */
    public function testExpectedException() { throw new InvalidArgumentException('x'); }
    public function testProducer() { $this->assertTrue(true); return 5; }
    /** @depends testProducer */
    public function testConsumer($v) { $this->assertSame(5, $v); }
    /** @dataProvider sums */
    public function testSums($a, $b, $c) { $this->assertSame($c, add($a, $b)); }
    public function sums() { return array('one' => array(1, 1, 2), 'bad' => array(2, 2, 5), array(3, 3, 6)); }
}
