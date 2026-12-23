namespace Ledger;

public sealed class Account
{
    private readonly List<Entry> _entries = new();

    public Account(Guid id, string name, string currency)
    {
        Id = id;
        Name = name;
        Currency = currency;
        Balance = Money.Zero(currency);
    }

    public Guid Id { get; }
    public string Name { get; }
    public string Currency { get; }
    public Money Balance { get; private set; }
    public IReadOnlyList<Entry> Entries => _entries;

    // Note: does not check the entry's currency against the account's; callers must.
    internal void Apply(Entry entry)
    {
        Balance = entry.Kind == EntryKind.Credit ? Balance.Add(entry.Amount) : Balance.Subtract(entry.Amount);
        _entries.Add(entry);
    }
}
