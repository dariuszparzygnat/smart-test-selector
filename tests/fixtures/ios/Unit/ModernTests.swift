import Testing

@Suite struct ModernTests {
    @Test func answer() { #expect(6 * 7 == 42) }
}
