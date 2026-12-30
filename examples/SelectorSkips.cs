using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;

// Read metadata only. Never instantiate attributes, test classes or fixtures.
static class SelectorSkips
{
    static bool Disabled(IEnumerable<CustomAttributeData> attributes)
    {
        foreach (var attribute in attributes)
        {
            var name = attribute.AttributeType.FullName;
            if (name == "Microsoft.VisualStudio.TestTools.UnitTesting.IgnoreAttribute" ||
                name == "NUnit.Framework.IgnoreAttribute" || name == "NUnit.Framework.ExplicitAttribute")
                return true;
            if (name == "Xunit.FactAttribute" || name == "Xunit.TheoryAttribute")
            {
                if (attribute.NamedArguments.Any(a => a.MemberName == "SkipWhen" || a.MemberName == "SkipUnless"))
                    throw new InvalidDataException("Conditional skip");
                if (attribute.NamedArguments.Any(a => a.MemberName == "Skip" && a.TypedValue.Value is string))
                    return true;
            }
            else if (name == "NUnit.Framework.TestCaseAttribute" ||
                     name == "Xunit.InlineDataAttribute" ||
                     name == "Microsoft.VisualStudio.TestTools.UnitTesting.DataRowAttribute")
            {
                if (attribute.NamedArguments.Any(a =>
                    a.MemberName == "Ignore" || a.MemberName == "Explicit" ||
                    a.MemberName == "Skip" || a.MemberName == "IgnoreMessage"))
                    throw new InvalidDataException("Individual skipped data row");
            }
        }
        return false;
    }

    static void Main(string[] args)
    {
        var framework = Path.GetDirectoryName(typeof(object).Assembly.Location);
        var files = Directory.GetFiles(framework, "*.dll")
            .Concat(Directory.GetFiles(Path.GetDirectoryName(args[0]), "*.dll"));
        using var context = new MetadataLoadContext(new PathAssemblyResolver(files));
        var assembly = context.LoadFromAssemblyPath(args[0]);
        foreach (var type in assembly.GetTypes().Where(t => t.IsClass && !t.IsAbstract))
        {
            if (Disabled(type.CustomAttributes))
            {
                Console.WriteLine(type.FullName + ".");
                continue;
            }
            var methods = type.GetMethods(BindingFlags.Public | BindingFlags.NonPublic |
                                          BindingFlags.Instance | BindingFlags.Static);
            foreach (var method in methods)
            {
                if (!Disabled(method.CustomAttributes)) continue;
                if (methods.Count(m => m.Name == method.Name) != 1)
                    throw new InvalidDataException("Overloaded skipped method");
                Console.WriteLine(type.FullName + "." + method.Name);
            }
        }
        Console.WriteLine("complete");
    }
}
