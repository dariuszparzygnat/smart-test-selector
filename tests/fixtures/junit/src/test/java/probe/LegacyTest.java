package probe;

public class LegacyTest extends junit.framework.TestCase {
    // JUnit 3 runs this method despite JUnit 4's annotation.
    @org.junit.Ignore public void testOld() {}
}
