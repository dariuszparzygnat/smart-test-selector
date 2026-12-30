using Microsoft.VisualStudio.TestTools.UnitTesting;
namespace Probe;
[TestClass]
public class CartTests
{
    [TestMethod] public void Opens() { }
    [TestMethod] public void Closes() { }
    [DataTestMethod, DataRow(1), DataRow(2)] public void Quantity(int amount) { if (amount < 1) throw new System.Exception(); }
    [TestMethod, Ignore("disabled")] public void Omitted() { throw new System.Exception(); }
}
