namespace Ledger;

public enum EntryKind { Debit, Credit }

public sealed record Entry(Guid Id, Guid AccountId, Money Amount, EntryKind Kind, DateTimeOffset At, string Memo);
