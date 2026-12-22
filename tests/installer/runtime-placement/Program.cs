using DevStation.Launcher;

static void Require(bool condition, string message)
{
    if (!condition) throw new InvalidOperationException(message);
}

int calls = 0;
await RuntimePlacement.MoveWithRetryAsync(() => ++calls == 1 ? 32 : calls == 2 ? 5 : 0, default);
Require(calls == 3, "Transient sharing/access failure was not retried.");

calls = 0;
try
{
    await RuntimePlacement.MoveWithRetryAsync(() => { calls++; return 183; }, default);
    throw new InvalidOperationException("Unexpected collision success.");
}
catch (RuntimePlacementFailure error)
{
    Require(error.NativeError == 183 && calls == 1, "Collision must fail immediately.");
}

calls = 0;
try
{
    await RuntimePlacement.MoveWithRetryAsync(() => { calls++; return 5; }, default);
    throw new InvalidOperationException("Unexpected access success.");
}
catch (RuntimePlacementFailure error)
{
    Require(error.NativeError == 5 && calls == 6, "Persistent denial must fail after bounded retry.");
}

using (var stop = new CancellationTokenSource())
{
    calls = 0;
    try
    {
        await RuntimePlacement.MoveWithRetryAsync(() => { calls++; stop.Cancel(); return 32; }, stop.Token);
        throw new InvalidOperationException("Unexpected success after cancellation.");
    }
    catch (OperationCanceledException)
    {
        Require(calls == 1, "Cancellation must prevent further moves.");
    }
}

string root = Path.Combine(Path.GetTempPath(), "LocalStation-placement-" + Guid.NewGuid().ToString("N"));
Directory.CreateDirectory(root);
try
{
    string source = Path.Combine(root, "source");
    string target = Path.Combine(root, "target");
    File.WriteAllText(source, "original");
    Task move;
    using (var held = new FileStream(source, FileMode.Open, FileAccess.Read, FileShare.Read))
    {
        move = RuntimePlacement.MoveAsync(source, target, default);
        Require(!move.IsCompleted && File.Exists(source) && !File.Exists(target),
            "Move should wait without changing the locked source.");
    }
    await move;
    Require(!File.Exists(source) && File.ReadAllText(target) == "original", "Move did not recover.");
    File.WriteAllText(source, "candidate");
    try
    {
        await RuntimePlacement.MoveAsync(source, target, default);
        throw new InvalidOperationException("Unexpected overwrite.");
    }
    catch (RuntimePlacementFailure)
    {
        Require(File.ReadAllText(source) == "candidate" && File.ReadAllText(target) == "original",
            "Collision must preserve both files.");
    }
    Console.WriteLine("Runtime placement retry, cancellation, non-replacement and native lock verified.");
}
finally
{
    File.Delete(Path.Combine(root, "source"));
    File.Delete(Path.Combine(root, "target"));
    Directory.Delete(root);
}
