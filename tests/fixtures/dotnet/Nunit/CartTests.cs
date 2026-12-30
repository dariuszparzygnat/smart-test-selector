using NUnit.Framework;
namespace Probe;
public class CartTests
{
    [Test] public void Opens() { }
    [Test] public void Closes() { }
    [TestCase(1), TestCase(2)] public void Quantity(int amount) { if (amount < 1) throw new System.Exception(); }
}
