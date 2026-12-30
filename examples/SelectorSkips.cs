using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;

// Read metadata only. Never instantiate attributes, test classes or fixtures.
static class SelectorSkips
{
    static bool IsA(Type type, string name)
    {
        for (; type != null; type = type.BaseType)
            if (type.FullName == name) return true;
        return false;
    }

    static bool Disabled(IEnumerable<CustomAttributeData> attributes)
    {
        foreach (var attribute in attributes)
        {
            var type = attribute.AttributeType;
            var name = type.FullName;
            if (IsA(type, "Microsoft.VisualStudio.TestTools.UnitTesting.IgnoreAttribute") ||
                IsA(type, "NUnit.Framework.IgnoreAttribute") || IsA(type, "NUnit.Framework.ExplicitAttribute"))
                return true;
            if (IsA(type, "NUnit.Framework.PlatformAttribute") || IsA(type, "NUnit.Framework.CultureAttribute") ||
                IsA(type, "Microsoft.VisualStudio.TestTools.UnitTesting.ConditionAttribute") ||
                (name.StartsWith("Microsoft.VisualStudio.TestTools.UnitTesting.") && name.EndsWith("ConditionAttribute")))
                throw new InvalidDataException("Conditional test");
            if (IsA(type, "NUnit.Framework.TestFixtureAttribute") && attribute.NamedArguments.Any(a =>
                (a.MemberName == "Explicit" && Equals(a.TypedValue.Value, true)) ||
                ((a.MemberName == "Ignore" || a.MemberName == "IgnoreReason") &&
                 a.TypedValue.Value is string reason && reason.Length > 0)))
            {
                if (attributes.Count(a => IsA(a.AttributeType, "NUnit.Framework.TestFixtureAttribute") ||
                    IsA(a.AttributeType, "NUnit.Framework.TestFixtureSourceAttribute")) != 1)
                    throw new InvalidDataException("Individual skipped fixture");
                return true;
            }
            if (IsA(type, "Xunit.FactAttribute") || IsA(type, "Xunit.TheoryAttribute"))
            {
                if (attribute.NamedArguments.Any(a => a.MemberName == "SkipWhen" || a.MemberName == "SkipUnless" ||
                    a.MemberName == "SkipExceptions"))
                    throw new InvalidDataException("Conditional skip");
                if (attribute.NamedArguments.Any(a => (a.MemberName == "Skip" && a.TypedValue.Value is string) ||
                    (a.MemberName == "Explicit" && Equals(a.TypedValue.Value, true))))
                    return true;
                // A custom constructor may set Skip dynamically. Do not
                // instantiate it or count a potentially disabled test.
                if (name != "Xunit.FactAttribute" && name != "Xunit.TheoryAttribute")
                    throw new InvalidDataException("Custom fact");
            }
            // A method can supply both active and skipped data rows. The
            // listed names alone cannot prove which row an attribute owns.
            else if (attribute.NamedArguments.Any(a =>
                a.MemberName == "Ignore" || a.MemberName == "Explicit" ||
                a.MemberName == "Skip" || a.MemberName == "IgnoreMessage" ||
                a.MemberName == "IgnoreReason" || a.MemberName == "IncludePlatform" ||
                a.MemberName == "ExcludePlatform"))
                throw new InvalidDataException("Individual skipped data row");
        }
        return false;
    }

    static void Main(string[] args)
    {
        var framework = Path.GetDirectoryName(typeof(object).Assembly.Location);
        var files = Directory.GetFiles(framework, "*.dll")
            .Concat(args.Skip(1).SelectMany(path => Directory.GetFiles(path, "*.dll")))
            .Concat(Directory.GetFiles(Path.GetDirectoryName(args[0]), "*.dll"));
        using var context = new MetadataLoadContext(new PathAssemblyResolver(files));
        var assembly = context.LoadFromAssemblyPath(args[0]);
        foreach (var type in assembly.GetTypes().Where(t => t.IsClass && (!t.IsAbstract || t.IsSealed)))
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
