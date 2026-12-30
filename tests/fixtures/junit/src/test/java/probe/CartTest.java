package probe;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class CartTest {
    @ParameterizedTest
    @ValueSource(ints = {1, 2})
    void addItem(int count) {}
}

class CartTestLater {
    @Test
    void deferItem() {}
}
