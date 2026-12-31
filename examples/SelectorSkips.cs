using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Reflection.Metadata;
using System.Reflection.Metadata.Ecma335;
using System.Reflection.PortableExecutable;
#if MAP_SOURCES
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
#endif

// Read metadata only. Never instantiate attributes, test classes or fixtures.
static class SelectorSkips
{
    static bool IsA(Type type, string name)
    {
        for (; type != null; type = type.BaseType)
            if (type.FullName == name) return true;
        return false;
    }

    static bool TUnitSkip(CustomAttributeData attribute)
    {
        // A UID filter would opt an explicit test into an otherwise normal run.
        const string skip = "TUnit.Core.SkipAttribute";
        const string manual = "TUnit.Core.ExplicitAttribute";
        var type = attribute.AttributeType;
        if (!IsA(type, skip) && !IsA(type, manual)) return false;
        // Derived attributes and named options can make the condition dynamic.
        if ((type.FullName != skip && type.FullName != manual) || attribute.NamedArguments.Count != 0)
            throw new InvalidDataException("Conditional TUnit skip");
        return true;
    }

    static bool Fact(CustomAttributeData attribute) =>
        IsA(attribute.AttributeType, "Xunit.FactAttribute");

    static bool Fixture(CustomAttributeData attribute) =>
        IsA(attribute.AttributeType, "NUnit.Framework.TestFixtureAttribute") ||
        IsA(attribute.AttributeType, "NUnit.Framework.TestFixtureSourceAttribute");

    static bool Disabled(IEnumerable<CustomAttributeData> attributes, Action customFact = null)
    {
        foreach (var attribute in attributes)
        {
            var type = attribute.AttributeType;
            var name = type.FullName;
            // NUnit evaluates Until at run time. A temporary ignore may
            // already have expired or expire between listing and execution.
            if (IsA(type, "NUnit.Framework.IgnoreAttribute"))
            {
                if (attribute.NamedArguments.Any(a => a.MemberName == "Until"))
                    throw new InvalidDataException("Conditional NUnit ignore");
                return true;
            }
            if (TUnitSkip(attribute) ||
                IsA(type, "Microsoft.VisualStudio.TestTools.UnitTesting.IgnoreAttribute") ||
                IsA(type, "NUnit.Framework.ExplicitAttribute"))
                return true;
            if (IsA(type, "NUnit.Framework.PlatformAttribute") || IsA(type, "NUnit.Framework.CultureAttribute") ||
                IsA(type, "Microsoft.VisualStudio.TestTools.UnitTesting.ConditionBaseAttribute") ||
                IsA(type, "Microsoft.VisualStudio.TestTools.UnitTesting.ConditionAttribute") ||
                (name.StartsWith("Microsoft.VisualStudio.TestTools.UnitTesting.") && name.EndsWith("ConditionAttribute")))
                throw new InvalidDataException("Conditional test");
            if (IsA(type, "NUnit.Framework.TestFixtureAttribute") && attribute.NamedArguments.Any(a =>
                (a.MemberName == "Explicit" && Equals(a.TypedValue.Value, true)) ||
                ((a.MemberName == "Ignore" || a.MemberName == "IgnoreReason") &&
                 a.TypedValue.Value is string reason && reason.Length > 0)))
            {
                if (attributes.Count(Fixture) != 1)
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
                // Only the runner knows whether the constructor will set Skip.
                // Keep the method in every filter, outside the ranking floor.
                if (name != "Xunit.FactAttribute" && name != "Xunit.TheoryAttribute")
                {
                    if (customFact == null) throw new InvalidDataException("Unexpected custom fact");
                    customFact();
                }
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

    // NUnit can inherit TestFixture options until a derived class declares
    // its own fixture. A standalone Ignore on the base does not propagate.
    static bool InheritedClassSkip(Type type)
    {
        bool hasFixture = type.CustomAttributes.Any(Fixture);
        for (var parent = type.BaseType; parent != null; parent = parent.BaseType)
        {
            if (parent.CustomAttributes.Any(TUnitSkip)) return true;
            if (!hasFixture && parent.CustomAttributes.Any(Fixture))
            {
                if (Disabled(parent.CustomAttributes.Where(Fixture))) return true;
                hasFixture = true;
            }
        }
        return false;
    }

    static bool InheritedMethodSkip(MethodInfo method, Action customFact)
    {
        if (!method.IsVirtual || (method.Attributes & MethodAttributes.NewSlot) != 0) return false;
        // MetadataLoadContext cannot use GetBaseDefinition. Follow the
        // virtual slot, stopping when an override replaces the xUnit fact.
        bool hasFact = method.CustomAttributes.Any(Fact);
        var parameters = method.GetParameters().Select(p => p.ParameterType).ToArray();
        for (var parent = method.DeclaringType.BaseType; parent != null; parent = parent.BaseType)
        {
            var candidates = parent.GetMethods(BindingFlags.Instance | BindingFlags.Public |
                    BindingFlags.NonPublic | BindingFlags.DeclaredOnly)
                .Where(m => m.IsVirtual && m.Name == method.Name &&
                    m.GetGenericArguments().Length == method.GetGenericArguments().Length &&
                    m.GetParameters().Length == parameters.Length).ToArray();
            if (method.IsGenericMethod && candidates.Any(m =>
                m.CustomAttributes.Any(a => Fact(a) || TUnitSkip(a))))
                throw new InvalidDataException("Generic inherited test");
            candidates = candidates.Where(m =>
                m.GetParameters().Select(p => p.ParameterType).SequenceEqual(parameters)).ToArray();
            if (candidates.Length == 0) continue;
            if (candidates.Length != 1)
                throw new InvalidDataException("Ambiguous inherited method");
            var inherited = candidates[0];
            if (inherited.CustomAttributes.Any(TUnitSkip)) return true;
            if (!hasFact && inherited.CustomAttributes.Any(Fact))
            {
                if (Disabled(inherited.CustomAttributes.Where(Fact), customFact)) return true;
                hasFact = true;
            }
            if ((inherited.Attributes & MethodAttributes.NewSlot) != 0) break;
        }
        return false;
    }

    // Bind sequence points to method tokens, including the original method
    // behind async MoveNext. Partial classes can span many unrelated files.
    static Dictionary<int, string> SourceFiles(string dll)
    {
        using var pe = new PEReader(File.OpenRead(dll));
        var symbols = Path.ChangeExtension(dll, ".pdb");
        if (!pe.TryOpenAssociatedPortablePdb(dll, path =>
            path == symbols ? File.OpenRead(path) : null, out var provider, out _))
            throw new InvalidDataException("Matching portable symbols required");
        using (provider)
        {
            var result = new Dictionary<int, string>();
            var reader = provider.GetMetadataReader();
            foreach (var handle in reader.MethodDebugInformation)
            {
                var info = reader.GetMethodDebugInformation(handle);
                var method = info.GetStateMachineKickoffMethod();
                var token = MetadataTokens.GetToken(method.IsNil ? handle.ToDefinitionHandle() : method);
                foreach (var point in info.GetSequencePoints())
                {
                    if (point.IsHidden) continue;
                    var document = reader.GetDocument(point.Document);
                    var path = reader.GetString(document.Name);
                    result[token] = result.TryGetValue(token, out var previous) && previous != path
                        ? null : path;
                }
            }
            return result;
        }
    }

#if MAP_SOURCES
    // Compare declarations, not just executable lines. A new InlineData row,
    // a renamed method or a changed Fact attribute must retain the whole ID.
    static Dictionary<string, string> Declarations(string file)
    {
        var result = new Dictionary<string, string>();
        var root = CSharpSyntaxTree.ParseText(File.ReadAllText(file)).GetRoot();
        if (root.ContainsDiagnostics || root.ContainsDirectives) return result;
        foreach (var method in root.DescendantNodes().OfType<MethodDeclarationSyntax>())
        {
            var types = method.Ancestors().OfType<ClassDeclarationSyntax>().Reverse().ToArray();
            if (types.Length == 0 || method.Parent is not ClassDeclarationSyntax ||
                types.Any(type => type.TypeParameterList != null ||
                    type.Parent is not (ClassDeclarationSyntax or BaseNamespaceDeclarationSyntax or CompilationUnitSyntax)))
                continue;
            var nested = string.Join("+", types.Select(type => type.Identifier.ValueText));
            var names = method.Ancestors().OfType<BaseNamespaceDeclarationSyntax>()
                .Reverse().Select(ns => ns.Name.ToString()).Append(nested);
            var id = string.Join(".", names.Append(method.Identifier.ValueText));
            // Ambiguous overloads stay mandatory, as do edits to class-level
            // attributes, modifiers or base types.
            var declaration = string.Join("\0", types.Select(type => type.AttributeLists.ToString() +
                type.Modifiers.ToString() + type.BaseList?.ToString()).Append(method.ToString()));
            if (!result.TryAdd(id, declaration)) result[id] = null;
        }
        return result;
    }
#endif

    static void Main(string[] args)
    {
#if MAP_SOURCES
        if (args[0] == "--compare")
        {
            var before = Declarations(args[1]);
            foreach (var (name, declaration) in Declarations(args[2]))
                if (declaration != null && before.TryGetValue(name, out var old) && old == declaration)
                    Console.WriteLine("same:" + name);
            Console.WriteLine("complete");
            return;
        }
#endif
        var sources = args[1] == "sources" ? SourceFiles(args[0]) : null;
        var framework = Path.GetDirectoryName(typeof(object).Assembly.Location);
        var files = Directory.GetFiles(framework, "*.dll")
            .Concat(args.Skip(2).SelectMany(path => Directory.GetFiles(path, "*.dll")))
            .Concat(Directory.GetFiles(Path.GetDirectoryName(args[0]), "*.dll"));
        using var context = new MetadataLoadContext(new PathAssemblyResolver(files));
        var assembly = context.LoadFromAssemblyPath(args[0]);
        if (assembly.CustomAttributes.Any(TUnitSkip))
            throw new InvalidDataException("Skipped assembly");
        foreach (var type in assembly.GetTypes().Where(t => t.IsClass && (!t.IsAbstract || t.IsSealed)))
        {
            if (Disabled(type.CustomAttributes) || InheritedClassSkip(type))
            {
                Console.WriteLine("skip:" + type.FullName + ".");
                continue;
            }
            var methods = type.GetMethods(BindingFlags.Public | BindingFlags.NonPublic |
                                          BindingFlags.Instance | BindingFlags.Static);
            foreach (var method in methods)
            {
                if (sources != null && method.Module == assembly.ManifestModule &&
                    method.IsPublic && sources.TryGetValue(method.MetadataToken, out var path) && path != null)
                {
                    var fullName = type.FullName + "." + method.Name;
                    if ((fullName + path).IndexOfAny(new[] { '\t', '\r', '\n' }) >= 0)
                        throw new InvalidDataException("Invalid source record");
                    Console.WriteLine("file:" + fullName + "\t" + path);
                }
                bool conditional = false;
                void CustomFact() => conditional = true;
                bool disabled = Disabled(method.CustomAttributes, CustomFact) || InheritedMethodSkip(method, CustomFact);
                if (!disabled && !conditional) continue;
                if (methods.Count(m => m.Name == method.Name) != 1)
                    throw new InvalidDataException("Overloaded skipped method");
                Console.WriteLine((disabled ? "skip:" : "keep:") + type.FullName + "." + method.Name);
            }
        }
        Console.WriteLine("complete");
    }
}
