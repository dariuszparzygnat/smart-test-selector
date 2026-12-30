using TUnit.Core;
namespace Probe;

[Skip("fixture")]
public abstract class DisabledFixture { }
public class Child : DisabledFixture
{
    [Test] public void FromClass() { throw new Exception(); }
}

public abstract class BaseTests
{
    [Test, Skip("override")] public virtual void FromMethod() { }
}
[InheritsTests]
public class CartTests : BaseTests
{
    [Test] public override void FromMethod() { throw new Exception(); }
    [Test, Skip("disabled")] public void Omitted() { throw new Exception(); }
    [Test, Explicit] public void OnlyByRequest() { }
    [Test] public void Opens() { }
    [Test] public void Closes() { }
}
