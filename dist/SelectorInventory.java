import java.io.File;
import java.lang.annotation.Annotation;
import java.lang.reflect.AnnotatedElement;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Set;
import java.util.TreeSet;
import junit.framework.TestCase;
import org.junit.Ignore;
import org.junit.runner.RunWith;
import org.junit.jupiter.api.Disabled;
import org.junit.jupiter.api.TestFactory;
import org.junit.jupiter.api.TestTemplate;
import org.junit.platform.commons.support.AnnotationSupport;
import org.junit.platform.engine.discovery.DiscoverySelectors;
import org.junit.platform.engine.support.descriptor.ClassSource;
import org.junit.platform.engine.support.descriptor.MethodSource;
import org.junit.platform.launcher.TestIdentifier;
import org.junit.platform.launcher.TestPlan;
import org.junit.platform.launcher.core.LauncherDiscoveryRequestBuilder;
import org.junit.platform.launcher.core.LauncherFactory;

// Run in Java source-file mode. Select whole classes so nested, dynamic and
// parameterized tests do not depend on invocation IDs generated at run time.
class SelectorInventory {
    // Keep source-file discovery compatible with Jupiter versions before
    // 5.13, which do not ship the class template annotation.
    private static boolean classTemplate(AnnotatedElement element) {
        try {
            var template = Class.forName("org.junit.jupiter.api.ClassTemplate", false,
                SelectorInventory.class.getClassLoader()).asSubclass(Annotation.class);
            return AnnotationSupport.isAnnotated(element, template);
        } catch (ClassNotFoundException unavailable) {
            return false;
        }
    }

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

    // Discovery retains disabled nodes. Walk through nested suites so a
    // disabled parent also excludes its descendants, without running tests.
    private static boolean runnable(TestPlan plan, TestIdentifier node, boolean jupiter) {
        var source = node.getSource().orElse(null);
        var children = plan.getChildren(node);
        // Vintage's Parameterized runner groups methods by input. The group
        // itself has no source, but its method children carry the annotations.
        if (!jupiter && source == null && !node.isTest() && !children.isEmpty())
            return children.stream().anyMatch(child -> runnable(plan, child, false));
        AnnotatedElement element;
        if (source instanceof ClassSource type) {
            element = type.getJavaClass();
        } else if (source instanceof MethodSource method) {
            element = method.getJavaMethod();
        } else {
            throw new IllegalStateException("Unknown test source");
        }
        if (jupiter) {
            if (AnnotationSupport.isAnnotated(element, Disabled.class)) return false;
        } else if (element.isAnnotationPresent(Ignore.class)) {
            // The default JUnit 3 runner invokes test* methods regardless of
            // JUnit 4 method annotations. Class-level @Ignore still applies.
            if (!(source instanceof MethodSource method) ||
                !TestCase.class.isAssignableFrom(method.getJavaClass()) ||
                method.getJavaClass().isAnnotationPresent(RunWith.class)) return false;
        }
        if (node.isTest()) return true;

        if (!children.isEmpty())
            return children.stream().anyMatch(child -> runnable(plan, child, jupiter));
        // Templates (including parameterized tests) and factories register
        // their children at execution time. The disabled check still applies.
        if (jupiter && source instanceof ClassSource && classTemplate(element)) return true;
        if (jupiter && source instanceof MethodSource &&
            (AnnotationSupport.isAnnotated(element, TestTemplate.class) ||
             AnnotationSupport.isAnnotated(element, TestFactory.class))) return true;
        throw new IllegalStateException("Unknown test container");
    }

    public static void main(String[] args) throws Exception {
        var root = Path.of(args[0]);
        verifyClasses(root);
        var roots = Set.of(root);
        var request = LauncherDiscoveryRequestBuilder.request()
            .selectors(DiscoverySelectors.selectClasspathRoots(roots)).build();
        var plan = LauncherFactory.create().discover(request);
        // A disabled condition can be explicitly turned off by the project.
        if (plan.getConfigurationParameters().get("junit.jupiter.conditions.deactivate").isPresent())
            throw new IllegalStateException("Overridden execution conditions");
        var names = new TreeSet<String>();
        for (var engine : plan.getRoots()) {
            for (var suite : plan.getChildren(engine)) {
                var id = engine.getUniqueIdObject().getEngineId().orElseThrow();
                boolean jupiter = id.equals("junit-jupiter");
                if ((!jupiter && !id.equals("junit-vintage")) ||
                    !(suite.getSource().orElseThrow() instanceof ClassSource source)) {
                    throw new IllegalStateException("Unsupported test engine");
                }
                if (runnable(plan, suite, jupiter)) names.add(source.getClassName());
            }
        }
        names.forEach(name -> System.out.println("class:" + name));
        System.out.println("count:" + names.size());
    }
}
