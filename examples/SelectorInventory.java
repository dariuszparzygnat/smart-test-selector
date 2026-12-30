import java.nio.file.Path;
import java.util.Set;
import java.util.TreeSet;
import org.junit.platform.engine.discovery.DiscoverySelectors;
import org.junit.platform.engine.support.descriptor.ClassSource;
import org.junit.platform.launcher.core.LauncherDiscoveryRequestBuilder;
import org.junit.platform.launcher.core.LauncherFactory;

// Run in Java source-file mode. Select whole classes so nested, dynamic and
// parameterized tests do not depend on invocation IDs generated at run time.
class SelectorInventory {
    public static void main(String[] args) {
        var roots = Set.of(Path.of(args[0]));
        var request = LauncherDiscoveryRequestBuilder.request()
            .selectors(DiscoverySelectors.selectClasspathRoots(roots)).build();
        var plan = LauncherFactory.create().discover(request);
        var names = new TreeSet<String>();
        for (var engine : plan.getRoots()) {
            for (var suite : plan.getChildren(engine)) {
                if (!(suite.getSource().orElseThrow() instanceof ClassSource source)) {
                    throw new IllegalStateException("Unsupported test engine");
                }
                names.add(source.getClassName());
            }
        }
        names.forEach(name -> System.out.println("class:" + name));
        System.out.println("count:" + names.size());
    }
}
