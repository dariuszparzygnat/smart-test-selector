package probe;

import org.junit.jupiter.api.Disabled;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedClass;
import org.junit.jupiter.params.provider.ValueSource;

@ParameterizedClass
@ValueSource(ints = {1, 2})
record MatrixTest(int value) {
    @Test void check() { if (value <= 0) throw new AssertionError(); }
}

@Disabled
@ParameterizedClass
@ValueSource(ints = {1})
record DisabledMatrixTest(int value) {
    @Test void never() { throw new AssertionError(); }
}
