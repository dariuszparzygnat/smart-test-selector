import Probe
import Testing
import XCTest

final class Classic: XCTestCase {
    func testAnswer() { XCTAssertEqual(Probe.value, 42) }
}

@Suite struct Modern {
    @Test func answer() { #expect(value == 42) }
    @Test(arguments: [41, 42]) func parameter(_ input: Int) { #expect(input <= value) }
}
