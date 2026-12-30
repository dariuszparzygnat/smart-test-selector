package probe;

import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import org.junit.jupiter.api.Disabled;
import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

@Disabled
class DisabledClassTest {
    @Test void disabledAtClass() {}
}

@Retention(RetentionPolicy.RUNTIME)
@Disabled
@interface Offline {}

class DisabledMethodsTest {
    @Disabled @Test void disabledAtMethod() {}
    @Offline @Test void disabledByComposition() {}

    @Disabled @ParameterizedTest
    @ValueSource(ints = {1, 2})
    void disabledTemplate(int value) {}

    @Disabled @Nested
    class DisabledSuite {
        @Test void disabledByParent() {}
    }
}

@org.junit.Ignore
public class DisabledOnlyTest {
    @org.junit.Test public void off() {}
}
