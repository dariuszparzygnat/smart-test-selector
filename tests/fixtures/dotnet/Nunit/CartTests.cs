using NUnit.Framework;
namespace Probe;
public static class StaticTests
{
    [Test, Ignore("disabled")] public static void StaticOmitted() { throw new System.Exception(); }
}
[TestFixture(Ignore = "disabled")]
public abstract class DisabledFixture { }
public class InheritedFixture : DisabledFixture
{
    [Test] public void FromFixture() { throw new System.Exception(); }
}
[TestFixture]
public class ReplacedFixture : DisabledFixture
{
    [Test] public void Enabled() { }
}
[Ignore("does not disable a derived fixture")]
public abstract class ParentTests
{
    [Test, Ignore("overridden")] public virtual void Opens() { }
}
public class CartTests : ParentTests
{
    [Test] public override void Opens() { }
    [Test] public void Closes() { }
    [TestCase(1,2), TestCase(2,3)] public void Quantity(int amount, int other) { if (amount >= other) throw new System.Exception(); }
    [Test, Ignore("disabled")] public void Omitted() { throw new System.Exception(); }
}

[TestFixture(Ignore = "disabled")]
public class IgnoredCases
{
    [Test] public void Omitted() { throw new System.Exception(); }
}

[TestFixture(Explicit = true)]
public class ManualCases
{
    [Test] public void Omitted() { throw new System.Exception(); }
}
[TestFixture(IgnoreReason = "disabled")]
public class IgnoredWithReason
{
    [Test] public void Omitted() { throw new System.Exception(); }
}
