using System.Collections.Concurrent;
using System.Text.Json;

namespace DevStation.Launcher;

internal sealed class RuntimeRpc : IDisposable
{
    private readonly ControlChannel channel;
    private readonly CancellationTokenSource lifetime = new();
    private readonly ConcurrentDictionary<string, TaskCompletionSource<JsonElement>> requests = new();
    private readonly Func<string, JsonElement, CancellationToken, Task<object>> handle;
    private int inFlight;
    internal Task Completion { get; }

    private sealed record Message(string Id, string Operation, JsonElement Data);

    internal RuntimeRpc(ControlChannel channel, Func<string, JsonElement, CancellationToken, Task<object>> handle)
    {
        this.channel = channel;
        this.handle = handle;
        Completion = ReceiveAsync();
    }

    internal async Task<JsonElement> RequestAsync(string operation, object? data, CancellationToken stop)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(stop, lifetime.Token);
        string id = Guid.NewGuid().ToString("N");
        var completion = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
        if (!requests.TryAdd(id, completion)) throw new InvalidOperationException();
        try
        {
            try { await channel.SendAsync(new { id, operation, data }, deadline.Token); }
            catch (OperationCanceledException) when (!stop.IsCancellationRequested && completion.Task.IsCompletedSuccessfully)
            {
                // An authenticated reply proves the peer received the request.
            }
            // ReceiveAsync completes each pending request on disconnect. Keep that
            // result ordered ahead of EOF when the peer closes after its final reply.
            return await completion.Task.WaitAsync(stop);
        }
        finally
        {
            requests.TryRemove(id, out _);
        }
    }

    private async Task ReceiveAsync()
    {
        try
        {
            while (!lifetime.IsCancellationRequested)
            {
                var frame = (await channel.ReadAsync(lifetime.Token)).Deserialize<Message>(ControlChannel.Json);
                if (frame is null || frame.Id is not { Length: >= 1 and <= 64 } ||
                    frame.Id.Any(ch => !(Uri.IsHexDigit(ch) || ch == '-')) || frame.Operation is null)
                    throw new InvalidDataException("Invalid runtime request.");
                if (frame.Operation == "result")
                {
                    if (requests.TryGetValue(frame.Id, out var request)) request.TrySetResult(frame.Data);
                    else throw new InvalidDataException("Unexpected runtime response.");
                }
                else
                {
                    if (Interlocked.Increment(ref inFlight) > 16) throw new InvalidDataException("Too many runtime requests.");
                    _ = DispatchAsync(frame);
                }
            }
        }
        finally
        {
            lifetime.Cancel();
            foreach (var request in requests.Values)
                request.TrySetException(new IOException("Runtime connection closed."));
        }
    }

    private async Task DispatchAsync(Message frame)
    {
        try
        {
            object response = await handle(frame.Operation, frame.Data, lifetime.Token);
            await channel.SendAsync(new { id = frame.Id, operation = "result", data = response }, lifetime.Token);
        }
        catch
        {
            lifetime.Cancel();
        }
        finally
        {
            Interlocked.Decrement(ref inFlight);
        }
    }

    public void Dispose()
    {
        lifetime.Cancel();
        channel.Dispose();
    }
}
