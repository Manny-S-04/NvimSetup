namespace Ledger;

public interface IAccountRepository
{
    /// Returns null when the account does not exist.
    Account? Find(Guid id);
    void Save(Account account);
}

public interface IClock
{
    DateTimeOffset UtcNow { get; }
}

public sealed class LedgerException(string message) : Exception(message);
