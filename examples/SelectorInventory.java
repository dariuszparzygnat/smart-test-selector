import java.io.File;
import java.nio.file.Files;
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
    // Platform classpath scanning can silently drop classes with missing
    // dependencies. Resolve the bytecode and member types without running
    // static initializers. A linkage failure invalidates the whole inventory.
    private static void verifyClasses(Path root) throws Exception {
        try (var files = Files.walk(root)) {
            var iterator = files.filter(p -> p.toString().endsWith(".class")).iterator();
            while (iterator.hasNext()) {
                var file = iterator.next();
                if (file.getFileName().toString().equals("module-info.class")) continue;
                var relative = root.relativize(file).toString();
                var name = relative.substring(0, relative.length() - 6).replace(File.separatorChar, '.');
                var type = Class.forName(name, false, SelectorInventory.class.getClassLoader());
                type.getDeclaredMethods();
                type.getDeclaredConstructors();
                type.getDeclaredFields();
            }
        }
    }

    public static void main(String[] args) throws Exception {
        var root = Path.of(args[0]);
        verifyClasses(root);
        var roots = Set.of(root);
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
