using Xunit;
namespace Probe;
public sealed class LocalFactAttribute : FactAttribute { }
public class Controller : Microsoft.AspNetCore.Mvc.ControllerBase { }
public abstract class BaseCart
{
    [Fact(Skip = "disabled")] public virtual void InheritedSkip() { }
    [Fact(Skip = "replaced")] public virtual void Opens() { }
}
public class CartTests : BaseCart
{
    public override void InheritedSkip() { throw new System.Exception(); }
    [Fact] public override void Opens() { }
    [Fact] public void Closes() { }
    [Theory, InlineData(1), InlineData(2)] public void Quantity(int amount) { if (amount < 1) throw new System.Exception(); }
    [Fact(Skip = "disabled")] public void Omitted() { throw new System.Exception(); }
    [LocalFact(Skip = "disabled")] public void CustomOmitted() { throw new System.Exception(); }
}
