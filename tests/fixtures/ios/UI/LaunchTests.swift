import XCTest

final class LaunchTests: XCTestCase {
    func testReady() {
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.staticTexts["status"].waitForExistence(timeout: 10))
    }
}
