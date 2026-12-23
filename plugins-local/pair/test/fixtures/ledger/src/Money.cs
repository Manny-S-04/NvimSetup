namespace Ledger;

/// Amounts are stored in minor units (pence/cents) to avoid floating point errors.
public readonly record struct Money(long MinorUnits, string Currency)
{
    public static Money Zero(string currency) => new(0, currency);

    public static Money FromDecimal(decimal amount, string currency) =>
        new((long)Math.Round(amount * 100m, MidpointRounding.ToEven), currency);

    public Money Add(Money other)
    {
        EnsureSameCurrency(other);
        return this with { MinorUnits = MinorUnits + other.MinorUnits };
    }

    public Money Subtract(Money other)
    {
        EnsureSameCurrency(other);
        return this with { MinorUnits = MinorUnits - other.MinorUnits };
    }

    public bool IsNegative => MinorUnits < 0;
    public bool IsZero => MinorUnits == 0;

    private void EnsureSameCurrency(Money other)
    {
        if (other.Currency != Currency)
            throw new InvalidOperationException($"Currency mismatch: {Currency} vs {other.Currency}");
    }

    public override string ToString() => $"{MinorUnits / 100m:0.00} {Currency}";
}
