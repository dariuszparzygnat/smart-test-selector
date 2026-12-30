package probe;

import org.junit.Test;
import org.junit.runner.RunWith;
import org.junit.runners.Parameterized;

@RunWith(Parameterized.class)
public class VintageTest {
    @Parameterized.Parameters
    public static Object[] data() { return new Object[] {1, 2, 3}; }

    @Parameterized.Parameter
    public int value;

    @Test public void runs() {}
    @org.junit.Ignore @Test public void skipped() {}
}
