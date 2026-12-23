namespace Ledger;

public sealed class LedgerService
{
    private readonly IAccountRepository _accounts;
    private readonly IClock _clock;

    public LedgerService(IAccountRepository accounts, IClock clock)
    {
        _accounts = accounts;
        _clock = clock;
    }

    public void Deposit(Guid accountId, Money amount, string memo)
    {
        var account = _accounts.Find(accountId) ?? throw new LedgerException($"Unknown account {accountId}");
        account.Apply(new Entry(Guid.NewGuid(), account.Id, amount, EntryKind.Credit, _clock.UtcNow, memo));
        _accounts.Save(account);
    }

    public void Transfer(Guid fromId, Guid toId, Money amount, string memo)
    {
        throw new NotImplementedException();
    }

    public Money BalanceAt(Guid accountId, DateTimeOffset at)
    {
        throw new NotImplementedException();
    }
}
