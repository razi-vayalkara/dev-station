namespace DevStation.Launcher;

internal sealed class MaintenanceWriterFence : IDisposable
{
    private readonly Installation installation;
    private readonly MaintenanceChannel.Lease setupLease;
    private readonly FileStream ownerLease;

    private MaintenanceWriterFence(Installation installation, MaintenanceChannel.Lease setupLease, FileStream ownerLease)
    {
        this.installation = installation;
        this.setupLease = setupLease;
        this.ownerLease = ownerLease;
    }

    internal Guid InstallationId => installation.Id;

    internal static async Task<MaintenanceWriterFence> AcquireAsync(ConfigurationStore store, LauncherConfiguration config,
        LogonIdentity identity, MaintenanceChannel.Lease setupLease, CancellationToken stop, bool requireCleanShutdown = false)
    {
        if (!setupLease.IsHeld(store)) throw Uncertain();
        if (!store.Root.Equals(config.DataRoot, StringComparison.OrdinalIgnoreCase)) throw Uncertain();
        var instances = new InstanceStore(config, identity);
        using var budget = CancellationTokenSource.CreateLinkedTokenSource(stop);
        budget.CancelAfter(TimeSpan.FromSeconds(45));
        FileStream? owner;
        while ((owner = instances.TryLock()) is null)
        {
            try { await Task.Delay(100, budget.Token); }
            catch (OperationCanceledException) when (!stop.IsCancellationRequested) { throw Uncertain(); }
        }
        try
        {
            // An accepted maintenance shutdown clears its record only after a clean drain.
            if (requireCleanShutdown && instances.Read() is not null)
                throw new LauncherException("SHUTDOWN_NOT_CLEAN", "Setup could not verify a clean DevStation shutdown.");
            await instances.RecoverAsync(budget.Token);
            budget.Token.ThrowIfCancellationRequested();
            var fence = new MaintenanceWriterFence(config.Installation, setupLease, owner);
            fence.RequireHeld(store);
            return fence;
        }
        catch (OperationCanceledException) when (!stop.IsCancellationRequested)
        {
            owner.Dispose();
            throw Uncertain();
        }
        catch
        {
            owner.Dispose();
            throw;
        }
    }

    internal void RequireHeld(ConfigurationStore current)
    {
        if (!setupLease.IsHeld(current) || !ownerLease.CanWrite ||
            TcpOwnership.PortOccupied(installation.WebPort) || TcpOwnership.PortOccupied(installation.DaemonPort))
            throw Uncertain();
    }

    public void Dispose() => ownerLease.Dispose();

    private static LauncherException Uncertain() =>
        new("OWNERSHIP_UNCERTAIN", "DevStation could not verify that all application writers stopped.");
}
